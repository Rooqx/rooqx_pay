import { afterEach, expect, test, vi } from "vitest";
import { stripe, stripeRequestDigest } from "../../../../../src/infra/providers/stripe";
import { createHash, createHmac } from "node:crypto";
import { canConsiderStripeReplay } from "../../../../../src/infra/providers/router";
import { encodeProviderAmount, decodeProviderAmount } from "../../../../../src/infra/providers/money";
import type { RequestFor, Capability } from "../../../../../src/infra/providers/contract";

const scope = { provider: "stripe", merchantRef: "acct_synthetic", environment: "test", apiVersion: "2025-03-31.basil" } as const;
const reference = "rqx-ref-" + "a".repeat(32);
const amount = { kind: "canonical_money", currency: "USD", amountMinor: 500n } as const;
const capability: Capability = { operation: "createRefund", region: "US", method: "card", currency: "USD", minMinor: 1n, maxMinor: 10000n, apiVersion: scope.apiVersion, endpoints: [{ method: "POST", path: "/v1/refunds" }] };
const body = new URLSearchParams({ charge: "ch_synthetic", amount: "500", "metadata[reference]": reference, "metadata[operation_id]": "op_synthetic" }).toString();
const key = "synthetic-key";
const digest = createHash("sha256").update(JSON.stringify([scope.provider, scope.merchantRef, scope.environment, scope.apiVersion, reference, "op_synthetic", "createRefund", "US", "card", "USD", "500", key, "POST", "/v1/refunds", body])).digest("hex");
const request: RequestFor<"createRefund"> = { ...scope, reference, amount, region: "US", method: "card", operation: "createRefund", originalChargeId: "ch_synthetic", operationId: "op_synthetic", providerRequestKey: key, requestDigest: digest };

afterEach(() => vi.unstubAllGlobals());

