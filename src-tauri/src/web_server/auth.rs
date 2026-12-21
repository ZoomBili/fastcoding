use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, Request, Response, StatusCode};
use axum::middleware::Next;
use axum::response::Json;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use crate::web_server::state::{AppState, SessionEntry};

/// Session TTL when "remember this device" is enabled: 30 days.
pub const SESSION_TTL_REMEMBER_SECS: i64 = 30 * 24 * 60 * 60;
/// Session TTL for a normal sign-in: 24 hours.
pub const SESSION_TTL_DEFAULT_SECS: i64 = 24 * 60 * 60;
/// Cap the in-memory session table so a burst of sign-ins cannot grow unbounded.
const MAX_HTTP_SESSIONS: usize = 256;

/// Failed sign-in policy: after `AUTH_MAX_FAILURES` failures within the
/// rolling `AUTH_WINDOW`, the client is locked out for `AUTH_LOCKOUT`.
const AUTH_MAX_FAILURES: u32 = 5;
const AUTH_WINDOW: Duration = Duration::from_secs(5 * 60);
const AUTH_LOCKOUT: Duration = Duration::from_secs(5 * 60);
/// Drop rate-limiter entries that have been idle this long.
const AUTH_TRACKER_IDLE: Duration = Duration::from_secs(30 * 60);

#[derive(Debug, Default)]
struct AuthAttempt {
    failures: u32,
    window_started: Option<Instant>,
    last_seen: Option<Instant>,
    blocked_until: Option<Instant>,
}

/// In-memory brute-force guard for the login endpoints.
///
/// Keys are client IPs (or the forwarded client IP when behind a local reverse
/// proxy). Lockout is per client so one noisy source cannot lock everyone out.
#[derive(Debug, Default)]
pub struct AuthRateLimiter {
    entries: StdMutex<HashMap<String, AuthAttempt>>,
}

impl AuthRateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, AuthAttempt>> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Remaining lockout time for `key`, or `None` when the client may try again.
    pub fn retry_after(&self, key: &str, now: Instant) -> Option<Duration> {
        let entries = self.lock();
        let entry = entries.get(key)?;
        let blocked_until = entry.blocked_until?;
        if now >= blocked_until {
            None
        } else {
            Some(blocked_until.saturating_duration_since(now))
        }
    }

    pub fn record_failure(&self, key: &str, now: Instant) {
        let mut entries = self.lock();
        prune_auth_entries(&mut entries, now);
        let entry = entries.entry(key.to_string()).or_default();
        let window_active = entry
            .window_started
            .map(|started| now.saturating_duration_since(started) < AUTH_WINDOW)
            .unwrap_or(false);
        if !window_active {
            entry.window_started = Some(now);
            entry.failures = 0;
        }
        entry.failures = entry.failures.saturating_add(1);
        entry.last_seen = Some(now);
        if entry.failures >= AUTH_MAX_FAILURES {
            entry.blocked_until = Some(now + AUTH_LOCKOUT);
            // Start fresh after the lockout expires instead of re-locking on
            // the very next typo.
            entry.failures = 0;
            entry.window_started = None;
        }
    }

    pub fn record_success(&self, key: &str) {
        self.lock().remove(key);
    }
}

fn prune_auth_entries(entries: &mut HashMap<String, AuthAttempt>, now: Instant) {
    entries.retain(|_, entry| {
        let blocked = entry
            .blocked_until
            .map(|until| now < until)
            .unwrap_or(false);
        let recently_seen = entry
            .last_seen
            .map(|seen| now.saturating_duration_since(seen) < AUTH_TRACKER_IDLE)
            .unwrap_or(false);
        blocked || recently_seen
    });
}

/// WS authentication subject — identifies how the client authenticated
pub enum WsAuthSubject {
    /// Cookie session (session_id for expiry checking)
    Session(String),
    /// One-time query token (no session_id)
    QueryToken,
}

