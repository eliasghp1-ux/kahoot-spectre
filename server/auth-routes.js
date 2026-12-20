// server/auth-routes.js — /api/auth surface: status, register, login, logout, me,
// profile prefs and password change. Mounted at /api/auth by server/index.js.

import { Router } from "express";

import { AuthError, SESSION_COOKIE, parseCookies, serializeCookie } from "./auth.js";
import { normalizeReferralCode } from "./referrals.js";
import { isSecureRequest } from "./security.js";

/** Synthetic account exposed when auth is explicitly disabled (--no-auth). */
const LOCAL_USER = Object.freeze({
  id: "local",
  username: "local",
  displayName: "Local operator",
  role: "owner",
  createdAt: null,
  lastLoginAt: null,
  tutorialSeen: true,
});

/**
 * Read the session token from the request cookies.
 * @param {import("express").Request} req
 * @returns {string}
 */
function sessionToken(req) {
  const cookies = parseCookies(req.headers.cookie);
  return typeof cookies[SESSION_COOKIE] === "string" ? cookies[SESSION_COOKIE] : "";
}

/**
 * Attach the signed-in account to `req` or answer 401.
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @param {import("./auth.js").AuthStore} auth
 * @returns {object|null}
 */
function requireUser(req, res, auth) {
  const user = auth.authenticate(sessionToken(req));
  if (!user) {
    res.status(401).json({ ok: false, error: "sign in required", code: "UNAUTHENTICATED" });
    return null;
  }
  req.user = user;
  return user;
}

/**
 * Wrap a route handler: AuthError maps to its status, anything else to 500.
 * @param {(req: import("express").Request, res: import("express").Response) => unknown} handler
 * @returns {import("express").RequestHandler}
 */
function wrap(handler) {
  return function authRoute(req, res, next) {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((error) => {
        if (res.headersSent) {
          next(error);
          return;
        }
        const status = error instanceof AuthError ? error.status : Number.isInteger(error?.status) ? error.status : 500;
        const message = error instanceof AuthError ? error.message : Number.isInteger(error?.status) ? error.message : "internal error";
        res.status(status).json({ ok: false, error: message, code: error?.code || "ERROR" });
      });
  };
}

/**
 * Build the auth router.
 *
 * `signups` controls who may create an account over HTTP:
 *  - "closed" (default): only the very first account (the owner) can register for free.
 *    When a license store is supplied, later sign-ups are allowed only with a valid
 *    unused `licenseKey` (the paid-product path). Without a store, /register answers
 *    403 SIGNUPS_CLOSED — strangers cannot sign up on a public domain.
 *  - "open": anyone can register until the 20-account cap.
 * @param {{auth: import("./auth.js").AuthStore, disabled?: boolean, signups?: "open"|"closed", licenses?: import("./licenses.js").LicenseStore|null}} deps
 * @returns {import("express").Router}
 */