test("T12 lost refund reply sends the persisted key once and never automatically resubmits", async () => {
  const fetcher = vi.fn(async (_url: URL, _init: RequestInit) => { void _url; void _init; throw new Error("synthetic lost response"); });
  vi.stubGlobal("fetch", fetcher);
  const adapter = stripe({ scope, capabilities: [capability], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing", authorize: () => ({ request, deadlineMs: Date.now() + 10000, firstDispatch: true }) });
  await expect(adapter.createRefund(request)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[1].headers).toBeInstanceOf(Headers);
  expect(new Headers(fetcher.mock.calls[0]?.[1].headers).get("Idempotency-Key")).toBe(key);
  await expect(adapter.createRefund(request)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("F02 conflicts and unavailable routes make zero requests", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const adapter = stripe({ scope, capabilities: [capability], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing", authorize: r => ({ request: r, deadlineMs: Date.now() + 10000, firstDispatch: true }) });
  for (const changed of [{ ...request, requestDigest: "0".repeat(64) }, { ...request, providerRequestKey: "other" }, { ...request, originalChargeId: "ch_other" }]) {
    await expect(adapter.createRefund(changed)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  }
  for (const changed of [{ ...request, merchantRef: "acct_other" }, { ...request, environment: "live" as const }, { ...request, region: "GB" }]) {
    await expect(adapter.createRefund(changed)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  }
  expect(fetcher).not.toHaveBeenCalled();
});

const lookup: RequestFor<"getRefund"> = { ...request, operation: "getRefund", resourceId: "re_synthetic" };
const lookupCap: Capability = { ...capability, operation: "getRefund", endpoints: [{ method: "GET", path: "/v1/refunds/:id" }] };
const refundFixture = { id: "re_synthetic", object: "refund", created: 1700000000, currency: "usd", amount: 500,
  status: "succeeded", charge: "ch_synthetic", payment_intent: "pi_synthetic", metadata: { reference, operation_id: "op_synthetic" } };

test.each([["succeeded","verified_success"],["requires_action","action_required"],["canceled","rejected"],["failed","rejected"],["pending","pending"],["new_status","unknown"]])("F02 individual refund %s maps to %s", async (status, outcome) => {
  const fetcher = vi.fn(async () => Response.json({ ...refundFixture, status }));
  vi.stubGlobal("fetch", fetcher);
  const adapter = stripe({ scope, capabilities: [lookupCap], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing", authorize: r => ({ request: r, deadlineMs: Date.now() + 10000 }) });
  const result = await adapter.getRefund(lookup);
  expect(result.observations[0]).toMatchObject({ outcome, ids: { refund: "re_synthetic", charge: "ch_synthetic" }, amount });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test.each([{ amount: 501 }, { currency: "eur" }, { id: "re_other" }, { charge: "ch_other" }, { metadata: { reference: "wrong" } }, { livemode: true }])("F02 quarantines contradictory refund %j", async change => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...refundFixture, ...change })));
  const adapter = stripe({ scope, capabilities: [lookupCap], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing", authorize: r => ({ request: r, deadlineMs: Date.now() + 10000 }) });
  expect((await adapter.getRefund(lookup)).observations[0]).toMatchObject({ outcome: "mismatch", ids: {} });
});

test("T12 stored error and process restart remain uncertain; only known refund lookup resolves", async () => {
  const fetcher = vi.fn(async (_url: URL, init: RequestInit) => init.method === "POST" ? Response.json({}, { status: 500 }) : Response.json(refundFixture));
  vi.stubGlobal("fetch", fetcher);
  const options = { scope, capabilities: [capability, lookupCap], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing" };
  await expect(stripe({ ...options, authorize: r => ({ request: r, deadlineMs: Date.now() + 10000, firstDispatch: true }) }).createRefund(request)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  const restarted = stripe({ ...options, authorize: r => ({ request: r, deadlineMs: Date.now() + 10000, firstDispatch: false }) });
  await expect(restarted.createRefund(request)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect((await restarted.getRefund(lookup)).observations[0]).toMatchObject({ outcome: "verified_success" });
  expect(fetcher.mock.calls.map(c => c[1].method)).toEqual(["POST", "GET"]);
});

test("T12 reconciled replay boundary is strictly below 24h minus margin; never sends a replay", () => {
  const original = { ...request, endpoint: "/v1/refunds", firstDispatchMs: 1000, requestDigest: digest, providerRequestKey: key };
  expect(canConsiderStripeReplay(original, original, 1000 + 86400000 - 15001, 15000, true)).toBe(true);
  expect(canConsiderStripeReplay(original, original, 1000 + 86400000 - 15000, 15000, true)).toBe(false);
  expect(canConsiderStripeReplay(original, original, 1000 + 86400000, 15000, true)).toBe(false);
  expect(canConsiderStripeReplay(original, original, 61000, 15000, false)).toBe(false);
  expect(canConsiderStripeReplay(original, { ...original, providerRequestKey: "new" }, 61000, 15000, true)).toBe(false);
});
test.each(["ISK", "UGX"] as const)("T13 %s zero-decimal exact conversion, inverse and upper boundary", currency => {
  expect(encodeProviderAmount("stripe", "refund", { ...amount, currency, amountMinor: 5n })).toBe("500");
  expect(decodeProviderAmount("stripe", "refund", currency, "500").amountMinor).toBe(5n);
  expect(() => decodeProviderAmount("stripe", "refund", currency, "501")).toThrow();
  expect(encodeProviderAmount("stripe", "checkout", { ...amount, currency, amountMinor: 999999n })).toBe("99999900");
  expect(() => encodeProviderAmount("stripe", "checkout", { ...amount, currency, amountMinor: 1000000n })).toThrow();
});

const paymentRef = "rqx-pay-" + "b".repeat(32);
const checkoutBase: RequestFor<"initializeCheckout"> = { ...scope, reference: paymentRef, amount, region: "US", method: "card", operation: "initializeCheckout", operationId: "op_payment", providerRequestKey: "checkout_key" };
const checkoutTerms = { successUrl: "https://merchant.invalid/success", cancelUrl: "https://merchant.invalid/cancel", productName: "Synthetic order" };
const checkout = { ...checkoutBase, requestDigest: stripeRequestDigest(checkoutBase, checkoutTerms) };
const paymentMeta = { reference: paymentRef, operation_id: "op_payment" };
const checkoutFixture = { id: "cs_test_synthetic", object: "checkout.session", created: 1700000000, livemode: false, mode: "payment", currency: "usd", amount_total: 500,
  client_reference_id: paymentRef, metadata: paymentMeta, status: "complete", payment_status: "paid", payment_intent: null, subscription: null, invoice: null, customer: null,
  url: "https://checkout.stripe.com/c/pay/synthetic" };
const checkoutCap: Capability = { ...capability, operation: "initializeCheckout", endpoints: [{ method: "POST", path: "/v1/checkout/sessions" }] };
const payCap: Capability = { ...capability, operation: "verifyPayment", endpoints: [{ method: "GET", path: "/v1/payment_intents/:id" }, { method: "GET", path: "/v1/checkout/sessions/:id" }] };
const chargeFixture = { id: "ch_synthetic", object: "charge", created: 1700000000, livemode: false, metadata: paymentMeta, currency: "usd", amount: 500, amount_captured: 500, paid: true, captured: true,
  status: "succeeded", payment_intent: "pi_synthetic", balance_transaction: { object: "balance_transaction", id: "txn_synthetic", fee: 10, currency: "eur" } };
const intentFixture = { id: "pi_synthetic", object: "payment_intent", created: 1700000000, livemode: false, metadata: paymentMeta, currency: "usd", amount: 500,
  amount_received: 500, status: "succeeded", latest_charge: chargeFixture };

function paymentAdapter() {
  return stripe({ scope, capabilities: [checkoutCap, payCap], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing", authorize: r => ({ request: r, deadlineMs: Date.now() + 10000, firstDispatch: true, terms: checkoutTerms }),
    webhookExpectation: (reference, resource) => ({ ...scope, reference, resource, amount }) });
}

test("F14 Checkout persists Session but paid redirect alone is never collection; exact wire key/version/metadata", async () => {
  const fetcher = vi.fn(async (_url: URL, _init: RequestInit) => { void _url; void _init; return Response.json(checkoutFixture); });
  vi.stubGlobal("fetch", fetcher);
  const response = await paymentAdapter().initializeCheckout(checkout);
  expect(response.observations[0]).toMatchObject({ outcome: "pending", ids: { session: "cs_test_synthetic" } });
  expect(response.billingFacts).toBeUndefined();
  const init = fetcher.mock.calls[0]![1];
  expect(new Headers(init.headers).get("Idempotency-Key")).toBe("checkout_key");
  expect(new Headers(init.headers).get("Stripe-Version")).toBe(scope.apiVersion);
  expect(new URLSearchParams(init.body as string).get("payment_intent_data[metadata][reference]")).toBe(paymentRef);
});
test("T20 a no-payment-required Checkout Session alone proves neither trial nor collection", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({...checkoutFixture, mode: "subscription",
    payment_status: "no_payment_required", amount_total: 0})));
  const result = await paymentAdapter().verifyPayment({...checkout, operation: "verifyPayment",
    resourceId: checkoutFixture.id, plan: {revision: "rev_synthetic", amount}});
  expect(result.observations[0]).toMatchObject({outcome: "pending", ids: {session: checkoutFixture.id}});
  expect(result.billingFacts).toBeUndefined();
});

test("F14 async verification requires captured PaymentIntent and Charge; foreign-currency fee stays separate", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(intentFixture)));
  const result = await paymentAdapter().verifyPayment({ ...checkout, operation: "verifyPayment", resourceId: "pi_synthetic" });
  expect(result.observations[0]).toMatchObject({ outcome: "verified_success", amount, fee: { currency: "EUR", amountMinor: 10n }, ids: { intent: "pi_synthetic", charge: "ch_synthetic" } });
  expect(result.billingFacts?.[0]?.kind).toBe("payment");
});
test.each(["requires_action", "processing", "canceled"])("F14 PaymentIntent %s cannot prove collection", async status => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...intentFixture, status })));
  const result = await paymentAdapter().verifyPayment({ ...checkout, operation: "verifyPayment", resourceId: "pi_synthetic" });
  expect(result.observations[0]?.outcome).not.toBe("verified_success");
  expect(result.billingFacts).toBeUndefined();
});

function signed(raw: Uint8Array, seconds = Math.floor(Date.now() / 1000)) {
  return new Headers({ "Stripe-Signature": "t=" + seconds + ",v1=" + createHmac("sha256", "synthetic_signing").update(seconds + ".").update(raw).digest("hex") });
}
const rawEvent = (overrides = {}) => Buffer.from(JSON.stringify({ id: "evt_synthetic", object: "event", created: 1700000000, livemode: false,
  api_version: scope.apiVersion, type: "checkout.session.async_payment_succeeded", data: { object: checkoutFixture }, ...overrides }));
test("F14 webhook authenticates exact raw bytes; duplicate delivery preserves same event ID", async () => {
  const adapter = paymentAdapter();
  const raw = rawEvent();
  const first = await adapter.parseAndVerifyWebhook(raw, signed(raw));
  const second = await adapter.parseAndVerifyWebhook(raw, signed(raw));
  expect(first.observations[0]).toMatchObject({ source: "verified_webhook", outcome: "pending", ids: { event: "evt_synthetic", session: "cs_test_synthetic" } });
  expect(second.observations[0]?.ids).toEqual(first.observations[0]?.ids);
  await expect(adapter.parseAndVerifyWebhook(Buffer.concat([raw, Buffer.from(" ")]), signed(raw))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(adapter.parseAndVerifyWebhook(raw, signed(raw, Math.floor(Date.now() / 1000) - 301))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});
test.each([{ livemode: true }, { account: "acct_other" }, { api_version: "2024-09-30.acacia" }])("F14 signed event with wrong scope/schema %j fails", async overrides => {
  const raw = rawEvent(overrides);
  await expect(paymentAdapter().parseAndVerifyWebhook(raw, signed(raw))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

const trialEnd = Math.floor(Date.now() / 1000) + 3600;
const plan = { revision: "rev_synthetic", amount };
const subscriptionRequest: RequestFor<"getSubscription"> = { ...checkout, operation: "getSubscription", plan, subscriptionId: "sub_synthetic" };
const subTerms = { customerId: "cus_synthetic", itemId: "si_synthetic", priceId: "price_synthetic", trialEnd: trialEnd * 1000 };
const priceFixture = { id: "price_synthetic", object: "price", livemode: false, active: true, currency: "usd", unit_amount: 500, recurring: { interval: "month", interval_count: 1 }, metadata: { plan_revision: plan.revision }, product: "prod_synthetic" };
const itemFixture = { id: "si_synthetic", object: "subscription_item", subscription: "sub_synthetic", current_period_start: trialEnd - 3600,
  current_period_end: trialEnd, quantity: 1, price: priceFixture };
const invFixture = { id: "in_synthetic", object: "invoice", livemode: false, created: 1700000000, customer: "cus_synthetic", status: "paid",
  currency: "usd", amount_paid: 0, amount_due: 0, billing_reason: "subscription_create", parent: { type: "subscription_details", subscription_details: { subscription: "sub_synthetic", metadata: paymentMeta } } };
const subFixture = { id: "sub_synthetic", object: "subscription", created: 1700000000, livemode: false, metadata: paymentMeta, status: "trialing",
  customer: "cus_synthetic", trial_end: trialEnd, cancel_at_period_end: false, latest_invoice: invFixture, items: { has_more: false, data: [itemFixture] } };
const subCap: Capability = { ...capability, operation: "getSubscription", endpoints: [{ method: "GET", path: "/v1/subscriptions/:id" }, { method: "GET", path: "/v1/payment_intents/:id" }] };

function subscriptionAdapter() {
  return stripe({ scope, capabilities: [subCap], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing", authorize: r => ({ request: r, deadlineMs: Date.now() + 10000, terms: subTerms }) });
}
test("F14 zero-dollar paid invoice plus exact trial subscription yields trial only and item-level period", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(subFixture)));
  const result = await subscriptionAdapter().getSubscription(subscriptionRequest);
  expect(result.billingFacts).toHaveLength(1);
  expect(result.billingFacts?.[0]).toMatchObject({ kind: "trial", trialEnd: trialEnd * 1000, customerId: subTerms.customerId, itemId: subTerms.itemId, planRevision: plan.revision });
  expect(result.observations[0]).toMatchObject({ billingPeriod: { start: (trialEnd - 3600) * 1000, end: trialEnd * 1000 } });
});
test.each([{ latest_invoice: null }, { status: "active", trial_end: null }, { status: "paused" }, { status: "canceled" }, { customer: "cus_wrong" },
  { trial_end: trialEnd + 1 }, { items: { has_more: false, data: [itemFixture, { ...itemFixture, id: "si_other" }] } },
  { items: { has_more: false, data: [{ ...itemFixture, price: { ...priceFixture, metadata: { plan_revision: "wrong" } } }] } }])("F14 no trial without exact, current matching evidence %j", async change => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...subFixture, ...change })));
  const result = await subscriptionAdapter().getSubscription(subscriptionRequest);
  expect(result.billingFacts).toEqual([]);
});
test("F14 paid renewal requires actual captured charge and exact invoice line period", async () => {
  const invoice = { ...invFixture, billing_reason: "subscription_cycle", amount_due: 500, amount_paid: 500,
    lines: { has_more: false, data: [{ invoice: invFixture.id, livemode: false, amount: 500, currency: "usd", quantity: 1,
      pricing: { type: "price_details", price_details: { price: priceFixture.id, product: priceFixture.product } }, period: { start: itemFixture.current_period_start, end: itemFixture.current_period_end },
      parent: { type: "subscription_item_details", subscription_item_details: { subscription_item: itemFixture.id, proration: false } } }] },
    payments: { has_more: false, data: [{ object: "invoice_payment", id: "inpay_synthetic", invoice: invFixture.id, livemode: false, currency: "usd", amount_requested: 500, status_transitions: { paid_at: 1700000100 }, status: "paid", amount_paid: 500, payment: { type: "payment_intent", payment_intent: "pi_synthetic" } }] } };
  const fetcher = vi.fn(async (url: URL) => Response.json(url.pathname.includes("subscriptions") ? { ...subFixture, status: "active", trial_end: null, latest_invoice: invoice } : intentFixture));
  vi.stubGlobal("fetch", fetcher);
  const result = await subscriptionAdapter().getSubscription(subscriptionRequest);
  expect(result.billingFacts?.map(f => f.kind)).toEqual(["payment", "renewal"]);
  expect(result.billingFacts?.[1]).toMatchObject({ collection: "paid", invoiceId: "in_synthetic", evidence: { amount } });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
test("T13 adjacent numeric event IDs remain distinct through signature and lossless parsing", async () => {
  const raw = rawEvent().toString();
  const adapter = paymentAdapter();
  const ids = [];
  for (const numeric of ["9007199254740992", "9007199254740993"]) {
    const bytes = Buffer.from(raw.replace('"evt_synthetic"', numeric));
    ids.push((await adapter.parseAndVerifyWebhook(bytes, signed(bytes))).observations[0]?.ids.event);
  }
  expect(ids).toEqual(["9007199254740992", "9007199254740993"]);
});
test("PRV-12S signed dispute snapshot preserves amount, deadline and outcome without reversing funds", async () => {
  const adapter = stripe({ scope, capabilities: [], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing", authorize: () => undefined,
    adjustmentExpectation: () => ({ ...scope, reference: paymentRef, resource: "adjustment", amount, ids: { charge: "ch_synthetic" } }) });
  const raw = rawEvent({ type: "charge.dispute.closed", data: { object: { object: "dispute", id: "du_synthetic", created: 1700000000,
    livemode: false, currency: "usd", amount: 200, charge: "ch_synthetic", payment_intent: "pi_synthetic", status: "lost", evidence_details: { due_by: 1700000300 } } } });
  expect(await adapter.parseAndVerifyWebhook(raw, signed(raw))).toMatchObject({ reviewRequired: true, disputes: [{ status: "lost", dueBy: 1700000300000,
    evidence: { outcome: "pending", amount: { amountMinor: 200n, currency: "USD" } } }] });
});

test("PRV-01S credential check never discovers unsupported capabilities and verifies direct account identity", async () => {
  const check: RequestFor<"verifyCredentials"> = { ...checkout, operation: "verifyCredentials" };
  const cap: Capability = { ...capability, operation: "verifyCredentials", endpoints: [{ method: "GET", path: "/v1/account" }] };
  const fetcher = vi.fn(async () => Response.json({ object: "account", id: scope.merchantRef, country: "US", charges_enabled: true }));
  vi.stubGlobal("fetch", fetcher);
  const adapter = stripe({ scope, capabilities: [cap], credential: { scope, readSecret: () => "sk_test_synthetic" }, webhookVersion: scope.apiVersion,
    readWebhookSecret: () => "synthetic_signing", credentialCheck: check, authorize: r => ({ request: r, deadlineMs: Date.now() + 10000 }) });
  expect(await adapter.verifyCredentials()).toEqual(scope);
  expect(adapter.capabilities).toEqual([cap]);
  fetcher.mockImplementation(async () => Response.json({ object: "account", id: "acct_wrong", country: "US", charges_enabled: true }));
  await expect(adapter.verifyCredentials()).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
});
test("F14 syncPlan creates immutable Price revision with explicit currency and interval", async () => {
  const terms = { productId: "prod_synthetic", interval: "month" as const };
  const request: RequestFor<"syncPlan"> = { ...checkout, operation: "syncPlan", plan };
  const r = { ...request, requestDigest: stripeRequestDigest(request, terms) };
  const cap: Capability = { ...capability, operation: "syncPlan", endpoints: [{ method: "POST", path: "/v1/prices" }] };
  const fetcher = vi.fn(async (_url: URL, _init: RequestInit) => { void _url; void _init; return Response.json({ ...priceFixture, metadata: { ...paymentMeta, plan_revision: plan.revision } }); });
  vi.stubGlobal("fetch", fetcher);
  const adapter = stripe({ scope, capabilities: [cap], credential: { scope, readSecret: () => "sk_test_synthetic" }, webhookVersion: scope.apiVersion,
    readWebhookSecret: () => "synthetic_signing", authorize: q => ({ request: q, deadlineMs: Date.now() + 10000, firstDispatch: true, terms }) });
  expect((await adapter.syncPlan(r)).observations[0]).toMatchObject({ outcome: "verified_success", ids: { plan: "price_synthetic" } });
  expect(new URLSearchParams(fetcher.mock.calls[0]![1].body as string).get("unit_amount")).toBe("500");
});
test("F14 cancellation schedules individual stop without revoking prior period", async () => {
  const r: RequestFor<"cancelSubscription"> = { ...subscriptionRequest, operation: "cancelSubscription" };
  const request = { ...r, requestDigest: stripeRequestDigest(r, subTerms) };
  const cap: Capability = { ...subCap, operation: "cancelSubscription", endpoints: [{ method: "POST", path: "/v1/subscriptions/:id" }] };
  const fetcher = vi.fn(async (_url: URL, _init: RequestInit) => { void _url; void _init; return Response.json({ ...subFixture, cancel_at_period_end: true }); });
  vi.stubGlobal("fetch", fetcher);
  const adapter = stripe({ scope, capabilities: [cap], credential: { scope, readSecret: () => "sk_test_synthetic" }, webhookVersion: scope.apiVersion,
    readWebhookSecret: () => "synthetic_signing", authorize: q => ({ request: q, deadlineMs: Date.now() + 10000, firstDispatch: true, terms: subTerms }) });
  expect((await adapter.cancelSubscription(request)).observations[0]).toMatchObject({ outcome: "verified_success", ids: { subscription: "sub_synthetic" } });
  expect(fetcher.mock.calls[0]![0].pathname).toBe("/v1/subscriptions/sub_synthetic");
  expect(fetcher.mock.calls[0]![1].body).toBe("cancel_at_period_end=true");
});
test("PRV-12S bounded dispute list is charge-scoped and preserves cursor and deadline", async () => {
  const r: RequestFor<"listAdjustments"> = { ...checkout, operation: "listAdjustments", originalChargeId: "ch_synthetic" };
  const cap: Capability = { ...capability, operation: "listAdjustments", endpoints: [{ method: "GET", path: "/v1/disputes" }] };
  const fetcher = vi.fn(async (_url: URL) => { void _url; return Response.json({ object: "list", has_more: true, data: [{ object: "dispute", id: "du_synthetic", created: 1700000000,
    livemode: false, currency: "usd", amount: 200, charge: "ch_synthetic", payment_intent: "pi_synthetic", status: "needs_response", evidence_details: { due_by: 1700000300 } }] }); });
  vi.stubGlobal("fetch", fetcher);
  const adapter = stripe({ scope, capabilities: [cap], credential: { scope, readSecret: () => "sk_test_synthetic" }, webhookVersion: scope.apiVersion,
    readWebhookSecret: () => "synthetic_signing", authorize: q => ({ request: q, deadlineMs: Date.now() + 10000 }) });
  expect(await adapter.listAdjustments(r)).toMatchObject({ cursor: "du_synthetic", reviewRequired: true, disputes: [{ status: "needs_response", dueBy: 1700000300000 }] });
  expect(fetcher.mock.calls[0]![0].searchParams.get("charge")).toBe("ch_synthetic");
});

test("F14 rotated signing secret accepted only while eligible; uncorrelated delivery retains event identity", async () => {
  const raw = rawEvent();
  const opts = { scope, capabilities: [], credential: { scope, readSecret: () => "sk_test_synthetic" }, webhookVersion: scope.apiVersion,
    readWebhookSecret: () => "new_synthetic_signing", authorize: () => undefined };
  const previous = { readSecret: () => "synthetic_signing", validUntil: Date.now() + 10000 };
  expect(await stripe({ ...opts, previousWebhookSecret: previous }).parseAndVerifyWebhook(raw, signed(raw))).toMatchObject({
    reviewRequired: true, delivery: { eventId: "evt_synthetic", merchantRef: scope.merchantRef, environment: "test" } });
  await expect(stripe({ ...opts, previousWebhookSecret: { ...previous, validUntil: Date.now() - 1 } }).parseAndVerifyWebhook(raw, signed(raw))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});
test("F14 failed invoice is a separate failed renewal, not a capture or revocation", async () => {
  const raw = rawEvent({ type: "invoice.payment_failed", data: { object: { ...invFixture, status: "open", amount_due: 500, billing_reason: "subscription_cycle" } } });
  const adapter = stripe({ scope, capabilities: [], credential: { scope, readSecret: () => "sk_test_synthetic" }, webhookVersion: scope.apiVersion,
    readWebhookSecret: () => "synthetic_signing", authorize: () => undefined,
    webhookExpectation: (reference, resource) => ({ ...scope, reference, resource, amount, ids: { invoice: "in_synthetic", subscription: "sub_synthetic" } }) });
  expect(await adapter.parseAndVerifyWebhook(raw, signed(raw))).toMatchObject({ billingFacts: [{ kind: "renewal", collection: "failed", invoiceId: "in_synthetic" }] });
});
test("F14 extends only a qualified current trial on its individual subscription", async () => {
  const terms = { ...subTerms, priorTrialEnd: subTerms.trialEnd, trialEnd: subTerms.trialEnd + 3600000 };
  const r: RequestFor<"extendTrial"> = { ...subscriptionRequest, operation: "extendTrial" };
  const request = { ...r, requestDigest: stripeRequestDigest(r, terms) };
  const cap: Capability = { ...subCap, operation: "extendTrial", endpoints: [{ method: "POST", path: "/v1/subscriptions/:id" }] };
  const fetcher = vi.fn(async (_url: URL, _init: RequestInit) => { void _url; void _init; return Response.json({ ...subFixture, trial_end: terms.trialEnd / 1000 }); });
  vi.stubGlobal("fetch", fetcher);
  const adapter = stripe({ scope, capabilities: [cap], credential: { scope, readSecret: () => "sk_test_synthetic" }, webhookVersion: scope.apiVersion,
    readWebhookSecret: () => "synthetic_signing", authorize: q => ({ request: q, deadlineMs: Date.now() + 10000, firstDispatch: true, terms }) });
  expect((await adapter.extendTrial!(request)).observations[0]).toMatchObject({ outcome: "verified_success", ids: { subscription: "sub_synthetic" } });
  expect(new URLSearchParams(fetcher.mock.calls[0]![1].body as string).get("proration_behavior")).toBe("none");
});

test("F14 paid initial subscription invoice proves payment without manufacturing a renewal", async () => {
  const invoice = { ...invFixture, billing_reason: "subscription_create", amount_due: 500, amount_paid: 500,
    lines: { has_more: false, data: [{ invoice: invFixture.id, livemode: false, amount: 500, currency: "usd", quantity: 1,
      pricing: { type: "price_details", price_details: { price: priceFixture.id, product: priceFixture.product } }, period: { start: itemFixture.current_period_start, end: itemFixture.current_period_end },
      parent: { type: "subscription_item_details", subscription_item_details: { subscription_item: itemFixture.id, proration: false } } }] },
    payments: { has_more: false, data: [{ object: "invoice_payment", id: "inpay_first", invoice: invFixture.id, livemode: false, currency: "usd", amount_requested: 500, status_transitions: { paid_at: 1700000100 }, status: "paid", amount_paid: 500, payment: { type: "payment_intent", payment_intent: "pi_synthetic" } }] } };
  vi.stubGlobal("fetch", vi.fn(async (url: URL) => Response.json(url.pathname.includes("subscriptions") ? { ...subFixture, status: "active", trial_end: null, latest_invoice: invoice } : intentFixture)));
  const result = await subscriptionAdapter().getSubscription(subscriptionRequest);
  expect(result.billingFacts?.map(f => f.kind)).toEqual(["payment"]);
  expect(result.billingFacts?.[0]).toMatchObject({ evidence: { outcome: "verified_success", amount } });
});

test("F14 contradictory invoice-payment identity or mode cannot prove renewal", async () => {
  const invoice = { ...invFixture, billing_reason: "subscription_cycle", amount_due: 500, amount_paid: 500,
    lines: { has_more: false, data: [{ invoice: invFixture.id, livemode: false, amount: 500, currency: "usd", quantity: 1,
      pricing: { type: "price_details", price_details: { price: priceFixture.id, product: priceFixture.product } },
      period: { start: itemFixture.current_period_start, end: itemFixture.current_period_end },
      parent: { type: "subscription_item_details", subscription_item_details: { subscription_item: itemFixture.id, proration: false } } }] },
    payments: { has_more: false, data: [{ object: "invoice_payment", id: "inpay_wrong", invoice: "in_other", livemode: true, currency: "usd", status_transitions: { paid_at: 1700000100 }, status: "paid", amount_paid: 500, amount_requested: 500, payment: { type: "payment_intent", payment_intent: "pi_synthetic" } }] } };
  const fetcher = vi.fn(async (url: URL) => Response.json(url.pathname.includes("subscriptions") ? { ...subFixture, status: "active", trial_end: null, latest_invoice: invoice } : intentFixture));
  vi.stubGlobal("fetch", fetcher);
  const result = await subscriptionAdapter().getSubscription(subscriptionRequest);
  expect(result.billingFacts?.some(f => f.kind === "payment")).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("Independent checkout must reject a different customer",async()=>{
 const terms = {...checkoutTerms, customerId:"cus_expected"};
 const r = {...checkoutBase,requestDigest:stripeRequestDigest(checkoutBase,terms)};
 const a = stripe({ scope, capabilities: [checkoutCap], credential: { scope, readSecret: () => "sk_test_synthetic" },
 webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing", authorize: request => ({ request, deadlineMs: Date.now() + 10000, firstDispatch: true, terms }) });
 const fetcher=vi.fn(async (_url: URL, _init: RequestInit)=>{void _url; void _init; return Response.json({...checkoutFixture,status:"open",payment_status:"unpaid",customer:"cus_other"});});
 vi.stubGlobal("fetch",fetcher);
 const result=await a.initializeCheckout(r);
 expect(String(fetcher.mock.calls[0]![1].body)).toContain("customer=cus_expected");
 expect(result.hostedUrl).toBeUndefined();
});

function correctionAdapter(terms: Parameters<typeof stripeRequestDigest>[1]) {
  return stripe({ scope, capabilities: [checkoutCap, payCap], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => "synthetic_signing",
    authorize: request => ({ request, deadlineMs: Date.now() + 10000, firstDispatch: true, ...(terms ? { terms } : {}) }) });
}

const customerCases = [
  { label: "matching bound customer", expected: "cus_expected", returned: "cus_expected", valid: true },
  { label: "conflicting bound customer", expected: "cus_expected", returned: "cus_other", valid: false },
  { label: "missing bound customer", expected: "cus_expected", returned: null, valid: false },
  { label: "unbound guest", expected: undefined, returned: null, valid: true },
  { label: "unbound provider-created customer", expected: undefined, returned: "cus_created", valid: true }
] as const;

for (const mode of ["payment", "subscription"] as const) {
  test.each(customerCases)("F14 Correction 01 " + mode + " Session create/read: $label", async ({ expected, returned, valid }) => {
    const terms = { ...checkoutTerms, ...(expected === undefined ? {} : { customerId: expected }),
      ...(mode === "subscription" ? { priceId: priceFixture.id, priceAmount: amount, priceRevision: plan.revision } : {}) };
    const base = { ...checkoutBase, ...(mode === "subscription" ? { plan } : {}) };
    const r = { ...base, requestDigest: stripeRequestDigest(base, terms) };
    const fixture = { ...checkoutFixture, mode, customer: returned, status: "open", payment_status: "unpaid" };
    const fetcher = vi.fn(async (_url: URL, init: RequestInit) => {
      void _url;
      expect(init.method === "POST" || init.method === "GET").toBe(true);
      return Response.json(fixture);
    });
    vi.stubGlobal("fetch", fetcher);
    const adapter = correctionAdapter(terms);
    const created = await adapter.initializeCheckout(r);
    const read = await adapter.verifyPayment({ ...r, operation: "verifyPayment", resourceId: checkoutFixture.id });
    const posted = new URLSearchParams(fetcher.mock.calls[0]![1].body as string);
    expect(posted.get("customer")).toBe(expected ?? null);
    expect(fetcher.mock.calls.map(c => c[1].method)).toEqual(["POST", "GET"]);
    if (valid) {
      expect(created.hostedUrl).toBe(checkoutFixture.url);
      for (const result of [created, read]) {
        expect(result.observations[0]).toMatchObject({ outcome: "pending", ids: { session: checkoutFixture.id } });
        expect(result.billingFacts).toBeUndefined();
      }
    } else {
      for (const result of [created, read]) {
        expect(result.hostedUrl).toBeUndefined();
        expect(result.billingFacts).toBeUndefined();
        expect(result.reviewRequired).toBe(true);
        expect(result.observations[0]).toMatchObject({ outcome: "mismatch", reason: "scope_mismatch", ids: {} });
      }
    }
  });
}

test("F14 Correction 01 omitted Session customer fails closed for both POST and GET", async () => {
  const terms = { ...checkoutTerms, customerId: "cus_expected" };
  const r = { ...checkoutBase, requestDigest: stripeRequestDigest(checkoutBase, terms) };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...checkoutFixture, customer: undefined })));
  const adapter = correctionAdapter(terms);
  await expect(adapter.initializeCheckout(r)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  await expect(adapter.verifyPayment({ ...r, operation: "verifyPayment", resourceId: checkoutFixture.id })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

test.each([
  { label: "matching complete chain", session: "cus_expected", intent: "cus_expected", charge: "cus_expected", valid: true },
  { label: "wrong Session", session: "cus_other", intent: "cus_expected", charge: "cus_expected", valid: false },
  { label: "null Session", session: null, intent: "cus_expected", charge: "cus_expected", valid: false },
  { label: "wrong PaymentIntent", session: "cus_expected", intent: "cus_other", charge: "cus_expected", valid: false },
  { label: "missing PaymentIntent customer", session: "cus_expected", intent: undefined, charge: "cus_expected", valid: false },
  { label: "wrong Charge", session: "cus_expected", intent: "cus_expected", charge: "cus_other", valid: false },
  { label: "missing Charge customer", session: "cus_expected", intent: "cus_expected", charge: null, valid: false }
])("F14 Correction 01 paid Session expanded evidence: $label", async ({ session, intent, charge, valid }) => {
  const terms = { ...checkoutTerms, customerId: "cus_expected" };
  const r = { ...checkoutBase, requestDigest: stripeRequestDigest(checkoutBase, terms) };
  const expanded = { ...intentFixture, customer: intent, latest_charge: { ...chargeFixture, customer: charge } };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...checkoutFixture, customer: session, payment_intent: expanded })));
  const adapter = correctionAdapter(terms);
  const result = await adapter.verifyPayment({ ...r, operation: "verifyPayment", resourceId: checkoutFixture.id });
  if (valid) {
    expect(result.observations[0]).toMatchObject({ outcome: "verified_success", ids: { session: checkoutFixture.id, customer: "cus_expected" } });
    expect(result.billingFacts?.[0]?.kind).toBe("payment");
  } else {
    expect(result.observations[0]).toMatchObject({ outcome: "mismatch", reason: "scope_mismatch", ids: {} });
    expect(result.reviewRequired).toBe(true);
    expect(result.billingFacts).toBeUndefined();
    expect(result.hostedUrl).toBeUndefined();
  }
});

test("F14 Correction 01 paid bound Session alone still cannot prove collection", async () => {
  const terms = { ...checkoutTerms, customerId: "cus_expected" };
  const r = { ...checkoutBase, requestDigest: stripeRequestDigest(checkoutBase, terms) };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...checkoutFixture, customer: "cus_expected" })));
  const adapter = correctionAdapter(terms);
  const result = await adapter.verifyPayment({ ...r, operation: "verifyPayment", resourceId: checkoutFixture.id });
  expect(result.observations[0]).toMatchObject({ outcome: "pending", ids: { customer: "cus_expected" } });
  expect(result.billingFacts).toBeUndefined();
});

