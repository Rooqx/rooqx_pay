import { createRequire } from "node:module";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { paystack, paystackRequestDigest } from "@rooqx-pay/core/paystack";
import type { PaystackOptions } from "@rooqx-pay/core/paystack";

const require = createRequire(import.meta.url);
const cjs = require("@rooqx-pay/core/paystack") as typeof import("@rooqx-pay/core/paystack");
const scope = { provider: "paystack", merchantRef: "synthetic-merchant", environment: "test", apiVersion: "2026-12-20" } as const;
const reference = "rqx-pay-" + "1".repeat(32);
const refundRef = "rqx-ref-" + "2".repeat(32);
const amount = { kind: "canonical_money", currency: "NGN", amountMinor: 5000n } as const;
const key = "whsec_synthetic_fixture";
const capabilities: PaystackOptions["capabilities"] = [
  { operation: "initializeCheckout", method: "card", region: "NG", currency: "NGN", minMinor: 5000n, maxMinor: 100000n, apiVersion: scope.apiVersion,
    endpoints: [{ method: "POST", path: "/transaction/initialize" }] },
  { operation: "verifyPayment", method: "card", region: "NG", currency: "NGN", minMinor: 1n, maxMinor: 100000n, apiVersion: scope.apiVersion,
    endpoints: [{ method: "GET", path: "/transaction/verify/:id" }] },
  { operation: "createRefund", method: "card", region: "NG", currency: "NGN", minMinor: 1n, maxMinor: 100000n, apiVersion: scope.apiVersion,
    endpoints: [{ method: "POST", path: "/refund" }] },
  { operation: "getRefund", method: "card", region: "NG", currency: "NGN", minMinor: 1n, maxMinor: 100000n, apiVersion: scope.apiVersion,
    endpoints: [{ method: "GET", path: "/refund" }] }
];
const claimed = new Map<string, string>();
const options: PaystackOptions = {
  scope, capabilities, resolveAccount: () => ({ credential: { scope, readSecret: () => "sk_test_synthetic" }, integrationId: "42", verification: { method: "operator_attested_binding", evidenceRef: "synthetic-approval", verifiedAtMs: Date.now() - 1, credentialVersion: 1 }, capabilities, startsEnabled: true }),
  operationContext: () => ({ deadlineMs: Date.now() + 30_000, email: "fixture@example.invalid" }),
  consumeDispatch: async request => {
    if (!request.requestDigest) return { decision: "denied" };
    const identity = JSON.stringify([request.provider, request.merchantRef, request.environment, request.operation, request.reference.toLowerCase()]);
    const prior = claimed.get(identity);
    if (prior !== undefined) return prior === request.requestDigest ? { decision: "recover", requestDigest: prior } : { decision: "denied" };
    claimed.set(identity, request.requestDigest);
    return { decision: "dispatch", requestDigest: request.requestDigest };
  },
  resolveSigning: () => ({ scope, integrationId: "42", policy: { mode: "current" }, keys: [{ id: "whk_fixture", enabled: true, secret: key }] })
};
const base = { ...scope, region: "NG", method: "card", reference, amount, operationId: "synthetic-op" } as const;
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });

afterEach(() => { vi.unstubAllGlobals(); claimed.clear(); });
describe("built Paystack ESM/CJS offline contracts", () => {
  it.each([["ESM", paystack], ["CJS", cjs.paystack]] as const)("%s verifies current webhook bytes without treating receipt as capture", async (_, factory) => {
    const adapter = factory(options);
    const raw = Buffer.from(`{"event":"charge.success", "data":{"domain":"test","id":9007199254740993,"reference":"${reference}"}}`);
    const t = String(Math.floor(Date.now() / 1000));
    const mac = createHmac("sha512", key).update(t + ".").update(raw).digest("hex");
    const headers = new Headers({ "Paystack-Signature": `t=${t},v1=whk_fixture:${mac}` });
    expect((await adapter.parseAndVerifyWebhook(raw, headers)).observations[0]).toMatchObject({ outcome: "pending", ids: { transaction: "9007199254740993" } });
    await expect(adapter.parseAndVerifyWebhook(Buffer.from(raw.toString().replace(", ", ",")), headers)).rejects.toThrow();
  });
  it("does not construct an unconfigured adapter in either module format", () => {
    expect(() => paystack()).toThrow();
    expect(() => cjs.paystack()).toThrow();
  });
  it("T12 duplicate refund lookup binds individual ID, charge and partial amount on the built export", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response("synthetic conflict", { status: 409 }))
      .mockResolvedValueOnce(json({ status: true, data: [{ domain: "test", integration: 42, transaction: 100, id: 101,
        reference: refundRef, amount: 1234, currency: "NGN", status: "processed" }], meta: { total: 1, page: 1, pageCount: 1 } }));
    vi.stubGlobal("fetch", fetch);
    const request = { ...base, reference: refundRef, operation: "createRefund", originalChargeId: "100",
      amount: { ...amount, amountMinor: 1234n } } as const;
    const body = JSON.stringify({ transaction: "100", amount: 1234, currency: "NGN", reference: refundRef });
    const approved = { ...request, requestDigest: paystackRequestDigest(request, "POST", "/refund", body) };
    const result = await paystack(options).createRefund(approved);
    expect(result.observations[0]).toMatchObject({ outcome: "verified_success", ids: { refund: "101", charge: "100" }, amount: request.amount });
    fetch.mockResolvedValueOnce(json({ status: true, data: [], meta: { total: 0, page: 1, pageCount: 1 } }));
    expect((await cjs.paystack(options).createRefund(approved)).reviewRequired).toBe(true);
    expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ["https://api.paystack.co/refund", "POST"], ["https://api.paystack.co/refund?reference=" + refundRef, "GET"],
      ["https://api.paystack.co/refund?reference=" + refundRef, "GET"]
    ]);
  });
  it("F15 initializes exact approved amount, then verifies gross amount by original reference", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json({ status: true, data: { reference, access_code: "fixture", authorization_url: "https://checkout.paystack.com/fixture" } }))
      .mockResolvedValueOnce(json({ status: true, data: { id: "901", reference, domain: "test", status: "success", currency: "NGN", amount: 5000,
        channel: "card", paid_at: "2026-12-19T00:00:00Z" } }));
    vi.stubGlobal("fetch", fetch);
    const a = paystack(options);
    const request = { ...base, operation: "initializeCheckout" } as const;
    const body = JSON.stringify({ email: "fixture@example.invalid", amount: "5000", currency: "NGN", reference, channels: ["card"] });
    expect((await a.initializeCheckout({ ...request, requestDigest: paystackRequestDigest(request, "POST", "/transaction/initialize", body) })).observations[0]?.outcome).toBe("pending");
    expect((await a.verifyPayment({ ...base, operation: "verifyPayment" })).observations[0]).toMatchObject({ outcome: "verified_success", amount });
    expect(fetch.mock.calls[0]?.[1]?.body).toBe(body);
    expect(String(fetch.mock.calls[1]?.[0])).toBe("https://api.paystack.co/transaction/verify/" + reference);
  });
});
