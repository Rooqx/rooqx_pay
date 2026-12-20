import { createHmac, timingSafeEqual } from "node:crypto";
import { RooqxError } from "../../../foundation/errors";
import { MAX_PROVIDER_BYTES, paystackSigningScheme } from "../contract";
import type { PaystackSigningPolicy } from "../contract";

/** Keys arrive in current, previous order from the scoped credential resolver. */
export interface SigningKey {
  readonly id: string;
  readonly secret: string;
  readonly enabled: boolean;
}

const hex = /^[a-f0-9]{128}$/;
const keyId = /^whk_[A-Za-z0-9_-]{1,128}$/;
const invalid = () => new RooqxError("VALIDATION_ERROR");

/** Authenticate exact bytes; this does not establish a payment or refund outcome.
 * Overlap expires at the configured instant, and a revoked key never qualifies.
 */
export function verifyPaystackSignature(raw: Uint8Array, headers: Headers, now: number,
  policy: PaystackSigningPolicy, keys: readonly SigningKey[], legacySecret?: string): "current" | "legacy" {
  if (!Number.isSafeInteger(now) || now < 0 || raw.byteLength > MAX_PROVIDER_BYTES) throw invalid();
  const scheme = paystackSigningScheme(policy, headers.has("Paystack-Signature"));
  const matches = (secret: string, signature: string, timestamp?: string) => {
    if (!hex.test(signature)) return false;
    const hmac = createHmac("sha512", secret);
    if (timestamp !== undefined) hmac.update(timestamp + ".");
    return timingSafeEqual(hmac.update(raw).digest(), Buffer.from(signature, "hex"));
  };
  if (scheme === "legacy") {
    const signature = headers.get("x-paystack-signature") ?? "";
    if (policy.mode === "legacy_api_secret" && policy.acknowledgedUnmigratedEndpoint === true && legacySecret && matches(legacySecret, signature)) return "legacy";
    throw invalid();
  }
  if (scheme !== "current") throw invalid();
  const header = headers.get("Paystack-Signature") ?? "";
  if (header.length > 8192) throw invalid();
  const timestamps: string[] = [];
  const signatures: [string, string][] = [];
  for (const field of header.split(",")) {
    const part = field.trim();
    if (part.startsWith("t=")) timestamps.push(part.slice(2));
    else if (part.startsWith("v1=")) {
      const [id, signature, extra] = part.slice(3).split(":");
      if (!id || !signature || extra !== undefined || !keyId.test(id) || !hex.test(signature)) throw invalid();
      signatures.push([id, signature]);
    }
  }
  const timestamp = timestamps[0];
  if (timestamps.length !== 1 || !timestamp || !/^(0|[1-9][0-9]{0,12})$/.test(timestamp) ||
    Math.abs(now - Number(timestamp) * 1000) > 300_000 || !signatures.length ||
    keys.length > 2 || new Set(keys.map(key => key.id)).size !== keys.length) throw invalid();
  let valid = false;
  for (const [index, key] of keys.entries()) {
    if (key.enabled !== true || !keyId.test(key.id) || !/^whsec_[^\r\n]+$/.test(key.secret) ||
      (index === 1 && (policy.mode !== "current" || !Number.isSafeInteger(policy.previousValidUntil) ||
        now >= (policy.previousValidUntil ?? 0)))) continue;
    for (const [id, signature] of signatures) {
      if (id === key.id && matches(key.secret, signature, timestamp)) valid = true;
    }
  }
  // A present current header is authoritative even when invalid; never try the API key.
  if (!valid) throw invalid();
  return "current";
}
