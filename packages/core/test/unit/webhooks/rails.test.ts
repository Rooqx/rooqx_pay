import { createHmac } from "node:crypto";
import { expect, test, vi } from "vitest";
import { webhookHandler } from "../../../src/interfaces/http/webhooks";
import { stripe } from "../../../src/infra/providers/stripe";
import { paystack } from "../../../src/infra/providers/paystack";
import { API_VERSION } from "../../../src/infra/providers/paystack/manifest";
import { flutterwave } from "../../../src/infra/providers/flutterwave";
import type { ProviderAdapter } from "../../../src/infra/providers/contract";

const ref = "rqx-pay-" + "a".repeat(32);
const secret = "whsec_synthetic-webhook";
function endpoint(adapter: ProviderAdapter) {
  const persist = vi.fn(async () => {});
  const binding = { ...adapter.scope, projectId: "project", accountId: "account" };
  const handler = webhookHandler({ binding, adapter, admit: async () => true, persist });
  const send = (body: string, headers: HeadersInit) => handler(new Request("https://example.invalid/webhook", { method: "POST", body, headers }));
  return { send, persist };
}

test("F16 Stripe exact signature, reliable event identity, wrong nested mode", async () => {
  const scope = { provider: "stripe", merchantRef: "acct_synthetic", environment: "test", apiVersion: "2025-03-31.basil" } as const;
  const adapter = stripe({ scope, capabilities: [], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => secret, authorize: () => undefined,
    webhookExpectation: (reference, resource) => ({ ...scope, reference, resource }) });
  const { send, persist } = endpoint(adapter);
  const raw = (mode: boolean) => JSON.stringify({ id: "evt_synthetic", object: "event", created: 1700000000, livemode: false,
    api_version: scope.apiVersion, type: "checkout.session.async_payment_succeeded", data: { object: {
      id: "cs_test_synthetic", object: "checkout.session", created: 1700000000, livemode: mode, mode: "payment", currency: "usd",
      amount_total: 500, client_reference_id: ref, metadata: { reference: ref, operation_id: "op_payment" },
      status: "complete", payment_status: "paid", payment_intent: null, subscription: null, invoice: null, customer: null,
      url: "https://checkout.stripe.com/c/pay/synthetic" } } });
  const sign = (body: string) => {
    const t = Math.floor(Date.now() / 1000);
    return { "Stripe-Signature": `t=${t},v1=${createHmac("sha256", secret).update(t + ".").update(body).digest("hex")}` };
  };
  expect((await send(raw(false), sign(raw(false)))).status).toBe(200);
  expect(persist).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^[a-f0-9]{64}$/), expect.objectContaining({ eventId: "evt_synthetic" }));
  expect(JSON.stringify(persist.mock.calls)).not.toContain("checkout.stripe.com");
  expect((await send(raw(false) + " ", sign(raw(false)))).status).toBe(401);
  expect((await send(raw(true), sign(raw(true)))).status).toBe(400);
  expect(persist).toHaveBeenCalledTimes(1);
});

