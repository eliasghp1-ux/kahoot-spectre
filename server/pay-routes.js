// server/pay-routes.js — public crypto-checkout surface, mounted at /api/pay BEFORE the
// auth gate in server/index.js (a buyer pays before they have an account).
//
//   GET  /api/pay/config          → enabled, plans (EUR), coins + receive addresses
//   POST /api/pay/order           → {plan, coin} → pending order with a unique exact amount
//   GET  /api/pay/order/:id       → order view; re-checks the chain (throttled) while pending
//   POST /api/pay/order/:id/check → {txid?} → force a check; a paid order carries the key
//
// The order id is the only credential: 96 random bits, so knowing it is proof of purchase.

import { Router } from "express";
import { createRateLimiter } from "./security.js";
import { PaymentError } from "./payments.js";

/**
 * @param {{payments: ReturnType<typeof import("./payments.js").createPayments>}} deps
 * @returns {import("express").Router}
 */
export function createPayRouter({ payments }) {
  const router = Router();

  const wrap = (handler) => (req, res, next) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((error) => {
        if (res.headersSent) {
          next(error);
          return;
        }
        const known = error instanceof PaymentError;
        const status = known ? error.status : Number.isInteger(error?.status) ? error.status : 500;
        const message = known ? error.message : Number.isInteger(error?.status) ? error.message : "internal error";
        res.status(status).json({ ok: false, error: message, code: error?.code || "PAYMENT_ERROR" });
      });
  };

  // Creating orders hits the exchange-rate API and writes orders.json — keep it tight per IP.
  const orderLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 30,
    name: "pay-order",
    message: "too many checkout attempts — wait a few minutes",
  });
  // Polling and explicit txid checks hit public chain RPCs — cap them per IP.
  const checkLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 90,
    name: "pay-check",
    message: "too many payment checks — wait a minute",
  });

  router.get(
    "/config",
    wrap((_req, res) => {
      res.status(200).json({ ok: true, data: payments.config() });
    }),
  );

  router.post(
    "/order",
    orderLimiter,
    wrap(async (req, res) => {
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const order = await payments.createOrder({ plan: body.plan, coin: body.coin });
      res.status(201).json({ ok: true, data: { order } });
    }),
  );

  router.get(
    "/order/:id",
    checkLimiter,
    wrap(async (req, res) => {
      const order = await payments.checkOrder(req.params.id, {});
      res.status(200).json({ ok: true, data: { order } });
    }),
  );

  router.post(
    "/order/:id/check",
    checkLimiter,
    wrap(async (req, res) => {
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const txid = typeof body.txid === "string" ? body.txid : "";
      const order = await payments.checkOrder(req.params.id, txid ? { txid } : {});
      res.status(200).json({ ok: true, data: { order } });
    }),
  );

  return router;
}
