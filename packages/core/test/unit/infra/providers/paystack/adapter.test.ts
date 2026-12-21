import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCanonicalMoney } from "../../../../../src/foundation/money";
import type { Capability, ProviderOperation, ProviderRequest, RequestFor } from "../../../../../src/infra/providers/contract";
import { paystack, paystackRequestDigest } from "../../../../../src/infra/providers/paystack";
import type { PaystackOperationContext, PaystackOptions } from "../../../../../src/infra/providers/paystack";
import { API_VERSION, endpoints } from "../../../../../src/infra/providers/paystack/manifest";

const scope = { provider: "paystack", merchantRef: "merchant-1", environment: "test", apiVersion: API_VERSION } as const;
const paymentRef = "rqx-pay-" + "a".repeat(32);
const refundRef = "rqx-ref-" + "b".repeat(32);
const ID = "9007199254740993";
const refundId = "9007199254740995";
const amount = createCanonicalMoney(5000n, "NGN");
const partial = createCanonicalMoney(2345n, "NGN");
const operations = Object.keys(endpoints) as ProviderOperation[];
const caps = (region = "NG", currency: Capability["currency"] = "NGN"): Capability[] => operations.map(operation => ({
  operation, region, currency, method: "card", apiVersion: API_VERSION, minMinor: operation === "initializeCheckout" || operation === "syncPlan" ? (currency === "XOF" ? 1n : 5000n) : 1n,
  maxMinor: 100000n, endpoints: [endpoints[operation]!]
}));
const req = <T extends ProviderOperation>(operation: T, overrides: Partial<Omit<ProviderRequest, "operation">> = {}): RequestFor<T> => ({
  ...scope, reference: ["createRefund", "getRefund", "retryRefund"].includes(operation) ? refundRef : paymentRef,
  region: "NG", method: "card", amount, operationId: "intent-1", ...overrides, operation
});
const sensitiveDigestKey = Buffer.alloc(32, 7);
const context = (): PaystackOperationContext => ({ deadlineMs: Date.now() + 30_000, email: "buyer@example.invalid",
  sensitiveDigestKey, planName: "Synthetic plan", interval: "monthly", planCode: "PLN_synthetic", customerCode: "CUS_synthetic" });
const secret = "whsec_synthetic_webhook";
/** Synthetic durable decision model; sharing the closure models a restarted adapter.
 * The real coordinator must perform this transition atomically in PostgreSQL.
 */
function dispatchStore(): PaystackOptions["consumeDispatch"] {
  const records = new Map<string, { digest: string; integrationId: string }>();
  return async (request, budget) => {
    const key = JSON.stringify([request.provider, request.merchantRef, request.environment, request.operation,
      ["createRefund", "initializeCheckout"].includes(request.operation) ? request.reference.toLowerCase() : request.operationId]);
    const digest = request.requestDigest;
    if (!digest) return { decision: "denied" };
    const previous = records.get(key);
    if (previous !== undefined) return previous.digest === digest && previous.integrationId === budget.integrationId ? { decision: "recover", requestDigest: digest } : { decision: "denied" };
    records.set(key, { digest, integrationId: budget.integrationId });
    return { decision: "dispatch", requestDigest: digest };
  };
}
function options(overrides: Partial<PaystackOptions> = {}, ctx: Partial<PaystackOperationContext> = {}): PaystackOptions {
  const capabilities = caps();
  return { scope, capabilities, resolveAccount: () => ({
    credential: { scope, readSecret: () => "sk_test_synthetic_not_a_real_key" },
    integrationId: "42", verification: { method: "operator_attested_binding", evidenceRef: "synthetic-approval", verifiedAtMs: Date.now() - 1, credentialVersion: 1 }, capabilities, startsEnabled: true
  }), operationContext: () => ({ ...context(), ...ctx }), consumeDispatch: dispatchStore(),
    resolveSigning: () => ({ scope, integrationId: "42", policy: { mode: "current" },
      keys: [{ id: "whk_synthetic", secret, enabled: true }] }), ...overrides };
}
const approve = <T extends ProviderOperation>(r: RequestFor<T>, path: string, body: object): RequestFor<T> =>
  ({ ...r, requestDigest: paystackRequestDigest(r, "POST", path, JSON.stringify(body), sensitiveDigestKey) });
