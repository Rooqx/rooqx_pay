import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createCanonicalMoney } from "../../../../src/foundation/money";
import type { ProviderId } from "../../../../src/foundation/errors";
import { correlateObservation, failedRenewal, stripeTrialFact } from "../../../../src/infra/providers/contract";
import type { BillingFact, Observation, ObservationExpectation } from "../../../../src/infra/providers/contract";
import { allocateProviderReference, routeProvider, canConsiderStripeReplay } from "../../../../src/infra/providers/router";
import type { ProviderRoute, RouteIntent } from "../../../../src/infra/providers/router";
import { createProviderHttpClient } from "../../../../src/infra/providers/http-client";

const amount = createCanonicalMoney(10000n, "NGN");
const paymentRef = "rqx-pay-" + "a".repeat(32);
const refundRef = "rqx-ref-" + "b".repeat(32);
const routing = { byCurrency: {} };
const intent: RouteIntent = { environment: "test", reference: paymentRef, operation: "initializeCheckout", region: "NG", method: "card", amount };
const refundIntent: RouteIntent = { ...intent, operation: "createRefund", reference: refundRef, originalChargeId: "charge_1", resourceId: "refund_1" };

function rail(provider: ProviderId): ProviderRoute {
  const apiVersion = provider === "stripe" ? "2025-08-27.basil" : provider === "flutterwave" ? "v3" : "snapshot";
  const prefix = provider === "stripe" ? "/v1" : provider === "flutterwave" ? "/v3" : "";
  return { scope: { provider, merchantRef: "merchant-" + provider, environment: "test", apiVersion }, startsEnabled: true,
    capabilities: (["initializeCheckout", "verifyPayment", "createRefund", "getRefund", "retryRefund"] as const).map(operation => ({
      operation, region: "NG", method: "card", currency: "NGN", minMinor: 5000n, maxMinor: 100000n, apiVersion,
      endpoints: [{ method: operation === "verifyPayment" || operation === "getRefund" ? "GET" : "POST",
        path: prefix + (operation === "initializeCheckout" ? "/checkout/sessions" :
          operation === "verifyPayment" ? "/payment_intents/:id" : operation === "getRefund" ? "/refunds/:id" : "/refunds") }]
    })) };
}

const providers = ["stripe", "paystack", "flutterwave"] as const;
function paymentObservation(provider: ProviderId): Observation {
  return { ...rail(provider).scope, reference: paymentRef, amount, schemaVersion: 1, source: "api_read", observedAt: 1000,
    effectiveAt: 999, ids: { payment: "payment_1" }, resource: "payment", outcome: "verified_success", nextAction: "none", reason: "confirmed" };
}
function expectQuarantine(result: Observation) {
  expect(result).toMatchObject({ outcome: "mismatch", nextAction: "review", ids: {} });
  expect(result).not.toHaveProperty("amount");
  expect(result).not.toHaveProperty("fee");
}

