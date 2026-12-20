import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyPaystackSignature } from "../../../../../src/infra/providers/paystack/signature";

const raw = Buffer.from('{"event":"charge.success", "data":{"amount":5000}}');
const now = 1_800_000_000_000;
const current = { id: "whk_current", secret: "whsec_synthetic_current", enabled: true };
const previous = { id: "whk_previous", secret: "whsec_synthetic_previous", enabled: true };
const legacy = "sk_test_synthetic_legacy";
const stamp = String(now / 1000);
const mac = (secret: string, bytes: Uint8Array, timestamp?: string) => {
  const h = createHmac("sha512", secret);
  if (timestamp !== undefined) h.update(timestamp + ".");
  return h.update(bytes).digest("hex");
};
const header = (key = current, timestamp = stamp) => `t=${timestamp},v1=${key.id}:${mac(key.secret, raw, timestamp)}`;
const check = (headers: Headers, bytes = raw, at = now) => verifyPaystackSignature(bytes, headers, at,
  { mode: "current", previousValidUntil: now + 60_000 }, [current, previous], legacy);

describe("T15 Paystack signing migration", () => {
  it("accepts current raw bytes and rejects altered whitespace", () => {
    const headers = new Headers({ "Paystack-Signature": header() });
    expect(check(headers)).toBe("current");
    expect(() => check(headers, Buffer.from(raw.toString().replace(", ", ",")))).toThrow();
  });
  it("checks overlap, expiry, disabled key and future/stale timestamps", () => {
    const headers = new Headers({ "Paystack-Signature": header(previous) });
    expect(check(headers)).toBe("current");
    expect(() => check(headers, raw, now + 60_000)).toThrow();
    expect(() => verifyPaystackSignature(raw, headers, now, { mode: "current", previousValidUntil: now + 60_000 }, [current, { ...previous, enabled: false }])).toThrow();
    for (const drift of [-301, 301]) expect(() => check(new Headers({ "Paystack-Signature": header(current, String(now / 1000 + drift)) }))).toThrow();
  });
  it("accepts exactly 300 seconds and either eligible v1 during overlap", () => {
    const second = header(previous).split(",")[1];
    const headers = new Headers({ "Paystack-Signature": header(current) + "," + second + ",future=ignored" });
    expect(check(headers)).toBe("current");
    for (const drift of [-300, 300]) expect(check(new Headers({ "Paystack-Signature": header(current, String(now / 1000 + drift)) }))).toBe("current");
    headers.set("Paystack-Signature", header(current).replace(/:[a-f0-9]{128}$/, ":" + "0".repeat(128)) + "," + second);
    expect(check(headers)).toBe("current");
    expect(() => check(new Headers({ "Paystack-Signature": header() + ",t=" + stamp }))).toThrow();
    expect(() => check(new Headers({ "Paystack-Signature": header().replace("whk_current", "whk_unrecognized") }))).toThrow();
  });
  it("never downgrades invalid current to valid legacy", () => {
    const headers = new Headers({ "x-paystack-signature": mac(legacy, raw), "Paystack-Signature": header() });
    expect(check(headers)).toBe("current");
    headers.set("Paystack-Signature", "invalid");
    expect(() => check(headers)).toThrow();
    headers.delete("Paystack-Signature");
    expect(() => check(headers)).toThrow();
    expect(verifyPaystackSignature(raw, headers, now, { mode: "legacy_api_secret", acknowledgedUnmigratedEndpoint: true }, [], legacy)).toBe("legacy");
  });
});