test("F16 Paystack authenticates exact bytes, preserves large refund IDs and refuses wrong domain", async () => {
  const scope = { provider: "paystack", merchantRef: "merchant-1", environment: "test", apiVersion: API_VERSION } as const;
  const adapter = paystack({ scope, capabilities: [], resolveAccount: () => { throw new Error("offline"); },
    operationContext: () => { throw new Error("offline"); }, consumeDispatch: async () => ({ decision: "denied" }),
    resolveSigning: () => ({ scope, integrationId: "42", policy: { mode: "current" },
      keys: [{ id: "whk_synthetic", secret, enabled: true }] }) });
  const { send, persist } = endpoint(adapter);
  const sign = (body: string) => {
    const t = Math.floor(Date.now() / 1000);
    return { "Paystack-Signature": `t=${t},v1=whk_synthetic:${createHmac("sha512", secret).update(t + ".").update(body).digest("hex")}` };
  };
  const raw = (domain: string) => `{"event":"refund.processed","data":{"domain":"${domain}","id":9007199254740993,"reference":"${ref}","transaction":9007199254740992,"email":"synthetic@example.invalid"}}`;
  expect((await send(raw("test"), sign(raw("test")))).status).toBe(200);
  expect(persist).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
    eventId: null, hints: [expect.objectContaining({ ids: { refund: "9007199254740993", charge: "9007199254740992" } })] }));
  expect(JSON.stringify(persist.mock.calls)).not.toContain("synthetic@example.invalid");
  expect((await send(raw("live"), sign(raw("live")))).status).toBe(400);
  const orphan = JSON.stringify({ event: "charge.success", data: { domain: "test", integration: 42, id: 123, reference: ref } });
  expect((await send(orphan, sign(orphan))).status).toBe(200);
  expect(persist).toHaveBeenLastCalledWith(expect.anything(), expect.anything(),
    expect.objectContaining({ review: false, hints: [expect.objectContaining({ reference: ref, ids: { transaction: "123" } })] }));
  const unsupported = JSON.stringify({ event: "transfer.success", data: { domain: "test", integration: 42, id: 123 } });
  expect((await send(unsupported, sign(unsupported))).status).toBe(200);
  expect(persist).toHaveBeenLastCalledWith(expect.anything(), expect.anything(),
    expect.objectContaining({ review: true, classification: "unsupported", hints: [] }));
  const malformed = JSON.stringify({ event: "charge.success", data: { domain: "test", integration: 42 } });
  expect((await send(malformed, sign(malformed))).status).toBe(400);
  expect(persist).toHaveBeenCalledTimes(3);
});

test("F16 Flutterwave static signature is only a lookup trigger and foreign account is rejected", async () => {
  const scope = { provider: "flutterwave", merchantRef: "merchant_1", environment: "test", apiVersion: "v3" } as const;
  const request = { ...scope, operation: "verifyPayment", region: "NG", method: "card", reference: ref,
    amount: { kind: "canonical_money", currency: "NGN", amountMinor: 10000n } } as const;
  const fetch = vi.fn();
  const adapter = flutterwave({ credential: { scope, readSecret: () => "FLWSECK_TEST-synthetic" }, accountId: "123",
    capabilities: [], startsEnabled: false, bindings: [{ request, customerEmail: "buyer@example.invalid" }],
    webhook: { version: "v3", readSecret: () => secret }, deadlineMs: () => Date.now() + 10000, testFetch: fetch });
  const { send, persist } = endpoint(adapter);
  const raw = (account: number) => JSON.stringify({ event: "charge.completed", data: { id: 1234, account_id: account, tx_ref: ref, status: "successful" } });
  expect((await send(raw(123), { "verif-hash": secret })).status).toBe(200);
  expect(persist).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ eventId: null,
    hints: [expect.objectContaining({ resource: "payment", ids: expect.objectContaining({ payment: "1234" }) })] }));
  expect(JSON.stringify(persist.mock.calls)).not.toContain("successful");
  expect((await send(raw(124), { "verif-hash": secret })).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  expect(persist).toHaveBeenCalledTimes(1);
});
test("Independent signed Stripe before local binding", async () => {
  const scope = { provider: "stripe", merchantRef: "acct_synthetic", environment: "test", apiVersion: "2025-03-31.basil" } as const;
  const adapter = stripe({ scope, capabilities: [], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => secret, authorize: () => undefined,
    webhookExpectation: () => undefined });
  const { send, persist } = endpoint(adapter);
  const raw = (mode: boolean) => JSON.stringify({ id: "evt_synthetic", object: "event", created: 1700000000, livemode: false,
    api_version: scope.apiVersion, type: "checkout.session.async_payment_succeeded", data: { object: {
      id: "cs_test_synthetic", object: "checkout.session", created: 1700000000, livemode: mode, mode: "payment", currency: "usd",
      amount_total: 500, client_reference_id: ref, metadata: { reference: ref, operation_id: "op_payment" },
      status: "complete", payment_status: "paid", payment_intent: null, subscription: null, invoice: null, customer: null,
      url: "https://checkout.stripe.com/c/pay/synthetic" } } });
  const sign = (body: string) => {
    const t = Math.floor(Date.now() / 1000);
    return { "Stripe-Signature": `t=${t},v1=${createHmac("sha256", secret).update(t + ".").update(body).digest("hex")}` };
  };
  expect((await send(raw(false), sign(raw(false)))).status).toBe(200);
  expect(persist).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^[a-f0-9]{64}$/), expect.objectContaining({
    eventId: "evt_synthetic", review: false, hints: [expect.objectContaining({ reference: ref, ids: { event: "evt_synthetic", session: "cs_test_synthetic" } })] }));
  const nested = JSON.parse(raw(false));
  nested.data.object.payment_intent = { id: "pi_synthetic", object: "payment_intent", created: 1700000000,
    livemode: true, currency: "usd", amount: 500, amount_received: 500, status: "succeeded", metadata: {},
    latest_charge: null };
  const wrongMode = JSON.stringify(nested);
  expect((await send(wrongMode, sign(wrongMode))).status).toBe(400);
  const foreign = JSON.stringify({ ...JSON.parse(raw(false)), account: "acct_other" });
  expect((await send(foreign, sign(foreign))).status).toBe(401);
  expect((await send(raw(false) + " ", sign(raw(false)))).status).toBe(401);
  expect(persist).toHaveBeenCalledOnce();
});