describe("C1 approved correlation", () => {
  it.each(providers)("requires approved principal and resource for %s payment success", provider => {
    const r = rail(provider);
    const obs = paymentObservation(provider);
    const expected = routeProvider([r], routing, intent).request;
    expect(correlateObservation(obs, expected).outcome).toBe("verified_success");
    const identity = { ...r.scope, reference: paymentRef };
    expectQuarantine(correlateObservation(obs, identity));
    expectQuarantine(correlateObservation(obs, { ...identity, resource: "payment" }));
    const explicit: ObservationExpectation = { ...identity, resource: "payment", amount, ids: { payment: "payment_1" } };
    expect(correlateObservation(obs, explicit).outcome).toBe("verified_success");
    expectQuarantine(correlateObservation({ ...obs, amount: createCanonicalMoney(1n, "NGN") }, expected));
    expectQuarantine(correlateObservation({ ...obs, amount: createCanonicalMoney(10000n, "USD") }, expected));
    expectQuarantine(correlateObservation(obs, expected, undefined, createCanonicalMoney(1n, "NGN")));
    expectQuarantine(correlateObservation(obs, { ...expected, resource: "refund" }));
    expectQuarantine(correlateObservation({ ...obs, resource: "subscription", ids: { subscription: "sub_1" } }, expected));
    expectQuarantine(correlateObservation({ ...obs, ids: { customer: "cus_1" } }, expected));
    expectQuarantine(correlateObservation({ ...obs, ids: { payment: "other" } }, explicit));
    expectQuarantine(correlateObservation(obs, { ...expected, resourceId: "other" }));
    expectQuarantine(correlateObservation(obs, { ...expected, operation: "verifyCredentials", resource: "payment" }));
    expectQuarantine(correlateObservation({ ...obs, ids: undefined } as unknown as Observation, expected));
    expectQuarantine(correlateObservation(null as unknown as Observation, expected));
    const { amount: _amount, ...missingAmount } = obs;
    expect(_amount).toBe(amount);
    expectQuarantine(correlateObservation(missingAmount, expected));
  });

  it.each(providers)("requires individual refund and original charge bindings for %s", provider => {
    const route = routeProvider([rail(provider)], routing, refundIntent).request;
    const obs: Observation = { ...paymentObservation(provider), reference: refundRef, resource: "refund",
      ids: { refund: "refund_1", charge: "charge_1" } };
    expect(correlateObservation(obs, route).outcome).toBe("verified_success");
    expectQuarantine(correlateObservation({ ...obs, ids: { charge: "charge_1" } }, route));
    expectQuarantine(correlateObservation({ ...obs, ids: { refund: "other", charge: "charge_1" } }, route));
    expectQuarantine(correlateObservation({ ...obs, ids: { refund: "refund_1", charge: "other" } }, route));
    expectQuarantine(correlateObservation({ ...obs, ids: { refund: "refund_1" } }, route));
    expectQuarantine(correlateObservation(obs, { ...route, ids: { charge: "other" } }));
    const explicit: ObservationExpectation = { ...rail(provider).scope, reference: refundRef, resource: "refund", amount,
      ids: { refund: "refund_1", charge: "charge_1" } };
    expect(correlateObservation(obs, explicit).outcome).toBe("verified_success");
    expectQuarantine(correlateObservation(obs, { ...explicit, ids: { refund: "refund_1" } }));
  });

  it("keeps unmatched Flutterwave refund in review even if amount and charge match", () => {
    const expected = { ...rail("flutterwave").scope, reference: refundRef, resource: "refund" as const, amount, ids: { charge: "charge_1" } };
    const obs: Observation = { ...paymentObservation("flutterwave"), reference: refundRef, resource: "refund", ids: { charge: "charge_1", refund: "new" } };
    expectQuarantine(correlateObservation(obs, expected));
    expect(correlateObservation(obs, { ...expected, ids: { charge: "charge_1", refund: "new" } }).outcome).toBe("verified_success");
  });

  it("keeps nonfinancial success usable and preserves unknown/action-required outcomes", () => {
    const obs: Observation = { ...paymentObservation("stripe"), resource: "subscription", ids: { subscription: "sub_1" } };
    const target: ObservationExpectation = { ...rail("stripe").scope, reference: paymentRef, resource: "subscription", ids: { subscription: "sub_1" } };
    expect(correlateObservation(obs, target).outcome).toBe("verified_success");
    expectQuarantine(correlateObservation({ ...obs, ids: {} }, target));
    const payment = paymentObservation("stripe");
    const expected = routeProvider([rail("stripe")], routing, intent).request;
    expectQuarantine(correlateObservation({ ...payment, ids: { session: "cs_1" } }, expected));
    expect(correlateObservation({ ...payment, outcome: "unknown", nextAction: "review", reason: "unknown_status" }, expected).outcome).toBe("unknown");
    expect(correlateObservation({ ...payment, outcome: "action_required", nextAction: "customer_action", reason: "customer_action" }, expected).outcome).toBe("action_required");
  });
});

