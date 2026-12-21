import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createCanonicalMoney } from "../../../../src/foundation/money";
import type { ProviderId } from "../../../../src/foundation/errors";
import { allocateProviderReference, routeProvider, canConsiderStripeReplay } from "../../../../src/infra/providers/router";
import type { ProviderRoute, RouteIntent } from "../../../../src/infra/providers/router";
import { encodeProviderAmount, decodeProviderAmount, sameCurrencyNet } from "../../../../src/infra/providers/money";
import { createProviderHttpClient } from "../../../../src/infra/providers/http-client";
import { correlateObservation } from "../../../../src/infra/providers/contract";
import type { Observation } from "../../../../src/infra/providers/contract";

const amount = createCanonicalMoney(5000n, "NGN");
const reference = allocateProviderReference("payment");
const intent: RouteIntent = { environment: "test", reference, operation: "initializeCheckout", region: "NG", method: "card", amount };
const routing = { byCurrency: {} };
function rail(provider: ProviderId, startsEnabled = true): ProviderRoute {
  const apiVersion = provider === "flutterwave" ? "v3" : provider === "stripe" ? "2025-08-27.basil" : "snapshot";
  return { scope: { provider, merchantRef: "merchant-" + provider, environment: "test", apiVersion }, startsEnabled,
    capabilities: ["initializeCheckout", "verifyPayment"].map(operation => ({
      operation: operation as "initializeCheckout" | "verifyPayment", region: "NG", method: "card",
      currency: "NGN", minMinor: 5000n, maxMinor: 100000n, apiVersion,
      endpoints: operation === "initializeCheckout"
        ? [{ method: "POST" as const, path: provider === "stripe" ? "/v1/checkout/sessions" : provider === "paystack" ? "/transaction/initialize" : "/v3/payments" }]
        : [{ method: "GET" as const, path: provider === "stripe" ? "/v1/payment_intents/:id" : provider === "paystack" ? "/transaction/verify/:id" : "/v3/transactions/:id/verify" }]
    })) };
}
const rails = [rail("stripe"), rail("paystack"), rail("flutterwave")];

describe("F15 endpoint conversion", () => {
  it.each([
    ["stripe", "ISK", 5n, "500"], ["stripe", "UGX", 5n, "500"],
    ["paystack", "XOF", 5n, "500"], ["paystack", "NGN", 5000n, "5000"],
    ["flutterwave", "NGN", 5000n, "50"]
  ] as const)("round trips %s %s", (provider, currency, minor, wire) => {
    const money = createCanonicalMoney(minor, currency);
    expect(encodeProviderAmount(provider, "checkout", money)).toBe(wire);
    expect(decodeProviderAmount(provider, "checkout", currency, wire)).toEqual(money);
  });
  it.each(["ISK", "UGX"] as const)("rejects nondivisible Stripe %s", currency => {
    expect(() => decodeProviderAmount("stripe", "checkout", currency, "501")).toThrow();
  });
  it("rejects XOF fractions, Flutterwave fractions, int32 overflow and refund minima", () => {
    expect(() => decodeProviderAmount("paystack", "checkout", "XOF", "501")).toThrow();
    expect(() => encodeProviderAmount("flutterwave", "checkout", createCanonicalMoney(5001n, "NGN"))).toThrow();
    expect(() => encodeProviderAmount("flutterwave", "refund", createCanonicalMoney(9900n, "NGN"))).toThrow();
    expect(() => encodeProviderAmount("flutterwave", "refund", createCanonicalMoney(900n, "KES"))).toThrow();
    expect(() => encodeProviderAmount("flutterwave", "checkout", createCanonicalMoney(214748364800n, "NGN"))).toThrow();
    expect(encodeProviderAmount("flutterwave", "refund", createCanonicalMoney(10000n, "NGN"))).toBe("100");
    expect(encodeProviderAmount("flutterwave", "refund", createCanonicalMoney(1000n, "KES"))).toBe("10");
  });
  it("keeps fees with a separate currency out of net principal", () => {
    expect(sameCurrencyNet(amount, createCanonicalMoney(10n, "USD"))).toBeUndefined();
    expect(sameCurrencyNet(amount, createCanonicalMoney(10n, "NGN"))?.amountMinor).toBe(4990n);
  });
});

