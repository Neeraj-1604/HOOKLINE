import { createHmac, timingSafeEqual } from "node:crypto";

// Signs "<timestamp>.<rawBody>" with HMAC-SHA256 using the endpoint's shared secret.
export function signWebhook(secret, timestamp, rawBody) {
  const digest = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `v1=${digest}`;
}

// Constant-time comparison prevents attackers from guessing the signature byte by byte.
export function verifyWebhook(secret, timestamp, rawBody, signature) {
  if (typeof signature !== "string") return false;
  const expected = Buffer.from(signWebhook(secret, timestamp, rawBody));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}
