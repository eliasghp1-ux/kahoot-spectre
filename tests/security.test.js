// tests/security.test.js — origin guard: same-host domains (kahoothack.cv) and loopback pass,
// cross-site origins and malformed origins fail.

import test from "node:test";
import assert from "node:assert/strict";

import { isAllowedOrigin } from "../server/security.js";

test("origin guard accepts the console's own host, including a domain deployment", () => {
  assert.equal(isAllowedOrigin("https://kahoothack.cv", "kahoothack.cv"), true);
  assert.equal(isAllowedOrigin("https://www.kahoothack.cv", "www.kahoothack.cv"), true);
  assert.equal(isAllowedOrigin("http://127.0.0.1:4242", "127.0.0.1:4242"), true);
  assert.equal(isAllowedOrigin("http://localhost:4242", "127.0.0.1:4242"), true, "loopback pair");
});

test("origin guard rejects cross-site, malformed, and hostless origins", () => {
  assert.equal(isAllowedOrigin("https://evil.example", "kahoothack.cv"), false);
  assert.equal(isAllowedOrigin("https://kahoothack.cv.evil.example", "kahoothack.cv"), false);
  assert.equal(isAllowedOrigin("https://kahoothack.cv:8443", "kahoothack.cv"), false, "port is part of the host match");
  assert.equal(isAllowedOrigin("not a url", "kahoothack.cv"), false);
  assert.equal(isAllowedOrigin("https://kahoothack.cv", ""), false);
  assert.equal(isAllowedOrigin("null", "kahoothack.cv"), false);
});