describe("F15 routing", () => {
  it("prefers override, currency, fallback and configured order with overlap warning", () => {
    expect(routeProvider(rails, { byCurrency: { NGN: "paystack" } }, { ...intent, override: "stripe" }).request.provider).toBe("stripe");
    expect(routeProvider(rails, { byCurrency: { NGN: "paystack" }, fallback: "flutterwave" }, intent).request.provider).toBe("paystack");
    expect(routeProvider(rails, { byCurrency: {}, fallback: "flutterwave" }, intent).request.provider).toBe("flutterwave");
    expect(routeProvider(rails, routing, intent)).toMatchObject({ request: { provider: "stripe" }, warning: "ambiguous_overlap" });
  });
  it("blocks disabled starts but permits pinned historical reads", () => {
    const original = routeProvider(rails, routing, intent).request;
    const disabled = [rail("stripe", false), rail("paystack")];
    expect(() => routeProvider(disabled, routing, { ...intent, override: "stripe" })).toThrow();
    expect(routeProvider(disabled, routing, { ...intent, operation: "verifyPayment", pinned: original }).request).toMatchObject({ provider: "stripe", reference });
    expect(() => routeProvider(disabled, routing, { ...intent, operation: "verifyPayment", pinned: { ...original, merchantRef: "other" } })).toThrow();
    expect(() => routeProvider(disabled, routing, { ...intent, operation: "verifyPayment", pinned: { ...original, environment: "live" } })).toThrow();
  });
  it("rejects incompatible plan, method, amount, region and reference", () => {
    expect(() => routeProvider(rails, routing, { ...intent, plan: { revision: "r1", amount: createCanonicalMoney(6000n, "NGN") } })).toThrow();
    expect(() => routeProvider(rails, routing, { ...intent, method: "mobile_money" })).toThrow();
    expect(() => routeProvider(rails, routing, { ...intent, region: "US" })).toThrow();
    expect(() => routeProvider(rails, routing, { ...intent, amount: createCanonicalMoney(1n, "NGN") })).toThrow();
    expect(() => routeProvider(rails, routing, { ...intent, reference: "new" })).toThrow();
    expect(allocateProviderReference("refund", "abcdefghijkl")).toMatch(/^[a-z]{12}-ref-[a-f0-9]{32}$/);
  });
  it("quarantines mismatched evidence across rails", () => {
    for (const r of rails) {
      const expected = routeProvider([r], routing, intent).request;
      const obs: Observation = { ...r.scope, reference, amount, schemaVersion: 1, source: "api_read", observedAt: 1000,
        effectiveAt: 999, ids: { payment: "p1" }, resource: "payment", outcome: "verified_success", nextAction: "none", reason: "confirmed" };
      expect(correlateObservation(obs, expected).outcome).toBe("verified_success");
      expect(correlateObservation(obs, { ...expected, merchantRef: "wrong" })).toMatchObject({ outcome: "mismatch", ids: {}, nextAction: "review" });
    }
  });
});