const mock = () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
const reply = (data: unknown) => new Response(JSON.stringify({ status: true, data }), { headers: { "content-type": "application/json" } });
const rawReply = (raw: string) => new Response(raw, { headers: { "content-type": "application/json" } });
const payment = (overrides: Record<string, unknown> = {}) => ({
  id: ID, reference: paymentRef, domain: "test", integration: "42", status: "success", currency: "NGN",
  amount: 5000, channel: "card", paid_at: "2026-12-19T00:00:00.000Z", ...overrides
});
const refund = (overrides: Record<string, unknown> = {}) => ({
  id: refundId, transaction: ID, reference: refundRef, integration: "42", domain: "test",
  currency: "NGN", amount: 2345, status: "processed", ...overrides
});
const refundRequest = <T extends "createRefund" | "getRefund" | "retryRefund">(operation: T) => req(operation, { originalChargeId: ID, amount: partial });
const refundBody = { transaction: ID, amount: 2345, currency: "NGN", reference: refundRef };
const list = (data: unknown[], total = data.length) => rawReply(JSON.stringify({ status: true, data, meta: { total, pageCount: 1, page: 1 } }));
const initializeBody = { email: "buyer@example.invalid", amount: "5000", currency: "NGN", reference: paymentRef, channels: ["card"] };
const init = () => approve(req("initializeCheckout"), "/transaction/initialize", initializeBody);
const subscription = (status = "active", overrides: Record<string, unknown> = {}) => ({
  subscription_code: "SUB_synthetic", integration: "42", domain: "test", status, amount: 5000,
  plan: { plan_code: "PLN_synthetic", domain: "test", currency: "NGN", amount: 5000, interval: "monthly" },
  customer: { customer_code: "CUS_synthetic", domain: "test", integration: "42" }, email_token: "synthetic-cancel-token", ...overrides
});
const sign = (event: string, data: unknown) => {
  const body = Buffer.from(JSON.stringify({ event, data }));
  const t = String(Math.floor(Date.now() / 1000));
  const mac = createHmac("sha512", secret).update(t + ".").update(body).digest("hex");
  return { body, headers: new Headers({ "Paystack-Signature": `t=${t},v1=whk_synthetic:${mac}` }) };
};
afterEach(() => vi.unstubAllGlobals());