test.each(["cus_expected", "cus_other", null])("F14 Correction 01 direct intent read enforces bound customer %s", async customer => {
  const terms = { ...checkoutTerms, customerId: "cus_expected" };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...intentFixture, customer, latest_charge: { ...chargeFixture, customer: "cus_expected" } })));
  const adapter = correctionAdapter(terms);
  const result = await adapter.verifyPayment({ ...checkout, operation: "verifyPayment", resourceId: intentFixture.id });
  if (customer === terms.customerId) expect(result.billingFacts?.[0]?.kind).toBe("payment");
  else {
    expect(result.observations[0]).toMatchObject({ outcome: "mismatch", ids: {} });
    expect(result.billingFacts).toBeUndefined();
  }
});

test("F14 Correction 01 contradictory expanded customer must not release a hosted URL, even before collection", async () => {
  const terms = { ...checkoutTerms, customerId: "cus_expected" };
  const r = { ...checkoutBase, requestDigest: stripeRequestDigest(checkoutBase, terms) };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...checkoutFixture, customer: "cus_expected", status: "open", payment_status: "unpaid",
    payment_intent: { ...intentFixture, customer: "cus_other", latest_charge: null } })));
  const adapter = correctionAdapter(terms);
  const created = await adapter.initializeCheckout(r);
  const read = await adapter.verifyPayment({ ...r, operation: "verifyPayment", resourceId: checkoutFixture.id });
  for (const result of [created, read]) {
    expect(result.hostedUrl).toBeUndefined();
    expect(result.billingFacts).toBeUndefined();
    expect(result.observations[0]).toMatchObject({ outcome: "mismatch", reason: "scope_mismatch", ids: {} });
  }
});