describe("transport safety", () => {
  const schema = z.object({ ok: z.boolean() });
  const decision = routeProvider(rails, routing, { ...intent, operation: "verifyPayment" });
  const req = { decision, path: "/v1/payment_intents/pi_test", method: "GET" as const, credential: { scope: decision.request, readSecret: () => "synthetic-secret" }, schema, deadlineMs: 10_000 };
  const json = () => new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } });
  it("rejects unsafe or unqualified inputs with zero fetch calls", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const send = createProviderHttpClient({ fetch, now: () => 0 });
    for (const path of ["https://elsewhere.invalid", "//evil.invalid", "/v1/%2e%2e/x", "/v2/payments"]) {
      await expect(send({ ...req, path })).rejects.toMatchObject({ possiblyDispatched: false });
    }
    await expect(send({ ...req, decision: { request: decision.request, endpoints: decision.endpoints } })).rejects.toThrow();
    await expect(send({ ...req, deadlineMs: 0 })).rejects.toThrow();
    await expect(send({ ...req, path: "/v1/customers" })).rejects.toMatchObject({ category: "ProviderCapabilityError" });
    await expect(send({ ...req, credential: { ...req.credential, scope: { ...decision.request, merchantRef: "wrong" } } })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("retries a read once with jitter and Retry-After", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "2" } })).mockResolvedValueOnce(json());
    const delay = vi.fn(async () => undefined);
    const send = createProviderHttpClient({ fetch, now: () => 0, random: () => 0.5, delay });
    await expect(send(req)).resolves.toEqual({ ok: true });
    expect(delay).toHaveBeenCalledWith(2000, undefined);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe("error");
  });
  it("honors budget before retrying", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 429, headers: { "Retry-After": "20" } }));
    await expect(createProviderHttpClient({ fetch, now: () => 0 })(req)).rejects.toMatchObject({ category: "ProviderRateLimitError", retryAfterMs: 20000 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("does not retry a possibly dispatched mutation or leak raw errors", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("synthetic-secret private@example.invalid"));
    const send = createProviderHttpClient({ fetch, now: () => 0 });
    const mutation = routeProvider(rails, routing, { ...intent, providerRequestKey: "key_1" });
    const error = await send({ ...req, decision: mutation, method: "POST", path: "/v1/checkout/sessions" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ outcome: "unknown", possiblyDispatched: true, nextAction: "reconcile_operation" });
    expect(JSON.stringify(error)).not.toContain("synthetic-secret");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(send({ ...req, decision: mutation, method: "POST", path: "/v1/checkout/sessions" })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(() => routeProvider(rails, routing, { ...intent, pinned: mutation.request })).toThrow();
    expect(routeProvider(rails, routing, { ...intent, operation: "verifyPayment", pinned: mutation.request }).request.reference).toBe(reference);
  });
  it.each([
    () => new Response("{}", { headers: { "Content-Type": "text/html" } }),
    () => new Response("x".repeat(1_048_577), { headers: { "Content-Type": "application/json" } }),
    () => new Response('{"ok":3}', { headers: { "Content-Type": "application/json" } }),
    () => new Response(null, { status: 302 })
  ])("rejects incompatible response without retry", async response => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response());
    await expect(createProviderHttpClient({ fetch, now: () => 0 })(req)).rejects.toMatchObject({ category: "ProviderValidationError" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("edge cases for bounded transport", () => {
  const decision = routeProvider(rails, routing, { ...intent, operation: "verifyPayment" });
  const req = { decision, path: "/v1/payment_intents/id", method: "GET" as const,
    credential: { scope: decision.request, readSecret: () => "synthetic-secret" }, schema: z.object({ ok: z.boolean() }), deadlineMs: 1000 };
  it("cancels before dispatch and stops an in-flight read without retry", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      controller.abort();
      throw new Error("private");
    });
    const send = createProviderHttpClient({ fetch, now: () => 0 });
    await expect(send({ ...req, signal: AbortSignal.abort() })).rejects.toMatchObject({ possiblyDispatched: false, category: "ProviderTimeoutError" });
    expect(fetch).toHaveBeenCalledTimes(0);
    await expect(send({ ...req, signal: controller.signal })).rejects.toMatchObject({ possiblyDispatched: true, category: "ProviderTimeoutError" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("makes at most two transient read attempts and applies deterministic jitter", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(null, { status: 503 }));
    const delay = vi.fn(async () => undefined);
    await expect(createProviderHttpClient({ fetch, now: () => 0, random: () => 0.5, delay })(req)).rejects.toMatchObject({ category: "ProviderDownError" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledWith(200, undefined);
  });
  it("rejects a mismatched account before reading its credential", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const readSecret = vi.fn(() => "synthetic-secret");
    await expect(createProviderHttpClient({ fetch, now: () => 0 })({ ...req,
      credential: { scope: { ...decision.request, environment: "live" }, readSecret } })).rejects.toMatchObject({ category: "ProviderCapabilityError" });
    expect(readSecret).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects unsupported method/money combinations before calling the transport", () => {
    const flw = rail("flutterwave");
    const configured = { ...flw, capabilities: [{ ...flw.capabilities[0]!, method: "bank_transfer" as const }] };
    expect(() => routeProvider([configured], routing, { ...intent, method: "bank_transfer", plan: { revision: "plan_1", amount } })).toThrow();
    expect(() => routeProvider([flw], routing, { ...intent, amount: createCanonicalMoney(5001n, "NGN") })).toThrow();
  });
});

it("considers Stripe replay only with identical persisted parameters and a conservative window after reconciliation", () => {
  const original = { ...rails[0]!.scope, reference, operation: "initializeCheckout" as const, endpoint: "/v1/checkout/sessions",
    requestDigest: "a".repeat(64), providerRequestKey: "key_1", firstDispatchMs: 0 };
  expect(canConsiderStripeReplay(original, original, 1000, 15000, true)).toBe(true);
  expect(canConsiderStripeReplay(original, original, 86400000 - 15000, 15000, true)).toBe(false);
  expect(canConsiderStripeReplay(original, { ...original, providerRequestKey: "replacement" }, 1000, 15000, true)).toBe(false);
  expect(canConsiderStripeReplay(original, original, 1000, 15000, false)).toBe(false);
  expect(canConsiderStripeReplay(original, { ...original, merchantRef: "wrong" }, 1000, 15000, true)).toBe(false);
});

it("applies default, capped and remaining operation timeout before fetch", async () => {
  const decision = routeProvider(rails, routing, { ...intent, operation: "verifyPayment" });
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } }));
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    const send = createProviderHttpClient({ fetch, now: () => 1000 });
    const request = { decision, path: "/v1/payment_intents/pi_1", method: "GET" as const,
      credential: { scope: decision.request, readSecret: () => "synthetic-secret" },
      schema: z.object({ ok: z.boolean() }), deadlineMs: 30_000 };
    await send(request);
    await send({ ...request, timeoutMs: 20_000 });
    await send({ ...request, deadlineMs: 1500 });
    expect(timeout.mock.calls.map(c => c[0])).toEqual([10_000, 15_000, 500]);
  } finally { timeout.mockRestore(); }
});