export function createAuthRouter({ auth, disabled = false, signups = "closed", licenses = null } = {}) {
  if (!auth || typeof auth.authenticate !== "function") {
    throw new TypeError("createAuthRouter requires an AuthStore");
  }

  const openSignups = signups === "open";
  const signupsAllowed = () => openSignups || !auth.hasUsers();
  /** Paid-product mode: the instance has accounts and a key store — later sign-ups need a key. */
  const licenseRequired = () => !disabled && !openSignups && auth.hasUsers() && Boolean(licenses);
  const router = Router();

  /**
   * Set the session cookie. `Secure` is only added over TLS so localhost HTTP works.
   * @param {import("express").Request} req
   * @param {import("express").Response} res
   * @param {{token:string, expiresAt:number}} session
   */
  function setSessionCookie(req, res, session) {
    const maxAge = Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000));
    res.setHeader(
      "Set-Cookie",
      serializeCookie(SESSION_COOKIE, session.token, { maxAge, secure: isSecureRequest(req) }),
    );
  }

  /** Clear the session cookie. */
  function clearSessionCookie(req, res) {
    res.setHeader("Set-Cookie", serializeCookie(SESSION_COOKIE, "", { maxAge: 0, secure: isSecureRequest(req) }));
  }

  router.get(
    "/status",
    wrap((req, res) => {
      if (disabled) {
        res.status(200).json({
          ok: true,
          data: { authenticated: true, authDisabled: true, needsSetup: false, signupsOpen: false, licenseRequired: false, user: LOCAL_USER },
        });
        return;
      }
      const user = auth.authenticate(sessionToken(req));
      res.status(200).json({
        ok: true,
        data: {
          authenticated: Boolean(user),
          authDisabled: false,
          needsSetup: !auth.hasUsers(),
          signupsOpen: signupsAllowed(),
          licenseRequired: licenseRequired(),
          user,
        },
      });
    }),
  );

  router.post(
    "/register",
    wrap(async (req, res) => {
      if (disabled) throw new AuthError(409, "auth is disabled on this instance", "AUTH_DISABLED");
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const key = typeof body.licenseKey === "string" ? body.licenseKey.trim() : "";
      const referralCode = normalizeReferralCode(body.referralCode);
      let reservation = null;
      // A paid key always wins; a referral code is the free 24-hour path when no key is given.
      let useReferral = "";
      if (!signupsAllowed()) {
        if (!licenseRequired()) throw new AuthError(403, "sign-ups are closed on this console", "SIGNUPS_CLOSED");
        if (key) reservation = licenses.reserve(key);
        else if (referralCode) useReferral = referralCode;
        else throw new AuthError(403, "a license key or referral code is required to create an account", "LICENSE_REQUIRED");
      } else if (!key && referralCode) {
        useReferral = referralCode;
      }
      let created;
      try {
        created = await auth.register({
          username: body.username,
          password: body.password,
          displayName: body.displayName,
          license: null,
          referralCode: useReferral,
        });
        if (reservation) {
          const entitlement = await licenses.commitReservation(reservation, {
            userId: created.user.id,
            username: created.user.username,
          });
          created = {
            ...created,
            user: (await auth.setLicense(created.user.id, { ...entitlement, keyPrefix: reservation.keyPrefix })) || created.user,
          };
        }
      } catch (error) {
        if (reservation) licenses.releaseReservation(reservation);
        if (created) await auth.removeUser(created.user.id).catch(() => {});
        throw error;
      }
      setSessionCookie(req, res, created.session);
      res.status(201).json({ ok: true, data: { user: created.user, owner: created.user.role === "owner" } });
    }),
  );

  router.post(
    "/login",
    wrap(async (req, res) => {
      if (disabled) throw new AuthError(409, "auth is disabled on this instance", "AUTH_DISABLED");
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const { user, session } = await auth.login({
        username: body.username,
        password: body.password,
        ip: req.ip || "",
        userAgent: req.headers["user-agent"] || "",
      });
      setSessionCookie(req, res, session);
      res.status(200).json({ ok: true, data: { user } });
    }),
  );

  router.post(
    "/logout",
    wrap((req, res) => {
      if (!disabled) auth.logout(sessionToken(req));
      clearSessionCookie(req, res);
      res.status(200).json({ ok: true, data: { signedOut: true } });
    }),
  );

  router.get(
    "/me",
    wrap((req, res) => {
      if (disabled) {
        res.status(200).json({ ok: true, data: { user: LOCAL_USER } });
        return;
      }
      const user = requireUser(req, res, auth);
      if (user) res.status(200).json({ ok: true, data: { user } });
    }),
  );

  // Referral dashboard: the signed-in account's own code, who joined with it, and the
  // days it earned. Lives under /api/auth so even an expired plan can read its code.
  router.get(
    "/referral",
    wrap((req, res) => {
      if (disabled) {
        res.status(200).json({
          ok: true,
          data: { referral: { code: "", invited: [], count: 0, daysEarned: 0, referredBy: null } },
        });
        return;
      }
      const user = requireUser(req, res, auth);
      if (!user) return;
      const referral = auth.referralInfo(user.id);
      if (!referral) throw new AuthError(404, "account not found", "USER_NOT_FOUND");
      res.status(200).json({ ok: true, data: { referral } });
    }),
  );

  router.post(
    "/prefs",
    wrap(async (req, res) => {
      if (disabled) {
        res.status(200).json({ ok: true, data: { user: LOCAL_USER } });
        return;
      }
      const user = requireUser(req, res, auth);
      if (!user) return;
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const updated = await auth.updateProfile(user.id, {
        displayName: body.displayName,
        tutorialSeen: body.tutorialSeen,
      });
      res.status(200).json({ ok: true, data: { user: updated } });
    }),
  );

  router.post(
    "/redeem",
    wrap(async (req, res) => {
      if (disabled) throw new AuthError(409, "auth is disabled on this instance", "AUTH_DISABLED");
      const user = requireUser(req, res, auth);
      if (!user) return;
      if (!licenses) throw new AuthError(409, "license redemption is not enabled on this instance", "LICENSES_DISABLED");
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const key = typeof body.licenseKey === "string" ? body.licenseKey.trim() : "";
      if (!key) throw new AuthError(400, "licenseKey is required", "LICENSE_REQUIRED");
      const reservation = licenses.reserve(key);
      let entitlement;
      try {
        entitlement = await licenses.commitReservation(reservation, { userId: user.id, username: user.username });
      } catch (error) {
        licenses.releaseReservation(reservation);
        throw error;
      }
      // Renewal on an existing account: never shorten a still-active entitlement.
      const previous = user.license;
      if (previous && !previous.revoked) {
        if (previous.expiresAt === null) {
          entitlement = { ...entitlement, expiresAt: null, days: null };
        } else if (
          typeof previous.expiresAt === "string" &&
          entitlement.expiresAt &&
          Date.parse(previous.expiresAt) > Date.parse(entitlement.expiresAt)
        ) {
          entitlement = { ...entitlement, expiresAt: previous.expiresAt };
        }
      }
      const updated = await auth.setLicense(user.id, { ...entitlement, keyPrefix: reservation.keyPrefix });
      res.status(200).json({ ok: true, data: { user: updated } });
    }),
  );

  router.post(
    "/password",
    wrap(async (req, res) => {
      if (disabled) throw new AuthError(409, "auth is disabled on this instance", "AUTH_DISABLED");
      const user = requireUser(req, res, auth);
      if (!user) return;
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      await auth.changePassword(user.id, {
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
      });
      // changePassword revokes every session; mint a fresh one for this browser.
      const session = auth.createSession(user.id, { ip: req.ip || "", userAgent: req.headers["user-agent"] || "" });
      setSessionCookie(req, res, session);
      res.status(200).json({ ok: true, data: { user: auth.findById(user.id) } });
    }),
  );

  return router;
}