describe("C2 distinct Stripe and Paystack billing facts", () => {
  const intended = { customerId: "cus_a", subscriptionId: "sub_a", itemId: "item_a", planRevision: "rev1", trialEnd: 2000 };
  const actual = { ...intended, itemIds: [intended.itemId], status: "trialing" };
  const evidence: Observation = { ...paymentObservation("stripe"), resource: "subscription", ids: { customer: "cus_a", subscription: "sub_a", item: "item_a" } };
  it("returns a genuine trial separate from verified payment and failed renewal", () => {
    const payment: BillingFact = { kind: "payment", evidence: paymentObservation("stripe") };
    const trial = stripeTrialFact(evidence, actual, intended);
    const renewal = failedRenewal({ ...evidence, ids: { invoice: "inv_a", subscription: "sub_a" }, outcome: "rejected", reason: "declined" }, "inv_a", "sub_a");
    expect([payment.kind, trial.kind, renewal.kind]).toEqual(["payment", "trial", "renewal"]);
    expect(renewal).toMatchObject({ collection: "failed" });
    expect(failedRenewal({ ...evidence, provider: "paystack", ids: { invoice: "inv_a", subscription: "sub_a" }, outcome: "rejected", reason: "declined" }, "inv_a", "sub_a").kind).toBe("renewal");
  });
  it.each(["customer", "subscription", "item"] as const)("rejects contradictory trial evidence %s", role => {
    expect(() => stripeTrialFact({ ...evidence, ids: { ...evidence.ids, [role]: "other" } }, actual, intended)).toThrow();
    const ids = { ...evidence.ids };
    delete ids[role];
    expect(() => stripeTrialFact({ ...evidence, ids }, actual, intended)).toThrow();
  });
  it.each([{ customerId: "other" }, { subscriptionId: "other" }, { itemIds: ["other"] }, { planRevision: "other" }, { trialEnd: 3000 }])("rejects actual trial mismatch %j", change => {
    expect(() => stripeTrialFact(evidence, { ...actual, ...change }, intended)).toThrow();
  });
  it.each(["invoice", "subscription"] as const)("rejects contradictory or missing renewal %s", role => {
    const renewal: Observation = { ...evidence, outcome: "rejected", reason: "declined", ids: { invoice: "inv_a", subscription: "sub_a" } };
    expect(() => failedRenewal({ ...renewal, ids: { ...renewal.ids, [role]: "other" } }, "inv_a", "sub_a")).toThrow();
    const ids = { ...renewal.ids };
    delete ids[role];
    expect(() => failedRenewal({ ...renewal, ids }, "inv_a", "sub_a")).toThrow();
    expect(() => failedRenewal(renewal, "inv_b", "sub_b")).toThrow();
  });
  it("rejects invalid operation or certainty instead of manufacturing a billing fact", () => {
    const unknown: Observation = { ...evidence, outcome: "unknown", nextAction: "review", reason: "unknown_status" };
    const action: Observation = { ...evidence, outcome: "action_required", nextAction: "customer_action", reason: "customer_action" };
    for (const obs of [unknown, action]) {
      expect(() => stripeTrialFact(obs, actual, intended)).toThrow();
      expect(() => failedRenewal({ ...obs, ids: { invoice: "inv_a", subscription: "sub_a" } }, "inv_a", "sub_a")).toThrow();
    }
    expect(() => stripeTrialFact({ ...evidence, source: "mutation_reply" }, actual, intended)).toThrow();
    expect(() => failedRenewal({ ...evidence, resource: "refund", outcome: "rejected", reason: "declined",
      ids: { invoice: "inv_a", subscription: "sub_a" } }, "inv_a", "sub_a")).toThrow();
    expect(() => failedRenewal({ ...evidence, provider: "flutterwave", source: "verified_webhook", webhookVersion: "snapshot", outcome: "rejected", reason: "declined",
      ids: { invoice: "inv_a", subscription: "sub_a" } }, "inv_a", "sub_a")).toThrow();
    expect(() => failedRenewal({ ...evidence, outcome: "rejected", reason: "declined", nextAction: "verify",
      ids: { invoice: "inv_a", subscription: "sub_a" } }, "inv_a", "sub_a")).toThrow();
  });
});