describe("F15 Paystack scoped checkout and exact verification", () => {
  it("initializes NGN 5000 minor units, never treats link as capture", async () => {
    const fetch = mock().mockResolvedValueOnce(reply({ reference: paymentRef, access_code: "synthetic", authorization_url: "https://checkout.paystack.com/synthetic" }));
    const adapter = paystack(options());
    expect(await adapter.verifyCredentials()).toEqual(scope);
    const result = await adapter.initializeCheckout(init());
    expect(result.hostedUrl).toBe("https://checkout.paystack.com/synthetic");
    expect(result.observations[0]?.outcome).toBe("pending");
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://api.paystack.co/transaction/initialize");
    expect(fetch.mock.calls[0]?.[1]?.body).toBe(JSON.stringify(initializeBody));
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe("error");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("round trips whole XOF five as 500, rejects fractional inverse and preserves adjacent numeric IDs", async () => {
    const capabilities = caps("CI", "XOF");
    const base = options();
    const adapter = paystack(options({ capabilities, resolveAccount: () => ({ ...base.resolveAccount(), capabilities }) }));
    const r = req("initializeCheckout", { region: "CI", amount: createCanonicalMoney(5n, "XOF") });
    const fetch = mock().mockResolvedValueOnce(reply({ reference: paymentRef, access_code: "synthetic", authorization_url: "https://checkout.paystack.com/synthetic" }))
      .mockResolvedValueOnce(rawReply(`{"status":true,"data":{"id":9007199254740993,"domain":"test","reference":"${paymentRef}","currency":"XOF","amount":500,"status":"success","channel":"card","paid_at":"2026-12-19T00:00:00Z"}}`))
      .mockResolvedValueOnce(reply(payment({ currency: "XOF", amount: 501 })));
    const body = { ...initializeBody, amount: "500", currency: "XOF" };
    await adapter.initializeCheckout(approve(r, "/transaction/initialize", body));
    expect(fetch.mock.calls[0]?.[1]?.body).toBe(JSON.stringify(body));
    const read = req("verifyPayment", { region: "CI", amount: r.amount, resourceId: ID });
    expect((await adapter.verifyPayment(read)).observations[0]).toMatchObject({ outcome: "verified_success", ids: { transaction: ID }, amount: r.amount });
    expect((await adapter.verifyPayment(read)).observations[0]?.outcome).toBe("mismatch");
  });
  it.each([
    { amount: createCanonicalMoney(4999n, "NGN") }, { amount: createCanonicalMoney(5000n, "USD") },
    { region: "GH" }, { method: "mobile_money" as const }, { environment: "live" as const },
    { merchantRef: "different" }, { apiVersion: "wrong" }, { nativeTrial: true },
    { plan: { revision: "rev", amount: createCanonicalMoney(4999n, "NGN") } },
    { plan: { revision: "rev", amount } }, { requestDigest: "0".repeat(64) }
  ])("blocks unapproved terms before I/O: %o", async overrides => {
    const fetch = mock();
    await expect(paystack(options()).initializeCheckout({ ...init(), ...overrides })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("does not accept a stale account or credential prefix, or unverified discovery", async () => {
    const fetch = mock();
    const base = options();
    const wrong = paystack(options({ resolveAccount: () => ({ ...base.resolveAccount(), credential: { scope: { ...scope, merchantRef: "other" }, readSecret: () => "sk_test_synthetic" } }) }));
    await expect(wrong.verifyCredentials()).rejects.toThrow();
    await expect(wrong.initializeCheckout(init())).rejects.toThrow();
    const revoked = paystack(options({ resolveAccount: () => { throw Error("secret canary"); } }));
    await expect(revoked.verifyCredentials()).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    const wrongMode = paystack(options({ resolveAccount: () => ({ ...base.resolveAccount(), credential: { scope, readSecret: () => "sk_live_synthetic" } }) }));
    await expect(wrongMode.verifyCredentials()).rejects.toThrow();
    await expect(wrongMode.initializeCheckout(init())).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects redirected checkout URLs and handles lost reply without retry", async () => {
    const fetch = mock().mockResolvedValueOnce(reply({ reference: paymentRef, access_code: "synthetic", authorization_url: "https://evil.example.invalid/synthetic" }))
      .mockRejectedValueOnce(new Error("synthetic raw secret"));
    const a = paystack(options());
    expect((await a.initializeCheckout(init())).observations[0]?.outcome).toBe("mismatch");
    const second = req("initializeCheckout", { reference: "rqx-pay-" + "c".repeat(32), operationId: "intent-2" });
    expect((await a.initializeCheckout(approve(second, "/transaction/initialize", { ...initializeBody, reference: second.reference }))).observations[0]?.outcome).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([
    [{}, "verified_success"], [{ status: "pending" }, "pending"], [{ status: "failed" }, "rejected"],
    [{ status: "reversed" }, "unknown"], [{ status: "undocumented" }, "unknown"],
    [{ amount: 4999 }, "mismatch"], [{ currency: "USD" }, "mismatch"], [{ domain: "live" }, "mismatch"],
    [{ integration: "43" }, "mismatch"], [{ reference: "other" }, "mismatch"], [{ id: "9007199254740992" }, "mismatch"],
    [{ paid_at: null }, "unknown"], [{ channel: "mobile_money" }, "mismatch"]
  ] as const)("verifies inner status and correlation: %o => %s", async (overrides, outcome) => {
    mock().mockResolvedValueOnce(reply(payment(overrides)));
    const result = await paystack(options()).verifyPayment(req("verifyPayment", { resourceId: ID }));
    expect(result.observations[0]?.outcome).toBe(outcome);
    if (overrides && "status" in overrides && overrides.status === "reversed") expect(result.lifecycle).toEqual({ kind: "payment_reversal", transactionId: ID });
  });
  it("quarantines false envelope, missing amount, invalid JSON and cancelled reads", async () => {
    const fetch = mock().mockResolvedValueOnce(rawReply('{"status":false,"data":{}}'))
      .mockResolvedValueOnce(reply({ id: ID })).mockResolvedValueOnce(rawReply('{"status":true,"status":false}'));
    const a = paystack(options());
    for (let i = 0; i < 3; i++) expect((await a.verifyPayment(req("verifyPayment"))).observations[0]?.outcome).toBe("unknown");
    const controller = new AbortController(); controller.abort();
    const cancelled = paystack(options({}, { signal: controller.signal }));
    expect((await cancelled.verifyPayment(req("verifyPayment"))).observations[0]?.outcome).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("T12/F02 Paystack individual refund recovery", () => {
  it("sends exact partial amount and stable reference, reads terminal success separately", async () => {
    const fetch = mock().mockResolvedValueOnce(reply(refund())).mockResolvedValueOnce(list([refund()]));
    const a = paystack(options());
    expect((await a.createRefund(approve(refundRequest("createRefund"), "/refund", refundBody))).observations[0]?.outcome).toBe("pending");
    expect(fetch.mock.calls[0]?.[1]?.body).toBe(JSON.stringify(refundBody));
    expect((await a.getRefund(refundRequest("getRefund"))).observations[0]).toMatchObject({ outcome: "verified_success", ids: { refund: refundId, charge: ID }, amount: partial });
  });
  it.each([409, 500])("recovers HTTP %s via the same reference, no second POST", async status => {
    const fetch = mock().mockResolvedValueOnce(new Response("synthetic provider failure", { status }))
      .mockResolvedValueOnce(list([refund()]));
    const a = paystack(options());
    const result = await a.createRefund(approve(refundRequest("createRefund"), "/refund", refundBody));
    expect(result.observations[0]?.outcome).toBe("verified_success");
    expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ["https://api.paystack.co/refund", "POST"], ["https://api.paystack.co/refund?reference=" + refundRef, "GET"]
    ]);
  });
  it.each([[refund(), refund({ id: "44" })], [], [refund({ reference: "different" })], [refund({ transaction: "42" })],
    [refund({ amount: 2346 })], [refund({ integration: "43" })], [refund({ domain: "live" })], [refund({ currency: "USD" })]])("holds ambiguous or mismatched reservations: %o", async (...rows) => {
    const fetch = mock().mockRejectedValueOnce(new Error("lost response")).mockResolvedValueOnce(list(rows));
    const response = await paystack(options()).createRefund(approve(refundRequest("createRefund"), "/refund", refundBody));
    expect(response.reviewRequired).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("recovery after process restart uses the original read even when the first response was lost", async () => {
    const fetch = mock().mockRejectedValueOnce(new Error("lost send"))
      .mockResolvedValueOnce(list([])).mockResolvedValueOnce(list([refund()]));
    const consumeDispatch = dispatchStore();
    const r = approve(refundRequest("createRefund"), "/refund", refundBody);
    const initial = await paystack(options({ consumeDispatch })).createRefund(r);
    expect(initial.reviewRequired).toBe(true);
    const recovered = await paystack(options({ consumeDispatch })).createRefund(r);
    expect(recovered.observations[0]?.outcome).toBe("verified_success");
    expect(fetch.mock.calls.map(call => call[1]?.method)).toEqual(["POST", "GET", "GET"]);
  });
  it("does not accept another refund with the same amount, or incomplete pagination", async () => {
    mock().mockResolvedValueOnce(list([refund()], 2)).mockResolvedValueOnce(list([refund({ id: "1" })]));
    const a = paystack(options());
    expect((await a.getRefund(refundRequest("getRefund"))).reviewRequired).toBe(true);
    expect((await a.getRefund({ ...refundRequest("getRefund"), resourceId: refundId })).observations[0]?.outcome).toBe("mismatch");
  });
  it.each([["needs-attention", "action_required"], ["failed", "rejected"], ["processing", "pending"], ["new_status", "unknown"]])("maps authoritative refund %s", async (status, outcome) => {
    mock().mockResolvedValueOnce(list([refund({ status })]));
    expect((await paystack(options()).getRefund(refundRequest("getRefund"))).observations[0]?.outcome).toBe(outcome);
  });
  it("retries only identified needs-attention refund with authorized transient bank data; recovers lost reply", async () => {
    const fetch = mock().mockResolvedValueOnce(list([refund({ status: "needs-attention" })]))
      .mockRejectedValueOnce(new Error("lost retry")).mockResolvedValueOnce(list([refund({ status: "processing" })]));
    const bank = { accountNumber: "0000000000", bankId: "9", currency: "NGN" };
    const a = paystack(options({}, { bank, refundNeedsAttention: true }));
    const r = { ...refundRequest("retryRefund"), resourceId: refundId };
    const path = "/refund/retry_with_customer_details/" + refundId;
    const body = { refund_account_details: { currency: "NGN", account_number: bank.accountNumber, bank_id: bank.bankId } };
    const result = await a.retryRefund!(approve(r, path, body));
    expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ["https://api.paystack.co/refund?reference=" + refundRef, "GET"], ["https://api.paystack.co" + path, "POST"],
      ["https://api.paystack.co/refund?reference=" + refundRef, "GET"]
    ]);
    expect(fetch.mock.calls[1]?.[1]?.body).toBe(JSON.stringify(body));
    expect(result.observations[0]?.outcome).toBe("pending");
    expect(JSON.stringify(result.observations, (_, value: unknown) => typeof value === "bigint" ? String(value) : value)).not.toContain(bank.accountNumber.slice(0, 10) + '"');
  });
  it("rejects missing webhook authorization, wrong bank currency and stale status without POST", async () => {
    const fetch = mock().mockResolvedValueOnce(list([refund({ status: "processed" })]));
    const r = { ...refundRequest("retryRefund"), resourceId: refundId };
    const bank = { accountNumber: "0000000000", bankId: "9", currency: "NGN" };
    await expect(paystack(options({}, { bank })).retryRefund!(r)).rejects.toThrow();
    await expect(paystack(options({}, { refundNeedsAttention: true, bank: { ...bank, currency: "USD" } })).retryRefund!(r)).rejects.toThrow();
    await paystack(options({}, { bank, refundNeedsAttention: true })).retryRefund!(approve(r, "/refund/retry_with_customer_details/" + refundId, { refund_account_details: { currency: "NGN", account_number: bank.accountNumber, bank_id: bank.bankId } }));
    expect(fetch.mock.calls.map(call => call[1]?.method)).toEqual(["GET"]);
  });
});

describe("F13 subscription and verified notification evidence", () => {
  it("creates exact immutable plan and rejects changed price or interval", async () => {
    const fetch = mock().mockResolvedValueOnce(reply({ ...subscription().plan, name: "Synthetic plan", integration: "42" }))
      .mockResolvedValueOnce(reply({ ...subscription().plan, amount: 6000, name: "Synthetic plan", integration: "42" }));
    const r = approve(req("syncPlan", { plan: { revision: "rev-1", amount } }), "/plan",
      { name: "Synthetic plan", interval: "monthly", amount: 5000, currency: "NGN" });
    const a = paystack(options());
    expect((await a.syncPlan(r)).observations[0]?.outcome).toBe("verified_success");
    const second = approve(req("syncPlan", { operationId: "intent-2", plan: { revision: "rev-2", amount } }), "/plan",
      { name: "Synthetic plan", interval: "monthly", amount: 5000, currency: "NGN" });
    expect((await a.syncPlan(second)).observations[0]?.outcome).toBe("mismatch");
    expect(fetch.mock.calls[0]?.[1]?.body).toContain('"amount":5000');
  });
  it("distinguishes future non-renewal, final disable and deferred creation without trial or coverage", async () => {
    mock().mockResolvedValueOnce(reply(subscription("non-renewing"))).mockResolvedValueOnce(reply(subscription("cancelled")));
    const a = paystack(options());
    const r = req("getSubscription", { subscriptionId: "SUB_synthetic" });
    expect((await a.getSubscription(r)).lifecycle).toMatchObject({ state: "future_nonrenewal" });
    expect((await a.getSubscription(r)).lifecycle).toMatchObject({ state: "disabled" });
    const { body, headers } = sign("subscription.create", { domain: "test", subscription_code: "SUB_synthetic", start: 1900000000 });
    const event = await a.parseAndVerifyWebhook(body, headers);
    expect(event.lifecycle).toMatchObject({ state: "deferred_or_created" });
    expect(event.billingFacts).toBeUndefined();
  });
  it("disables only the exact subscription and keeps cancellation pending", async () => {
    const fetch = mock().mockResolvedValueOnce(reply(subscription())).mockResolvedValueOnce(rawReply('{"status":true}'));
    const r = approve(req("cancelSubscription", { subscriptionId: "SUB_synthetic" }), "/subscription/disable",
      { code: "SUB_synthetic", token: "synthetic-cancel-token" });
    const result = await paystack(options()).cancelSubscription(r);
    expect(result.lifecycle).toMatchObject({ state: "disable_requested" });
    expect(result.observations[0]?.outcome).toBe("pending");
    expect(fetch.mock.calls.map(call => String(call[0]))).toEqual(["https://api.paystack.co/subscription/SUB_synthetic", "https://api.paystack.co/subscription/disable"]);
    expect(JSON.stringify(result)).not.toContain("synthetic-cancel-token");
  });
  it("rejects a different individual subscription before mutation", async () => {
    const fetch = mock().mockResolvedValueOnce(reply(subscription("active", { subscription_code: "SUB_other" })));
    await expect(paystack(options()).cancelSubscription(approve(req("cancelSubscription", { subscriptionId: "SUB_synthetic" }), "/subscription/disable", { code: "SUB_synthetic", token: "synthetic-cancel-token" }))).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("future start is not a paid or native trial observation", async () => {
    mock().mockResolvedValueOnce(reply(subscription("active", { start: Math.floor(Date.now()/1000) + 3600 })));
    const result = await paystack(options()).getSubscription(req("getSubscription", { subscriptionId: "SUB_synthetic" }));
    expect(result.lifecycle).toMatchObject({ state: "deferred_or_created" });
    expect(result.billingFacts).toBeUndefined();
    expect(result.observations[0]?.outcome).toBe("pending");
  });
  it("a failed renewal is distinct from payment capture; out-of-order duplicate events do not grant coverage", async () => {
    const a = paystack(options());
    const failure = sign("invoice.payment_failed", { domain: "test", invoice_code: "INV_synthetic", subscription: { subscription_code: "SUB_synthetic" } });
    const success = sign("charge.success", { domain: "test", id: ID, reference: paymentRef });
    for (const event of [failure, success, failure]) {
      const result = await a.parseAndVerifyWebhook(event.body, event.headers);
      if (event === failure) expect(result.billingFacts?.[0]).toMatchObject({ kind: "renewal", collection: "failed", invoiceId: "INV_synthetic" });
      else expect(result.observations[0]?.outcome).toBe("pending");
      expect(result.observations.some(o => o.outcome === "verified_success")).toBe(false);
      expect(result.billingFacts?.some(f => f.kind === "trial")).not.toBe(true);
    }
  });
  it("webhook account/domain mismatch is quarantined, disputes distinct from refunds", async () => {
    const a = paystack(options());
    const wrong = sign("charge.success", { domain: "live", id: ID, reference: paymentRef });
    expect((await a.parseAndVerifyWebhook(wrong.body, wrong.headers)).reviewRequired).toBe(true);
    const refundEvent = sign("refund.needs-attention", { domain: "test", id: refundId, reference: refundRef, transaction: ID });
    expect((await a.parseAndVerifyWebhook(refundEvent.body, refundEvent.headers)).lifecycle).toMatchObject({ kind: "refund", state: "needs_attention" });
    const dispute = sign("charge.dispute.create", { domain: "test", id: "7", transaction: { id: ID, reference: paymentRef } });
    const result = await a.parseAndVerifyWebhook(dispute.body, dispute.headers);
    expect(result.observations[0]).toMatchObject({ resource: "adjustment", outcome: "pending" });
    expect(result.lifecycle).toMatchObject({ kind: "dispute", state: "created" });
  });
});

describe("Optional scoped reads", () => {
  it("lists active bank IDs and omits deleted banks", async () => {
    const fetch = mock().mockResolvedValueOnce(reply([
      { id: 9, name: "Synthetic bank", country: "Nigeria", currency: "NGN", active: true, is_deleted: false },
      { id: 10, name: "Retired bank", country: "Nigeria", currency: "NGN", active: false, is_deleted: true }
    ]));
    expect((await paystack(options()).listBanks(req("listBanks"))).banks).toEqual([{ id: "9", name: "Synthetic bank" }]);
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://api.paystack.co/bank?country=nigeria&currency=NGN&perPage=100&page=1");
  });
  it("reads disputes scoped to the original charge without inventing refund evidence", async () => {
    mock().mockResolvedValueOnce(list([{ id: "11", domain: "test", status: "resolved", transaction: { id: ID, domain: "test", reference: paymentRef, amount: 5000, currency: "NGN" } }]));
    const result = await paystack(options()).listAdjustments(req("listAdjustments", { originalChargeId: ID }));
    expect(result.observations[0]).toMatchObject({ resource: "adjustment", outcome: "unknown", ids: { adjustment: "11", charge: ID } });
    expect(result.reviewRequired).toBe(true);
  });
});

it("Independent lost reply then same operation again", async () => {
  const fetch = mock().mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce(list([]))
    .mockResolvedValueOnce(list([]));
  const a = paystack(options());
  const r = approve(refundRequest("createRefund"), "/refund", refundBody);
  expect((await a.createRefund(r)).reviewRequired).toBe(true);
  expect((await a.createRefund(r)).reviewRequired).toBe(true);
  expect(fetch.mock.calls.map(c => c[1]?.method).filter(m => m === "POST")).toHaveLength(1);
  expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
    ["https://api.paystack.co/refund", "POST"], ["https://api.paystack.co/refund?reference=" + refundRef, "GET"],
    ["https://api.paystack.co/refund?reference=" + refundRef, "GET"]
  ]);
});

describe("T12 single-use dispatch authorization", () => {
  const approved = () => approve(refundRequest("createRefund"), "/refund", refundBody);
  it("consumes the exact scoped authorization before the first transport call", async () => {
    const consume = vi.fn(dispatchStore());
    const fetch = mock().mockImplementationOnce(async () => {
      expect(consume).toHaveBeenCalledTimes(1);
      return reply(refund());
    }).mockResolvedValueOnce(list([refund()]));
    const request = approved();
    const a = paystack(options({ consumeDispatch: consume }));
    expect((await a.createRefund(request)).observations[0]?.outcome).toBe("pending");
    expect(consume).toHaveBeenCalledWith(request, expect.objectContaining({ integrationId: "42", credentialVersion: 1, deadlineMs: expect.any(Number) }));
    expect((await a.createRefund(request)).observations[0]?.outcome).toBe("verified_success");
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["POST", "GET"]);
    expect(consume).toHaveBeenCalledTimes(1);
  });
  it("blocks concurrent attempts while the authorization is pending and while transport awaits", async () => {
    let releaseClaim!: () => void;
    let releaseSend!: () => void;
    const claimGate = new Promise<void>(resolve => { releaseClaim = resolve; });
    const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
    const store = dispatchStore();
    const consume = vi.fn<PaystackOptions["consumeDispatch"]>(async (r, b) => {
      await claimGate;
      return store(r, b);
    });
    const fetch = mock().mockImplementationOnce(async () => { await sendGate; throw Error("lost"); })
      .mockImplementation(async () => list([]));
    const a = paystack(options({ consumeDispatch: consume }));
    const r = approved();
    const first = a.createRefund(r);
    try {
      expect((await a.createRefund(r)).reviewRequired).toBe(true);
      expect(consume).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
      releaseClaim();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      expect((await a.createRefund(r)).reviewRequired).toBe(true);
    } finally { releaseClaim(); releaseSend(); }
    expect((await first).reviewRequired).toBe(true);
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["POST", "GET", "GET"]);
  });
  it("reconciles a 409 and ambiguous/empty reads without another send across workers", async () => {
    const fetch = mock().mockResolvedValueOnce(new Response("conflict", { status: 409 }))
      .mockResolvedValueOnce(list([refund(), refund({ id: "7" })]))
      .mockResolvedValueOnce(list([])).mockResolvedValueOnce(list([refund()]));
    const consumeDispatch = dispatchStore();
    const a = paystack(options({ consumeDispatch }));
    const r = approved();
    expect((await a.createRefund(r)).reviewRequired).toBe(true);
    expect((await a.createRefund(r)).reviewRequired).toBe(true);
    expect((await paystack(options({ consumeDispatch })).createRefund(r)).observations[0]?.outcome).toBe("verified_success");
    expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ["https://api.paystack.co/refund", "POST"],
      ...Array.from({ length: 3 }, () => ["https://api.paystack.co/refund?reference=" + refundRef, "GET"])
    ]);
  });
  it("fails closed without a fresh matching decision, including a lost claim reply", async () => {
    const fetch = mock();
    const r = approved();
    const denied = paystack(options({ consumeDispatch: async () => ({ decision: "denied" }) }));
    await expect(denied.createRefund(r)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    const missing = options();
    Reflect.deleteProperty(missing, "consumeDispatch");
    await expect(paystack(missing).createRefund(r)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    const wrong = paystack(options({ consumeDispatch: async () => ({ decision: "dispatch", requestDigest: "0".repeat(64) }) }));
    expect((await wrong.createRefund(r)).reviewRequired).toBe(true);
    const stored = dispatchStore();
    const lost = paystack(options({ consumeDispatch: async (request, budget) => {
      await stored(request, budget);
      throw Error("synthetic private claim data");
    } }));
    expect((await lost.createRefund(r)).reviewRequired).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(list([]));
    expect((await paystack(options({ consumeDispatch: stored })).createRefund(r)).reviewRequired).toBe(true);
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["GET"]);
  });
  it("rejects changed intent for the same reference but permits a separately approved partial refund", async () => {
    const otherRef = "rqx-ref-" + "c".repeat(32);
    const fetch = mock().mockResolvedValueOnce(reply(refund()))
      .mockResolvedValueOnce(reply(refund({ reference: otherRef, id: "8" })));
    const a = paystack(options());
    const r = approved();
    await a.createRefund(r);
    await expect(a.createRefund(approve({ ...r, operationId: "intent-2" }, "/refund", refundBody))).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    const second = approve(req("createRefund", { reference: otherRef, operationId: "intent-2", originalChargeId: ID, amount: partial }), "/refund", { ...refundBody, reference: otherRef });
    expect((await a.createRefund(second)).observations[0]?.outcome).toBe("pending");
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["POST", "POST"]);
  });
});

it("T12 keeps consumed refund identity bound to the original integration after account changes", async () => {
  const fetch = mock().mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce(list([]));
  const stored = dispatchStore();
  const base = options({ consumeDispatch: stored });
  let integrationId = "42";
  const wiring = { ...base, resolveAccount: () => ({ ...base.resolveAccount(), integrationId }) };
  const a = paystack(wiring);
  const r = approve(refundRequest("createRefund"), "/refund", refundBody);
  expect((await a.createRefund(r)).reviewRequired).toBe(true);
  integrationId = "43";
  await expect(a.createRefund(r)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  await expect(paystack(wiring).createRefund(r)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["POST", "GET"]);
});

it("T14 bound payment customer must match current API read, not the webhook or reference alone", async () => {
  const fetch=mock().mockResolvedValueOnce(reply(payment({customer:{customer_code:"CUS_other"}})))
    .mockResolvedValueOnce(reply(payment()))
    .mockResolvedValueOnce(reply(payment({customer:{customer_code:"CUS_synthetic"}})));
  const adapter=paystack(options({}, {paymentCustomerCode:"CUS_synthetic"}));
  const request=req("verifyPayment");
  expect((await adapter.verifyPayment(request)).observations[0]?.outcome).toBe("mismatch");
  expect((await adapter.verifyPayment(request)).observations[0]?.outcome).toBe("mismatch");
  expect((await adapter.verifyPayment(request)).observations[0]).toMatchObject({outcome:"verified_success",ids:{customer:"CUS_synthetic"}});
  expect(fetch).toHaveBeenCalledTimes(3);
});
