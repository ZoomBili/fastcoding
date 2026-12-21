/**
 * PWA lifecycle helpers: install prompt capture + service worker registration.
 *
 * The app is already mobile-friendly and can be added to the home screen
 * manually; this module makes it *installable* (manifest + icons + service
 * worker) and surfaces a native install button when the browser offers one
 * (`beforeinstallprompt`, Chromium desktop/Android).
 */
import { dbg, dbgWarn } from "$lib/utils/debug";

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface PwaState {
  /** Browser fired `beforeinstallprompt` and the native dialog can be shown. */
  canInstall: boolean;
  /** Already running as an installed app / standalone window. */
  installed: boolean;
  /** iOS/iPadOS has no install prompt event; show manual Share → Add guidance. */
  ios: boolean;
  initialized: boolean;
}

export const pwa = $state<PwaState>({
  canInstall: false,
  installed: false,
  ios: false,
  initialized: false,
});

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let cleanup: (() => void) | null = null;
let swRegistrationStarted = false;

/** Pure helper (exported for tests): detect iOS/iPadOS browsers. */
export function isIosUserAgent(
  userAgent: string,
  platform: string,
  maxTouchPoints: number,
): boolean {
  if (/iphone|ipad|ipod/i.test(userAgent)) return true;
  // iPadOS 13+ reports a desktop-Mac user agent but has touch points.
  return /mac/i.test(platform) && maxTouchPoints > 1;
}

export function isStandaloneDisplay(): boolean {
  if (typeof window === "undefined") return false;
  const media = (query: string) =>
    typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  if (media("(display-mode: standalone)") || media("(display-mode: fullscreen)")) return true;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true;
}

/** Start listening for install-related browser events. Idempotent. */
export function initPwa(): void {
  if (typeof window === "undefined" || pwa.initialized) return;
  pwa.initialized = true;
  pwa.installed = isStandaloneDisplay();
  pwa.ios = isIosUserAgent(
    navigator.userAgent,
    navigator.platform ?? "",
    navigator.maxTouchPoints ?? 0,
  );

  const onBeforeInstall = (event: Event) => {
    // Keep the event so our own button can trigger the browser prompt later.
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    pwa.canInstall = true;
    pwa.installed = false;
    dbg("pwa", "beforeinstallprompt captured");
  };
  const onInstalled = () => {
    deferredPrompt = null;
    pwa.canInstall = false;
    pwa.installed = true;
    dbg("pwa", "appinstalled");
  };
  window.addEventListener("beforeinstallprompt", onBeforeInstall);
  window.addEventListener("appinstalled", onInstalled);
  cleanup = () => {
    window.removeEventListener("beforeinstallprompt", onBeforeInstall);
    window.removeEventListener("appinstalled", onInstalled);
  };
}

/** Trigger the native install dialog. Returns the user's choice or unavailable. */
export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  const event = deferredPrompt;
  if (!event) return "unavailable";
  try {
    await event.prompt();
    const choice = await event.userChoice;
    deferredPrompt = null;
    pwa.canInstall = false;
    if (choice.outcome === "accepted") pwa.installed = true;
    dbg("pwa", "install choice", choice.outcome);
    return choice.outcome;
  } catch (e) {
    dbgWarn("pwa", "install prompt failed", e);
    return "unavailable";
  }
}

/** Register the offline-shell service worker in production builds. */
export function registerServiceWorker(): void {
  if (swRegistrationStarted) return;
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (!("serviceWorker" in navigator)) return;
  // Service workers require HTTPS or localhost; LAN HTTP installs fall back to
  // normal browser usage (manifest/install prompt still work where supported).
  if (!window.isSecureContext) return;
  if (import.meta.env.DEV) return;
  swRegistrationStarted = true;
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).then(
    (registration) => {
      dbg("pwa", "service worker registered", registration.scope);
    },
    (error) => {
      swRegistrationStarted = false;
      dbgWarn("pwa", "service worker registration failed", error);
    },
  );
  // A new deployment activates immediately (sw.js calls skipWaiting); reload
  // once when an existing controller is replaced so stale chunks are not mixed.
  if (navigator.serviceWorker.controller) {
    let reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloaded) return;
      reloaded = true;
      window.location.reload();
    });
  }
}

/** Test/HMR teardown. */
export function destroyPwaListeners(): void {
  cleanup?.();
  cleanup = null;
  deferredPrompt = null;
  pwa.canInstall = false;
  pwa.initialized = false;
  swRegistrationStarted = false;
}
