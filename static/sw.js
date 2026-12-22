/*
 * Service worker for installable PWA + offline shell.
 *
 * Scope of caching is intentionally narrow:
 * - navigation requests: network-first; the latest HTML shell is cached under
 *   "/" so an offline reload still boots the SPA (data comes from WS/local state)
 * - hashed build assets and icons: stale-while-revalidate
 * - /auth, /login, /ws, /health and all other requests are never intercepted
 *
 * Bump CACHE_VERSION alongside package.json when shipping a new build.
 */
const CACHE_PREFIX = "opencovibe-";
const CACHE_VERSION = "v0.4.1";
const CACHE_NAME = `${CACHE_PREFIX}shell-${CACHE_VERSION}`;

const PRECACHE_URLS = [
  "/manifest.webmanifest",
  "/favicon.ico",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
];

const OFFLINE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#121212">
<title>OpenCovibe — Offline</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #121212; color: #ededed; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .card { max-width: 24rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 0.75rem; color: #f0b45a; }
  p { color: #9a9a9a; font-size: 0.9rem; line-height: 1.5; margin: 0 0 1.25rem; }
  button { border: 0; border-radius: 8px; padding: 0.6rem 1.2rem; background: #f0b45a; color: #121212;
    font-weight: 600; font-size: 0.9rem; cursor: pointer; }
</style>
</head>
<body>
  <div class="card">
    <h1>You're offline</h1>
    <p>The OpenCovibe server cannot be reached right now. Check your connection — active coding sessions keep running on the server.</p>
    <button onclick="location.reload()">Retry</button>
  </div>
</body>
</html>`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(
        PRECACHE_URLS.map((url) =>
          cache.add(new Request(url, { cache: "reload" })).catch(() => undefined),
        ),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

function isStaticAsset(pathname) {
  return (
    pathname.startsWith("/_app/") ||
    pathname.startsWith("/icons/") ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/favicon.ico" ||
    pathname === "/logo.png" ||
    pathname === "/logo-text.png"
  );
}

function isBypassed(pathname) {
  return (
    pathname.startsWith("/auth") ||
    pathname.startsWith("/login") ||
    pathname.startsWith("/ws") ||
    pathname.startsWith("/health")
  );
}

async function handleNavigation(request) {
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("text/html")) {
        const cache = await caches.open(CACHE_NAME);
        // Store the SPA shell under "/" regardless of which route was visited.
        cache.put(new Request("/"), response.clone()).catch(() => undefined);
      }
    }
    return response;
  } catch {
    const cache = await caches.open(CACHE_NAME);
    const shell = (await cache.match(new Request("/"))) || (await cache.match("/index.html"));
    if (shell) return shell;
    return new Response(OFFLINE_HTML, {
      status: 503,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
}

async function handleStaticAsset(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then(async (response) => {
      if (response && response.ok) {
        cache.put(request, response.clone()).catch(() => undefined);
      }
      return response;
    })
    .catch(() => null);
  if (cached) return cached;
  const fresh = await network;
  return fresh || new Response("", { status: 504, statusText: "Gateway Timeout" });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isBypassed(url.pathname)) return;

  if (request.mode === "navigate") {
    event.respondWith(handleNavigation(request));
    return;
  }
  if (isStaticAsset(url.pathname)) {
    event.respondWith(handleStaticAsset(request));
  }
});