describe("C3 persisted Stripe keys", () => {
  const r = rail("stripe");
  const schema = z.object({ ok: z.boolean() });
  const credential = { scope: r.scope, readSecret: () => "synthetic" };
  const fetchOk = () => vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } }));
  it.each([intent, refundIntent])("derives exact authorized key for $operation, including reconstructed decision", async operation => {
    const fetch = fetchOk();
    const send = createProviderHttpClient({ fetch, now: () => 0 });
    const path = operation.operation === "createRefund" ? "/v1/refunds" : "/v1/checkout/sessions";
    const terms = { ...operation, providerRequestKey: "key_1" };
    const decision = routeProvider([r], routing, terms);
    await send({ decision, path, method: "POST", credential, schema, deadlineMs: 1000 });
    const reconstructed = routeProvider([r], routing, terms);
    await send({ decision: reconstructed, path, method: "POST", credential, schema, deadlineMs: 1000, idempotencyKey: "key_1" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(call => new Headers(call[1]?.headers).get("Idempotency-Key"))).toEqual(["key_1", "key_1"]);
  });
  it.each([intent, refundIntent])("rejects missing or mismatched authorized keys before fetch for $operation", async operation => {
    const fetch = fetchOk();
    const send = createProviderHttpClient({ fetch, now: () => 0 });
    const path = operation.operation === "createRefund" ? "/v1/refunds" : "/v1/checkout/sessions";
    const req = { path, method: "POST" as const, credential, schema, deadlineMs: 1000 };
    await expect(send({ ...req, decision: routeProvider([r], routing, operation) })).rejects.toMatchObject({ possiblyDispatched: false });
    await expect(send({ ...req, decision: routeProvider([r], routing, operation), idempotencyKey: "caller_only" })).rejects.toThrow();
    for (const key of ["different", "", " ", "key_1 "]) {
      const decision = routeProvider([r], routing, { ...operation, providerRequestKey: "key_1" });
      await expect(send({ ...req, decision, idempotencyKey: key })).rejects.toMatchObject({ possiblyDispatched: false });
    }
    for (const key of ["", " ", " key", "key\n", "x".repeat(256)]) {
      expect(() => routeProvider([r], routing, { ...operation, providerRequestKey: key })).toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it("accepts 255 characters, dispatches once after lost reply, and keeps GET key-free", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(new Error("lost"))
      .mockImplementationOnce(async () => new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } }));
    const send = createProviderHttpClient({ fetch, now: () => 0 });
    const key = "x".repeat(255);
    const decision = routeProvider([r], routing, { ...intent, providerRequestKey: key });
    const req = { decision, path: "/v1/checkout/sessions", method: "POST" as const, credential, schema, deadlineMs: 1000 };
    await expect(send(req)).rejects.toMatchObject({ possiblyDispatched: true, outcome: "unknown" });
    await expect(send(req)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Idempotency-Key")).toBe(key);
    const read = routeProvider([r], routing, { ...intent, operation: "verifyPayment", pinned: decision.request, providerRequestKey: key });
    await send({ ...req, decision: read, method: "GET", path: "/v1/payment_intents/pi_1" });
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).has("Idempotency-Key")).toBe(false);
  });
  it("does not consider replay with invalid keys", () => {
    const original = { ...r.scope, reference: paymentRef, operation: "initializeCheckout" as const,
      endpoint: "/v1/checkout/sessions", requestDigest: "a".repeat(64), providerRequestKey: " ", firstDispatchMs: 0 };
    expect(canConsiderStripeReplay(original, original, 1000, 15000, true)).toBe(false);
  });
});

describe("C4 purpose-bound reference", () => {
  it.each(["initializeCheckout", "verifyPayment", "createRefund", "getRefund", "retryRefund"] as const)("rejects wrong purpose for %s with no transport", async operation => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const r = rail("stripe");
    const isPayment = operation === "initializeCheckout" || operation === "verifyPayment";
    const terms = { ...(isPayment ? intent : refundIntent), operation, reference: isPayment ? refundRef : paymentRef };
    const dispatch = async () => {
      const decision = routeProvider([r], routing, terms);
      const endpoint = decision.endpoints[0]!;
      return createProviderHttpClient({ fetch, now: () => 0 })({ decision, path: endpoint.path.replace(":id", "id_1"),
        method: endpoint.method, credential: { scope: r.scope, readSecret: () => "synthetic" },
        schema: z.object({ ok: z.boolean() }), deadlineMs: 1000 });
    };
    await expect(dispatch()).rejects.toThrow();
    expect(() => routeProvider([r], routing, { ...terms, pinned: { ...r.scope, reference: terms.reference } })).toThrow();
    const correct = isPayment ? paymentRef : refundRef;
    expect(routeProvider([r], routing, { ...terms, reference: correct }).request.reference).toBe(correct);
    if (operation === "verifyPayment" || operation === "getRefund") {
      expect(routeProvider([r], routing, { ...terms, reference: correct, pinned: { ...r.scope, reference: correct } }).request.reference).toBe(correct);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it("does not replace persisted generated payment or refund references", () => {
    const r = rail("stripe");
    for (const [purpose, terms] of [["payment", intent], ["refund", refundIntent]] as const) {
      const reference = allocateProviderReference(purpose);
      expect(routeProvider([r], routing, { ...terms, reference }).request.reference).toBe(reference);
    }
  });
});