/// Authenticate WS connection and return the auth subject.
/// Returns None if authentication fails.
pub async fn authenticate_ws(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    query_token: Option<&str>,
) -> Option<WsAuthSubject> {
    // 1. Try cookie auth
    if let Some(session_id) = extract_cookie_headers(headers, "session") {
        let sessions = state.http_sessions.lock().await;
        let tv = state.token_version.load(Ordering::Relaxed);
        if let Some(entry) = sessions.get(&session_id) {
            if chrono::Utc::now() < entry.expires_at && entry.token_version == tv {
                log::debug!("[auth] WS auth: valid session cookie");
                return Some(WsAuthSubject::Session(session_id));
            }
        }
    }
    // 2. Fallback to query token
    if let Some(tok) = query_token {
        let expected = state.token.read().await;
        if constant_time_eq(tok, expected.as_str()) {
            log::debug!("[auth] WS auth: valid query token");
            return Some(WsAuthSubject::QueryToken);
        }
    }
    log::debug!("[auth] WS auth: no valid credentials");
    None
}

/// Compare two secrets without leaking matching-prefix timing.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Identify the client for rate limiting. When the TCP peer is a local reverse
/// proxy (loopback), trust the forwarded client address; direct remote clients
/// cannot spoof their way into a fresh bucket via headers.
pub fn client_key(addr: SocketAddr, headers: &HeaderMap) -> String {
    let ip = addr.ip().to_canonical();
    if ip.is_loopback() {
        if let Some(forwarded) = headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
        {
            if let Some(first) = forwarded
                .split(',')
                .map(str::trim)
                .find(|value| !value.is_empty())
            {
                return first.to_string();
            }
        }
        if let Some(real_ip) = headers
            .get("x-real-ip")
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return real_ip.to_string();
        }
    }
    ip.to_string()
}

/// True when the request reached us over HTTPS (directly or via a proxy that
/// sets `X-Forwarded-Proto`). Used to flag session cookies as `Secure`.
pub fn request_is_https(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .map(|value| value.trim().eq_ignore_ascii_case("https"))
        .unwrap_or(false)
}

/// POST /auth — exchange token for session cookie
#[derive(Deserialize)]
pub struct AuthRequest {
    token: String,
    /// Persist the session cookie for 30 days instead of a 24-hour browser session.
    #[serde(default)]
    remember: Option<bool>,
}

