import { createHash, timingSafeEqual } from "node:crypto";

export function isAuthConfigured(token) {
  return typeof token === "string" && Buffer.byteLength(token, "utf8") >= 32;
}

export function isAuthorized(authorization, expectedToken) {
  if (!isAuthConfigured(expectedToken) || typeof authorization !== "string") {
    return false;
  }

  const match = /^Bearer ([^\s]+)$/i.exec(authorization);
  if (!match) return false;

  const expected = createHash("sha256").update(expectedToken, "utf8").digest();
  const supplied = createHash("sha256").update(match[1], "utf8").digest();
  return timingSafeEqual(expected, supplied);
}