test("Independent scoped unsupported Stripe event is review evidence, not an arbitrary empty review", async () => {
  const scope = { provider: "stripe", merchantRef: "acct_synthetic", environment: "test", apiVersion: "2025-03-31.basil" } as const;
  const adapter = stripe({ scope, capabilities: [], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => secret, authorize: () => undefined });
  const { send, persist } = endpoint(adapter);
  const raw = (mode: boolean) => JSON.stringify({ id: "evt_unsupported", object: "event", created: 1700000000, livemode: false,
    api_version: scope.apiVersion, type: "customer.updated", data: { object: { object: "customer", id: "cus_synthetic", livemode: mode, email: "synthetic@example.invalid" } } });
  const sign = (body: string) => {
    const t = Math.floor(Date.now() / 1000);
    return { "Stripe-Signature": `t=${t},v1=${createHmac("sha256", secret).update(t + ".").update(body).digest("hex")}` };
  };
  expect((await send(raw(false), sign(raw(false)))).status).toBe(200);
  expect(persist).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ eventId: "evt_unsupported", review: true, classification: "unsupported", hints: [] }));
  expect(JSON.stringify(persist.mock.calls)).not.toContain("synthetic@example.invalid");
  expect((await send(raw(true), sign(raw(true)))).status).toBe(400);
  expect(persist).toHaveBeenCalledOnce();
});

test("Independent Flutterwave orphan with matching account is only a lookup candidate", async () => {
  const scope = { provider: "flutterwave", merchantRef: "merchant_1", environment: "test", apiVersion: "v3" } as const;
  const fetch = vi.fn();
  const adapter = flutterwave({ credential: { scope, readSecret: () => "FLWSECK_TEST-synthetic" }, accountId: "123",
    capabilities: [], startsEnabled: false, bindings: [], webhook: { version: "v3", readSecret: () => secret },
    deadlineMs: () => Date.now() + 10000, testFetch: fetch });
  const { send, persist } = endpoint(adapter);
  const raw = (data: object) => JSON.stringify({ event: "charge.completed", data: { id: 1234, tx_ref: ref, status: "failed", ...data } });
  expect((await send(raw({ account_id: 123, mode: "test" }), { "verif-hash": secret })).status).toBe(200);
  expect(persist).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ review: false, hints: [
    expect.objectContaining({ reference: ref, ids: { payment: "1234", transaction: "1234", charge: "1234" } }) ] }));
  expect((await send(raw({ account_id: 123, mode: "live" }), { "verif-hash": secret })).status).toBe(400);
  expect((await send(raw({ account_id: 124 }), { "verif-hash": secret })).status).toBe(400);
  expect((await send(raw({}), { "verif-hash": secret })).status).toBe(400);
  expect(persist).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