/// Shared cookie attributes. `Max-Age` is only added when the session persists.
fn session_cookie_value(session_id: &str, remember: bool, secure: bool) -> String {
    let mut cookie = format!("session={session_id}; HttpOnly; SameSite=Lax; Path=/");
    if remember {
        cookie.push_str(&format!("; Max-Age={SESSION_TTL_REMEMBER_SECS}"));
    }
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

fn clear_cookie_value(secure: bool) -> String {
    let mut cookie = "session=; Max-Age=0; HttpOnly; SameSite=Lax; Path=/".to_string();
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

/// Remove expired/rotated entries and evict the soonest-expiring sessions when
/// the table is full, keeping memory bounded.
fn prune_sessions(
    sessions: &mut HashMap<String, SessionEntry>,
    now: DateTime<Utc>,
    token_version: u64,
) {
    sessions.retain(|_, entry| entry.expires_at > now && entry.token_version == token_version);
    while sessions.len() >= MAX_HTTP_SESSIONS {
        let oldest = sessions
            .iter()
            .min_by_key(|(_, entry)| entry.expires_at)
            .map(|(id, _)| id.clone());
        match oldest {
            Some(id) => {
                sessions.remove(&id);
            }
            None => break,
        }
    }
}

/// Create a session cookie and insert into the session store.
/// Returns (session_id, Set-Cookie header value).
async fn create_session_cookie(state: &AppState, remember: bool, secure: bool) -> (String, String) {
    let session_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    let ttl_secs = if remember {
        SESSION_TTL_REMEMBER_SECS
    } else {
        SESSION_TTL_DEFAULT_SECS
    };
    let expires = now + ChronoDuration::seconds(ttl_secs);
    let tv = state.token_version.load(Ordering::Relaxed);
    {
        let mut sessions = state.http_sessions.lock().await;
        prune_sessions(&mut sessions, now, tv);
        sessions.insert(
            session_id.clone(),
            SessionEntry {
                id: session_id.clone(),
                issued_at: now,
                expires_at: expires,
                token_version: tv,
            },
        );
    }
    let cookie = session_cookie_value(&session_id, remember, secure);
    log::debug!(
        "[auth] session created: expires={}, remember={}, tv={}",
        expires.to_rfc3339(),
        remember,
        tv
    );
    (session_id, cookie)
}

fn json_response(status: StatusCode, body: serde_json::Value) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .body(Body::from(body.to_string()))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn too_many_requests(retry_after: Duration) -> Response<Body> {
    let secs = retry_after.as_secs().max(1);
    Response::builder()
        .status(StatusCode::TOO_MANY_REQUESTS)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .header("retry-after", secs.to_string())
        .body(Body::from(
            json!({"error": "too many attempts", "retry_after": secs}).to_string(),
        ))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

pub async fn auth_handler(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<AuthRequest>,
) -> Response<Body> {
    let key = client_key(addr, &headers);
    let now = Instant::now();
    if let Some(retry) = state.auth_limiter.retry_after(&key, now) {
        log::debug!("[auth] POST /auth: rate limited");
        return too_many_requests(retry);
    }

    let valid = {
        let expected = state.token.read().await;
        constant_time_eq(body.token.trim(), expected.as_str())
    };
    if !valid {
        state.auth_limiter.record_failure(&key, now);
        log::debug!("[auth] POST /auth: invalid token (masked)");
        return json_response(StatusCode::FORBIDDEN, json!({"error": "invalid token"}));
    }
    state.auth_limiter.record_success(&key);

    let remember = body.remember.unwrap_or(false);
    let secure = request_is_https(&headers);
    let (_session_id, cookie) = create_session_cookie(&state, remember, secure).await;

    Response::builder()
        .status(StatusCode::OK)
        .header("set-cookie", cookie)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .body(Body::from(json!({"ok": true}).to_string()))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// POST /auth/logout — revoke the server-side session and clear the cookie.
pub async fn logout_handler(State(state): State<AppState>, headers: HeaderMap) -> Response<Body> {
    if let Some(session_id) = extract_cookie_headers(&headers, "session") {
        state.http_sessions.lock().await.remove(&session_id);
    }
    let secure = request_is_https(&headers);
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .header("set-cookie", clear_cookie_value(secure))
        .body(Body::from(json!({"ok": true}).to_string()))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn rate_limited_page(retry_after: Duration) -> Response<Body> {
    let secs = retry_after.as_secs().max(1);
    Response::builder()
        .status(StatusCode::TOO_MANY_REQUESTS)
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .header("retry-after", secs.to_string())
        .body(Body::from(format!(
            "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>OpenCovibe — Too many attempts</title></head><body style=\"font-family:system-ui,sans-serif;background:#0a0a0a;color:#e5e5e5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0\"><div style=\"max-width:24rem;padding:1.5rem;text-align:center\"><h1 style=\"font-size:1.25rem\">Too many sign-in attempts</h1><p style=\"color:#888\">Please wait {secs} seconds and try again.</p><p><a href=\"/login\" style=\"color:#f0b45a\">Back to sign in</a></p></div></body></html>"
        )))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// Query params for GET /login
#[derive(Deserialize, Default)]
pub struct LoginQuery {
    #[serde(default)]
    token: Option<String>,
    /// `0`/`false` opts out of the persistent 30-day session for token links.
    #[serde(default)]
    remember: Option<String>,
}

/// GET /login — if `?token=xxx` is present, validate and redirect (server-side auto-login).
/// Otherwise show the manual login form.
pub async fn login_page(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<LoginQuery>,
) -> Response<Body> {
    // Server-side auto-login via query param — no JS fetch needed
    if let Some(ref token) = query.token {
        let key = client_key(addr, &headers);
        let now = Instant::now();
        if let Some(retry) = state.auth_limiter.retry_after(&key, now) {
            log::debug!("[auth] GET /login: rate limited");
            return rate_limited_page(retry);
        }
        let valid = {
            let expected = state.token.read().await;
            constant_time_eq(token.trim(), expected.as_str())
        };
        if valid {
            state.auth_limiter.record_success(&key);
            let remember = query
                .remember
                .as_deref()
                .map(|value| {
                    !matches!(
                        value.trim().to_ascii_lowercase().as_str(),
                        "0" | "false" | "no"
                    )
                })
                .unwrap_or(true);
            let secure = request_is_https(&headers);
            let (_session_id, cookie) = create_session_cookie(&state, remember, secure).await;
            log::debug!("[auth] GET /login: auto-login via query token");
            return Response::builder()
                .status(StatusCode::FOUND)
                .header("location", "/")
                .header("set-cookie", cookie)
                .header("cache-control", "no-store")
                .body(Body::empty())
                .unwrap_or_else(|_| Response::new(Body::empty()));
        }
        state.auth_limiter.record_failure(&key, now);
        log::debug!("[auth] GET /login: invalid query token (masked)");
        // Fall through to show login form (token invalid)
    }

    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .body(Body::from(LOGIN_HTML))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// Session cookie middleware for protected routes.
/// Validates cookie, redirects to /login on failure.
pub async fn session_cookie_middleware(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response<Body> {
    let secure = request_is_https(req.headers());
    // Extract session cookie
    let cookie_val = extract_cookie(&req, "session");

    if let Some(session_id) = cookie_val {
        let mut sessions = state.http_sessions.lock().await;
        let current_token_version = state.token_version.load(Ordering::Relaxed);

        if let Some(entry) = sessions.get(&session_id) {
            let now = Utc::now();

            // Check expiry
            if now >= entry.expires_at {
                log::debug!("[auth] cookie middleware: session expired");
                sessions.remove(&session_id);
                drop(sessions);
                return redirect_to_login_with_clear_cookie(secure);
            }

            // Check token version (invalidate on token rotation)
            if entry.token_version != current_token_version {
                log::debug!(
                    "[auth] cookie middleware: token version mismatch (session={}, current={})",
                    entry.token_version,
                    current_token_version
                );
                sessions.remove(&session_id);
                drop(sessions);
                return redirect_to_login_with_clear_cookie(secure);
            }

            // Valid session — proceed
            drop(sessions);
            return next.run(req).await;
        } else {
            log::debug!("[auth] cookie middleware: unknown session id");
            drop(sessions);
            return redirect_to_login_with_clear_cookie(secure);
        }
    }

    // No cookie — redirect to login
    log::debug!("[auth] cookie middleware: no session cookie");
    redirect_to_login_with_clear_cookie(secure)
}

/// Validate WS connection using pre-extracted headers and query token.
/// Used by the WS handler where headers/query are extracted by axum before upgrade.
pub async fn validate_ws_auth_extracted(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    query_token: Option<&str>,
) -> bool {
    // 1. Try cookie auth from headers
    if let Some(session_id) = extract_cookie_headers(headers, "session") {
        let sessions = state.http_sessions.lock().await;
        let current_token_version = state.token_version.load(Ordering::Relaxed);

        if let Some(entry) = sessions.get(&session_id) {
            let now = Utc::now();
            if now < entry.expires_at && entry.token_version == current_token_version {
                log::debug!("[auth] WS auth: valid session cookie");
                return true;
            }
            log::debug!("[auth] WS auth: expired/invalid session cookie");
        }
    }

    // 2. Fallback to query param token
    if let Some(token_val) = query_token {
        let expected = state.token.read().await;
        if constant_time_eq(token_val, expected.as_str()) {
            log::debug!("[auth] WS auth: valid query token");
            return true;
        }
        log::debug!("[auth] WS auth: invalid query token (masked)");
    }

    log::debug!("[auth] WS auth: no valid credentials");
    false
}

/// Extract a named cookie from request headers.
fn extract_cookie_headers(headers: &HeaderMap, name: &str) -> Option<String> {
    let cookie_header = headers.get("cookie")?.to_str().ok()?;
    let prefix = format!("{}=", name);
    for part in cookie_header.split(';') {
        let trimmed = part.trim();
        if let Some(val) = trimmed.strip_prefix(&prefix) {
            if !val.is_empty() {
                return Some(val.to_string());
            }
        }
    }
    None
}

/// Extract a named cookie from the request
fn extract_cookie(req: &Request<Body>, name: &str) -> Option<String> {
    extract_cookie_headers(req.headers(), name)
}

/// Redirect to /login with expired cookie (clear stale session)
fn redirect_to_login_with_clear_cookie(secure: bool) -> Response<Body> {
    Response::builder()
        .status(StatusCode::FOUND)
        .header("location", "/login")
        .header("cache-control", "no-store")
        .header("set-cookie", clear_cookie_value(secure))
        .body(Body::empty())
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// Minimal login page HTML
const LOGIN_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content='#121212'>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
  <title>OpenCovibe — Login</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0a0a0a; color: #e5e5e5;
      display: flex; justify-content: center; align-items: center;
      min-height: 100vh; min-height: 100dvh; padding: 1rem;
    }
    .card {
      background: #1a1a1a; border: 1px solid #333; border-radius: 12px;
      padding: 2rem; width: 100%; max-width: 400px;
    }
    h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
    p { color: #888; font-size: 0.875rem; margin-bottom: 1.5rem; }
    label { display: block; font-size: 0.875rem; margin-bottom: 0.5rem; color: #aaa; }
    input[type="password"] {
      width: 100%; padding: 0.75rem; border: 1px solid #333; border-radius: 8px;
      background: #111; color: #e5e5e5; font-size: 1rem;
      margin-bottom: 1rem;
    }
    input[type="password"]:focus { outline: none; border-color: #666; }
    .remember {
      display: flex; align-items: center; gap: 0.5rem;
      font-size: 0.8125rem; color: #aaa; margin-bottom: 1rem; cursor: pointer;
    }
    .remember input { width: 1rem; height: 1rem; accent-color: #f0b45a; }
    button {
      width: 100%; padding: 0.75rem; border: none; border-radius: 8px;
      background: #f0b45a; color: #121212; font-size: 1rem; cursor: pointer;
      font-weight: 600;
    }
    button:hover { background: #e0a34a; }
    button:disabled { background: #333; color: #888; cursor: not-allowed; }
    .error { color: #ef4444; font-size: 0.875rem; margin-top: 0.75rem; display: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>OpenCovibe</h1>
    <p>Enter the access token configured by the server administrator.</p>
    <form id="loginForm">
      <label for="token">Access Token</label>
      <input type="password" id="token" placeholder="Paste token here..." autocomplete="off" autocapitalize="off" spellcheck="false" autofocus>
      <label class="remember" for="remember">
        <input type="checkbox" id="remember" checked>
        <span>Remember this device for 30 days</span>
      </label>
      <button type="submit" id="submitBtn">Sign In</button>
      <div class="error" id="errorMsg"></div>
    </form>
  </div>
  <script>
    function showError(message) {
      var el = document.getElementById('errorMsg');
      el.textContent = message;
      el.style.display = 'block';
    }

    // Auto-auth via URL fragment: /login#token=xxx
    (function() {
      var hash = window.location.hash;
      if (hash && hash.indexOf('#token=') === 0) {
        var token = hash.substring(7);
        if (token) {
          history.replaceState(null, '', '/login');
          fetch('/auth', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: token, remember: true }),
            credentials: 'same-origin',
          }).then(function(res) {
            if (res.ok) window.location.href = '/';
            else if (res.status === 429) showError('Too many attempts. Please wait a few minutes and try again.');
            else showError('Invalid or expired token');
          }).catch(function() {
            showError('Connection error');
          });
          return;
        }
      }
    })();

    const form = document.getElementById('loginForm');
    const tokenInput = document.getElementById('token');
    const rememberInput = document.getElementById('remember');
    const submitBtn = document.getElementById('submitBtn');
    const errorMsg = document.getElementById('errorMsg');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const token = tokenInput.value.trim();
      if (!token) return;

      submitBtn.disabled = true;
      submitBtn.textContent = 'Signing in...';
      errorMsg.style.display = 'none';

      try {
        const res = await fetch('/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: token, remember: rememberInput.checked }),
          credentials: 'same-origin',
        });
        if (res.ok) {
          window.location.href = '/';
        } else {
          const data = await res.json().catch(() => ({}));
          if (res.status === 429) {
            showError('Too many attempts. Try again in ' + (data.retry_after || 300) + ' seconds.');
          } else {
            showError(data.error || 'Invalid token');
          }
        }
      } catch (err) {
        showError('Connection error. Is the server running?');
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Sign In';
      }
    });
  </script>
</body>
</html>"#;

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn constant_time_eq_matches_only_identical_secrets() {
        assert!(constant_time_eq("secret-token", "secret-token"));
        assert!(!constant_time_eq("secret-token", "secret-tokeN"));
        assert!(!constant_time_eq("short", "longer"));
        assert!(constant_time_eq("", ""));
    }

    #[test]
    fn rate_limiter_locks_after_threshold_and_recovers() {
        let limiter = AuthRateLimiter::new();
        let start = Instant::now();
        for i in 0..AUTH_MAX_FAILURES - 1 {
            limiter.record_failure("1.2.3.4", start + Duration::from_secs(i as u64));
            assert!(limiter
                .retry_after("1.2.3.4", start + Duration::from_secs(10))
                .is_none());
        }
        limiter.record_failure("1.2.3.4", start + Duration::from_secs(10));
        let retry = limiter
            .retry_after("1.2.3.4", start + Duration::from_secs(11))
            .expect("blocked");
        assert_eq!(retry, AUTH_LOCKOUT - Duration::from_secs(1));

        // Another client is unaffected.
        assert!(limiter
            .retry_after("5.6.7.8", start + Duration::from_secs(11))
            .is_none());

        // After the lockout passes the client gets a fresh window.
        let after = start + Duration::from_secs(10) + AUTH_LOCKOUT + Duration::from_secs(1);
        assert!(limiter.retry_after("1.2.3.4", after).is_none());
        limiter.record_failure("1.2.3.4", after);
        assert!(limiter.retry_after("1.2.3.4", after).is_none());
    }

    #[test]
    fn rate_limiter_expires_old_failures_and_clears_on_success() {
        let limiter = AuthRateLimiter::new();
        let start = Instant::now();
        for i in 0..4 {
            limiter.record_failure("ip", start + Duration::from_secs(i));
        }
        // Outside the failure window: the count restarts instead of locking.
        limiter.record_failure("ip", start + AUTH_WINDOW + Duration::from_secs(1));
        assert!(limiter
            .retry_after("ip", start + AUTH_WINDOW + Duration::from_secs(2))
            .is_none());

        limiter.record_success("ip");
        for i in 0..4 {
            limiter.record_failure("ip", start + Duration::from_secs(100 + i));
        }
        assert!(limiter
            .retry_after("ip", start + Duration::from_secs(200))
            .is_none());
    }

    #[test]
    fn client_key_trusts_forwarded_headers_only_from_loopback() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("203.0.113.9, 10.0.0.1"),
        );
        let local: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        assert_eq!(client_key(local, &headers), "203.0.113.9");

        let remote: SocketAddr = "198.51.100.20:5000".parse().unwrap();
        assert_eq!(client_key(remote, &headers), "198.51.100.20");

        let mut real_ip = HeaderMap::new();
        real_ip.insert("x-real-ip", HeaderValue::from_static("203.0.113.10"));
        assert_eq!(client_key(local, &real_ip), "203.0.113.10");
    }

    #[test]
    fn detects_https_behind_proxy() {
        let mut headers = HeaderMap::new();
        assert!(!request_is_https(&headers));
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        assert!(request_is_https(&headers));
        headers.insert("x-forwarded-proto", HeaderValue::from_static("http"));
        assert!(!request_is_https(&headers));
    }

    #[test]
    fn cookie_flags_follow_remember_and_secure() {
        let persistent = session_cookie_value("abc", true, true);
        assert!(persistent.contains("Max-Age=2592000"), "{persistent}");
        assert!(persistent.contains("; Secure"), "{persistent}");
        assert!(persistent.contains("HttpOnly"), "{persistent}");

        let session_only = session_cookie_value("abc", false, false);
        assert!(!session_only.contains("Max-Age"), "{session_only}");
        assert!(!session_only.contains("Secure"), "{session_only}");

        let cleared = clear_cookie_value(true);
        assert!(cleared.contains("Max-Age=0"), "{cleared}");
        assert!(cleared.contains("; Secure"), "{cleared}");
    }

    #[test]
    fn prune_sessions_drops_expired_and_oldest_when_full() {
        let now = Utc::now();
        let mut sessions = HashMap::new();
        let entry = |id: &str, expires_secs: i64, tv: u64| SessionEntry {
            id: id.to_string(),
            issued_at: now,
            expires_at: now + ChronoDuration::seconds(expires_secs),
            token_version: tv,
        };
        sessions.insert("expired".into(), entry("expired", -1, 0));
        sessions.insert("rotated".into(), entry("rotated", 100, 9));
        sessions.insert("keep".into(), entry("keep", 100, 0));
        prune_sessions(&mut sessions, now, 0);
        assert_eq!(sessions.len(), 1);
        assert!(sessions.contains_key("keep"));

        let mut full = HashMap::new();
        for i in 0..MAX_HTTP_SESSIONS {
            full.insert(format!("s{i}"), entry(&format!("s{i}"), i as i64 + 1, 0));
        }
        prune_sessions(&mut full, now, 0);
        assert_eq!(full.len(), MAX_HTTP_SESSIONS - 1);
        assert!(!full.contains_key("s0"), "soonest-expiring session evicted");
    }
}
