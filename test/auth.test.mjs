import test from "node:test";
import assert from "node:assert/strict";
import { isAuthConfigured, isAuthorized } from "../src/auth.mjs";

const token = "toloou-test-token-that-is-at-least-32-characters";

test("auth configuration requires a token of at least 32 bytes", () => {
  assert.equal(isAuthConfigured(token), true);
  assert.equal(isAuthConfigured("too-short"), false);
  assert.equal(isAuthConfigured(undefined), false);
});

test("rejects requests when auth is not configured", () => {
  assert.equal(isAuthorized(`Bearer ${token}`, undefined), false);
  assert.equal(isAuthorized(`Bearer ${token}`, "short"), false);
});

test("rejects missing, wrong, and malformed bearer credentials", () => {
  assert.equal(isAuthorized(undefined, token), false);
  assert.equal(isAuthorized("", token), false);
  assert.equal(isAuthorized("Basic abc", token), false);
  assert.equal(isAuthorized("Bearer", token), false);
  assert.equal(isAuthorized("Bearer wrong-token-value-that-is-long-enough", token), false);
  assert.equal(isAuthorized(`Bearer ${token} extra`, token), false);
});

test("accepts a valid bearer token", () => {
  assert.equal(isAuthorized(`Bearer ${token}`, token), true);
});