test("Independent Stripe subscription and invoice expanded resources must match delivery mode", async () => {
  const scope = { provider: "stripe", merchantRef: "acct_synthetic", environment: "test", apiVersion: "2025-03-31.basil" } as const;
  const adapter = stripe({ scope, capabilities: [], credential: { scope, readSecret: () => "sk_test_synthetic" },
    webhookVersion: scope.apiVersion, readWebhookSecret: () => secret, authorize: () => undefined });
  const { send, persist } = endpoint(adapter);
  const invoice = { id: "in_synthetic", object: "invoice", created: 1700000000, livemode: false, customer: "cus_synthetic",
    status: "open", currency: "usd", amount_paid: 0, amount_due: 500, billing_reason: "subscription_cycle",
    parent: { type: "subscription_details", subscription_details: { subscription: "sub_synthetic", metadata: { reference: ref } } },
    payments: { has_more: false, data: [{ object: "invoice_payment", id: "inpay_synthetic", status: "open", invoice: "in_synthetic",
      livemode: false, currency: "usd", amount_requested: 500, amount_paid: null, status_transitions: { paid_at: null }, payment: { type: "payment_intent" } }] },
    lines: { has_more: false, data: [{ amount: 500, currency: "usd", livemode: false, parent: { type: "subscription_item_details", subscription_item_details: { subscription_item: "si_synthetic", proration: false } }, period: { start: 1700000000, end: 1700000100 } }] } };
  const price = { object: "price", id: "price_synthetic", livemode: false, metadata: {}, currency: "usd", unit_amount: 500,
    recurring: { interval: "month", interval_count: 1 }, product: "prod_synthetic", active: true };
  const subscription = { id: "sub_synthetic", object: "subscription", created: 1700000000, livemode: false, metadata: { reference: ref },
    status: "active", customer: "cus_synthetic", trial_end: null, cancel_at_period_end: false, latest_invoice: invoice,
    items: { has_more: false, data: [{ object: "subscription_item", id: "si_synthetic", subscription: "sub_synthetic",
      current_period_start: 1700000000, current_period_end: 1700000100, quantity: 1, price }] } };
  const deliver = (type: string, object: object) => {
    const body = JSON.stringify({ id: "evt_subscription", object: "event", created: 1700000000, livemode: false,
      api_version: scope.apiVersion, type, data: { object } });
    const t = Math.floor(Date.now() / 1000);
    return send(body, { "Stripe-Signature": `t=${t},v1=${createHmac("sha256", secret).update(t + ".").update(body).digest("hex")}` });
  };
  expect((await deliver("customer.subscription.updated", subscription)).status).toBe(200);
  expect((await deliver("invoice.updated", invoice)).status).toBe(200);
  expect((await deliver("customer.subscription.updated", { ...subscription, latest_invoice: { ...invoice, livemode: true } })).status).toBe(400);
  price.livemode = true;
  expect((await deliver("customer.subscription.updated", subscription)).status).toBe(400);
  price.livemode = false;
  invoice.payments.data[0]!.livemode = true;
  expect((await deliver("invoice.updated", invoice)).status).toBe(400);
  invoice.payments.data[0]!.livemode = false;
  invoice.lines.data[0]!.livemode = true;
  expect((await deliver("customer.subscription.updated", subscription)).status).toBe(400);
  expect(persist).toHaveBeenCalledTimes(2);
});
