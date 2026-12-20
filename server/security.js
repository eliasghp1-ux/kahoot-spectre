// server/security.js — HTTP hardening for the local console: headers, origin checks,
// JSON-only mutations, per-IP rate limiting. No external middleware.

/** Loopback hostnames accepted as same-origin. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Methods that change state and therefore need origin/CSRF checks. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Resolve the caller IP without trusting proxy headers (Express trust proxy is off).
 * @param {import("express").Request} req
 * @returns {string}
 */
export function clientIp(req) {
  const raw = String(req.ip || req.socket?.remoteAddress || "unknown").replace(/^::ffff:/, "");
  return raw.slice(0, 64);
}

/**
 * True when the request arrived over TLS, directly or through a trusted local proxy.
 * Proxies append their hop to X-Forwarded-Proto ("http, https"), so any `https` token
 * counts: a client-supplied leading "http" cannot strip the Secure flag from a request
 * that was TLS-terminated at the edge.
 * @param {import("express").Request} req
 * @returns {boolean}
 */
export function isSecureRequest(req) {
  if (req.secure) return true;
  const header = req.headers["x-forwarded-proto"];
  if (typeof header !== "string") return false;
  return header.split(",").some((value) => value.trim().toLowerCase() === "https");
}

/**
 * Security headers: a strict CSP that only allows the dashboard's own module scripts,
 * same-origin fetches and the WebSocket link; no framing, no sniffing, no referrers.
 * `style-src 'unsafe-inline'` is required because the controller writes inline
 * widths/transforms for charts and the progress bar — no script is inlined anywhere.
 * @param {{secure?: boolean}} [options]
 * @returns {import("express").RequestHandler}
 */
export function securityHeaders({ secure = false } = {}) {
  const base = [
    "default-src 'self'",
    "script-src 'self'",
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "media-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "worker-src 'none'",
  ];

  return function applySecurityHeaders(req, res, next) {
    const https = secure || isSecureRequest(req);
    // `upgrade-insecure-requests` is only safe to advertise on a TLS-terminated origin;
    // localhost HTTP development would otherwise be upgraded into a dead connection.
    res.setHeader("Content-Security-Policy", (https ? [...base, "upgrade-insecure-requests"] : base).join("; "));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-XSS-Protection", "0");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Origin-Agent-Cluster", "?1");
    res.setHeader("X-DNS-Prefetch-Control", "off");
    res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
    if (https) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  };
}

/**
 * True when an `Origin` header is same-host with the request (the deployment's own
 * Host, e.g. kahoothack.cv behind a TLS proxy) or both sides are loopback. Shared by
 * the HTTP same-origin guard and the WebSocket handshake so a domain-served console
 * works without opening cross-origin access.
 * @param {string} origin
 * @param {string} hostHeader
 * @returns {boolean}
 */
export function isAllowedOrigin(origin, hostHeader) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = String(hostHeader || "").toLowerCase();
  if (!host) return false;
  const sameHost = parsed.host.toLowerCase() === host;
  const originHost = parsed.hostname.toLowerCase();
  const hostName = host.split(":")[0].toLowerCase();
  // Loopback aliases (localhost vs 127.0.0.1) are the same origin only on the same port:
  // any page on any local port is a different origin and must not pass the guard.
  const originPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const hostPort = host.includes(":") ? host.slice(host.lastIndexOf(":") + 1) : parsed.protocol === "https:" ? "443" : "80";
  const loopback =
    LOOPBACK_HOSTS.has(originHost) &&
    LOOPBACK_HOSTS.has(hostName) &&
    originPort === hostPort &&
    (parsed.protocol === "https:" || parsed.protocol === "http:");
  return sameHost || loopback;
}

/**
 * Reject cross-site mutations. SameSite=Strict cookies already block most CSRF, but a
 * hostile page can still issue a same-site form POST in edge cases; this closes it.
 * Requests with no Origin (curl, the CLI, tests) are allowed when `allowMissing` is true.
 * @param {{allowMissing?: boolean}} [options]
 * @returns {import("express").RequestHandler}
 */
export function requireSameOrigin({ allowMissing = true } = {}) {
  return function sameOriginGuard(req, res, next) {
    if (!MUTATING_METHODS.has(req.method)) {
      next();
      return;
    }

    const origin = req.headers.origin;
    if (typeof origin === "string" && origin.length > 0) {
      let parsed;
      try {
        parsed = new URL(origin);
      } catch {
        res.status(403).json({ ok: false, error: "invalid origin" });
        return;
      }
      if (!isAllowedOrigin(origin, req.headers.host)) {
        res.status(403).json({ ok: false, error: "cross-origin request rejected" });
        return;
      }
    } else if (!allowMissing) {
      res.status(403).json({ ok: false, error: "origin required" });
      return;
    }

    const site = req.headers["sec-fetch-site"];
    if (typeof site === "string" && !["same-origin", "none"].includes(site)) {
      res.status(403).json({ ok: false, error: "cross-site request rejected" });
      return;
    }
    next();
  };
}

/**
 * Require `application/json` on bodies that carry one. A plain HTML form cannot set
 * that content type cross-origin without a CORS preflight, so this doubles as CSRF
 * defense and keeps parsers from guessing.
 * @returns {import("express").RequestHandler}
 */
export function requireJsonBody() {
  return function jsonBodyGuard(req, res, next) {
    if (!MUTATING_METHODS.has(req.method)) {
      next();
      return;
    }
    const length = Number(req.headers["content-length"] || 0);
    const hasBody = length > 0 || req.headers["transfer-encoding"] !== undefined;
    if (!hasBody) {
      next();
      return;
    }
    if (!req.is("application/json")) {
      res.status(415).json({ ok: false, error: "content-type must be application/json" });
      return;
    }
    next();
  };
}

/**
 * Fixed-window per-IP rate limiter. In-memory by design: this is a single-process
 * local console, and the limit exists to blunt brute force and runaway clients, not
 * to meter a public API.
 * @param {{windowMs?: number, max?: number, name?: string, message?: string}} [options]
 * @returns {import("express").RequestHandler}
 */
export function createRateLimiter({ windowMs = 60_000, max = 240, name = "api", message } = {}) {
  const buckets = new Map();

  return function rateLimit(req, res, next) {
    const now = Date.now();
    const key = `${name}:${clientIp(req)}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    const remaining = Math.max(0, max - bucket.count);
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > max) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      res.status(429).json({ ok: false, error: message || "rate limit exceeded — slow down" });
      return;
    }

    // Opportunistic sweep: never let a long-running process accumulate dead keys.
    if (buckets.size > 4096) {
      for (const [candidate, entry] of buckets) {
        if (entry.resetAt <= now) buckets.delete(candidate);
      }
      if (buckets.size > 4096) {
        const oldest = [...buckets.entries()]
          .sort((left, right) => left[1].resetAt - right[1].resetAt)
          .slice(0, buckets.size - 4096);
        for (const [candidate] of oldest) buckets.delete(candidate);
      }
    }
    next();
  };
}