test("F14 Correction 01 unbound paid guest can prove collection with exact linked payment evidence", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...checkoutFixture, payment_intent: {
    ...intentFixture, customer: null, latest_charge: { ...chargeFixture, customer: null }
  } })));
  const result = await correctionAdapter(checkoutTerms).verifyPayment({ ...checkout, operation: "verifyPayment", resourceId: checkoutFixture.id });
  expect(result.observations[0]).toMatchObject({ outcome: "verified_success", ids: { session: checkoutFixture.id, intent: intentFixture.id } });
  expect(result.billingFacts?.[0]?.kind).toBe("payment");
});

test("F14 Correction 01 changed or invalid authorized customer cannot dispatch", async () => {
  const boundTerms = { ...checkoutTerms, customerId: "cus_expected" };
  const r = { ...checkoutBase, requestDigest: stripeRequestDigest(checkoutBase, boundTerms) };
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  await expect(correctionAdapter({ ...boundTerms, customerId: "cus_other" }).initializeCheckout(r)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const invalidCustomer = correctionAdapter({ ...boundTerms, customerId: "" });
  await expect(invalidCustomer.initializeCheckout(r)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(invalidCustomer.verifyPayment({ ...r, operation: "verifyPayment", resourceId: checkoutFixture.id })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect(fetcher).not.toHaveBeenCalled();
});
