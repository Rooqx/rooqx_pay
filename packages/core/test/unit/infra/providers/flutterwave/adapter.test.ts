import { describe, expect, it, vi } from "vitest";
import { flutterwave } from "../../../../../src/infra/providers/flutterwave";
import type { FlutterwaveBinding, FlutterwaveOptions } from "../../../../../src/infra/providers/flutterwave";
import type { Capability, ProviderOperation, ProviderRequest, RequestFor } from "../../../../../src/infra/providers/contract";
import { createCanonicalMoney } from "../../../../../src/foundation/money";

const scope = { provider: "flutterwave", merchantRef: "merchant_1", environment: "test", apiVersion: "v3" } as const;
const paymentRef = "rqx-pay-" + "a".repeat(32);
const refundRef = "rqx-ref-" + "b".repeat(32);
const email = "buyer@example.invalid";
const amount = createCanonicalMoney(10000n, "NGN");
const caps = [
  ["initializeCheckout", "POST", "/v3/payments"],
  ["verifyPayment", "GET", "/v3/transactions/:id/verify"],
  ["verifyPayment", "GET", "/v3/transactions/verify_by_reference"],
  ["verifyPayment", "GET", "/v3/payment-plans/:id"],
  ["createRefund", "POST", "/v3/transactions/:id/refund"],
  ["getRefund", "GET", "/v3/refunds/:id"],
  ["syncPlan", "POST", "/v3/payment-plans"],
  ["getSubscription", "GET", "/v3/subscriptions"],
  ["getSubscription", "GET", "/v3/payment-plans/:id"],
  ["cancelSubscription", "PUT", "/v3/subscriptions/:id/cancel"],
] as const;
const capabilities: Capability[] = caps.map(([operation, method, path]) => ({
  operation, region: "NG", method: "card", currency: "NGN", minMinor: 1n, maxMinor: 214748364800n,
  apiVersion: "v3", endpoints: [{ method, path }],
}));
function req<T extends ProviderOperation>(operation: T, extra: Partial<Omit<ProviderRequest, "operation">> = {}): RequestFor<T> {
  return { ...scope, operation, region: "NG", method: "card", amount,
    reference: operation === "createRefund" || operation === "getRefund" ? refundRef : paymentRef, ...extra };
}
function response(data: unknown): Response {
  return new Response(JSON.stringify({ status: "success", data }), { headers: { "content-type": "application/json" } });
}
function setup(bindings: FlutterwaveBinding[], fetch = vi.fn<typeof globalThis.fetch>(), extra: Partial<FlutterwaveOptions> = {}) {
  return { fetch, adapter: flutterwave({
    credential: { scope, readSecret: () => "FLWSECK_TEST-synthetic" }, accountId: "123",
    capabilities, startsEnabled: true,
    // Synthetic coordinator grants a fresh claim unless a test supplies recovery.
    bindings: bindings.map(b => ({ dispatch: "fresh", ...b })), webhook: { version: "v3", readSecret: () => "synthetic-webhook" },
    deadlineMs: () => Date.now() + 10000, testFetch: fetch, ...extra,
  }) };
}
const transaction = { id: 44, tx_ref: paymentRef, flw_ref: "FLW-synthetic", account_id: 123,
  amount: 100, currency: "NGN", status: "successful", payment_type: "card", customer: { email, id: 7 } };
const refund = { id: 55, transaction_id: 44, flw_ref: "FLW-synthetic", account_id: 123,
  amount_refunded: 100, status: "completed", currency: "NGN" };
const refundTerms = { originalFlwRef: "FLW-synthetic", originalChargeAmount: createCanonicalMoney(50000n, "NGN") };
const checkoutTerms = { customerEmail: email, redirectUrl: "https://merchant.example.invalid/return" };

describe("F15 Standard checkout and scoped verification", () => {
  it("sends exact gross, original reference and customer, returns a pending hosted link", async () => {
    const request = req("initializeCheckout");
    const { adapter, fetch } = setup([{ request, ...checkoutTerms }]);
    fetch.mockResolvedValue(response({ link: "https://checkout.flutterwave.com/v3/hosted/pay/synthetic" }));
    const out = await adapter.initializeCheckout(request);
    expect(out).toMatchObject({ hostedUrl: "https://checkout.flutterwave.com/v3/hosted/pay/synthetic", observations: [{ outcome: "pending" }] });
    expect(String(fetch.mock.calls[0]![0])).toBe("https://api.flutterwave.com/v3/payments");
    const init = fetch.mock.calls[0]![1]!;
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ tx_ref: paymentRef, amount: 100, currency: "NGN",
      customer: { email }, redirect_url: checkoutTerms.redirectUrl, payment_options: "card" });
    expect(new Headers(init.headers).has("Idempotency-Key")).toBe(false);
  });

  it.each([10001n, 214748364800n])("rejects unproven fraction or int32 overflow %s before I/O", async value => {
    const request = req("initializeCheckout", { amount: createCanonicalMoney(value, "NGN") });
    const { adapter, fetch } = setup([{ request, ...checkoutTerms }]);
    await expect(adapter.initializeCheckout(request)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("encodes the inclusive int32 ceiling exactly", async () => {
    const request = req("initializeCheckout", { amount: createCanonicalMoney(214748364700n, "NGN") });
    const { adapter, fetch } = setup([{ request, ...checkoutTerms }]);
    fetch.mockResolvedValue(response({ link: "https://checkout.flutterwave.com/v3/hosted/pay/synthetic" }));
    await adapter.initializeCheckout(request);
    expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body)).amount).toBe(2147483647);
  });

  it("refuses a modified approved request, merchant, mode or version before I/O", async () => {
    const request = req("initializeCheckout");
    const { adapter, fetch } = setup([{ request, ...checkoutTerms }]);
    for (const changed of [{ amount: createCanonicalMoney(20000n, "NGN") }, { merchantRef: "another" },
      { environment: "live" as const }, { apiVersion: "v4" }, { region: "KE" }, { reference: refundRef }]) {
      await expect(adapter.initializeCheckout({ ...request, ...changed })).rejects.toBeDefined();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("binds ID and original reference on authenticated reads", async () => {
    const request = req("verifyPayment", { resourceId: "44" });
    const { adapter, fetch } = setup([{ request, customerEmail: email, customerId: "7" }]);
    fetch.mockResolvedValue(response(transaction));
    expect(await adapter.verifyPayment(request)).toMatchObject({ observations: [{ outcome: "verified_success", ids: { payment: "44", customer: "7" }, amount }] });
    expect(String(fetch.mock.calls[0]![0])).toBe("https://api.flutterwave.com/v3/transactions/44/verify");
  });

  it("T13 losslessly preserves adjacent numeric transaction IDs by reference", async () => {
    const request = req("verifyPayment");
    const { adapter, fetch } = setup([{ request, customerEmail: email }]);
    for (const id of ["9007199254740992", "9007199254740993"]) {
      fetch.mockResolvedValueOnce(new Response(JSON.stringify({ status: "success", data: transaction }).replace('"id":44', '"id":' + id),
        { headers: { "content-type": "application/json" } }));
      expect(await adapter.verifyPayment(request)).toMatchObject({ observations: [{ outcome: "verified_success", ids: { payment: id } }] });
    }
    expect(String(fetch.mock.calls[0]![0])).toBe("https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=" + paymentRef);
  });

  it.each([
    { account_id: 124 }, { mode: "live" }, { id: 45 }, { tx_ref: refundRef }, { currency: "KES" },
    { amount: 101 }, { amount: 99 }, { customer: { email: "other@example.invalid", id: 7 } }, { payment_type: "banktransfer" },
  ])("quarantines contradictory transaction fields %j", async changed => {
    const request = req("verifyPayment", { resourceId: "44" });
    const { adapter, fetch } = setup([{ request, customerEmail: email }]);
    fetch.mockResolvedValue(response({ ...transaction, ...changed }));
    expect(await adapter.verifyPayment(request)).toMatchObject({ reviewRequired: true, observations: [{ outcome: "mismatch", ids: {} }] });
  });

  it.each(["reversed", "successful-ish", "unknown", "failed"])("keeps unproved reference outcome %s in review", async status => {
    const request = req("verifyPayment");
    const { adapter, fetch } = setup([{ request, customerEmail: email }]);
    fetch.mockResolvedValue(response({ ...transaction, status }));
    expect(await adapter.verifyPayment(request)).toMatchObject({ reviewRequired: true, observations: [{ outcome: "unknown" }] });
  });

  it("rejects malformed and ambiguous reference replies without terminal evidence", async () => {
    const request = req("verifyPayment");
    const { adapter, fetch } = setup([{ request, customerEmail: email }]);
    for (const data of [null, [transaction, transaction], { ...transaction, customer: undefined }]) {
      fetch.mockResolvedValueOnce(response(data));
      await expect(adapter.verifyPayment(request)).rejects.toBeDefined();
    }
  });

  it("fails mode-mismatched secrets and unsupported discovery without I/O", async () => {
    const request = req("verifyPayment");
    const { adapter, fetch } = setup([{ request, customerEmail: email }], undefined,
      { credential: { scope, readSecret: () => "FLWSECK-synthetic" } });
    await expect(adapter.verifyCredentials()).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    await expect(adapter.verifyPayment(request)).rejects.toBeDefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("F02 T12 individual v3 refunds", () => {
  it("never settles on mutation reply, does not replay a lost response, and recovers by exact ID", async () => {
    const create = req("createRefund", { originalChargeId: "44" });
    const get = req("getRefund", { originalChargeId: "44", resourceId: "55" });
    const { adapter, fetch } = setup([{ request: create, ...refundTerms }, { request: get, ...refundTerms }]);
    fetch.mockRejectedValueOnce(new Error("synthetic lost reply"));
    await expect(adapter.createRefund(create)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    await expect(adapter.createRefund(create)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(response({ ...refund, status: "completed-mpgs" }));
    expect(await adapter.getRefund(get)).toMatchObject({ observations: [{ outcome: "verified_success", ids: { refund: "55", charge: "44" } }] });
    expect(String(fetch.mock.calls[1]![0])).toBe("https://api.flutterwave.com/v3/refunds/55");
  });

  it("creation reply tx_id is not the charge and terminal-looking creation is only pending", async () => {
    const request = req("createRefund", { originalChargeId: "44" });
    const { adapter, fetch } = setup([{ request, ...refundTerms }]);
    fetch.mockResolvedValue(response({ ...refund, transaction_id: undefined, tx_id: 999, flw_ref: "URF-synthetic", status: "completed-mpgs" }));
    expect(await adapter.createRefund(request)).toMatchObject({ observations: [{ outcome: "pending", ids: { refund: "55", charge: "44" } }] });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body))).toEqual({ amount: 100, comments: refundRef });
  });

  it.each(["completed-bank-transfer", "completed-momo", "completed-mpgs", "completed-offline", "completed-preauth"])(
    "recognizes only exact terminal refund status %s on an individual read", async status => {
      const request = req("getRefund", { originalChargeId: "44", resourceId: "55" });
      const { adapter, fetch } = setup([{ request, ...refundTerms }]);
      fetch.mockResolvedValue(response({ ...refund, status }));
      expect(await adapter.getRefund(request)).toMatchObject({ observations: [{ outcome: "verified_success" }] });
    });

  it.each(["completed", "processing", "pending-momo", "pending-bank-transfer", "pending-mpgs"])(
    "keeps %s pending across method-specific delays", async status => {
      const request = req("getRefund", { originalChargeId: "44", resourceId: "55" });
      const { adapter, fetch } = setup([{ request, ...refundTerms }]);
      fetch.mockResolvedValue(response({ ...refund, status }));
      expect(await adapter.getRefund(request)).toMatchObject({ observations: [{ outcome: "pending" }] });
    });

  it.each(["completed-mpgs-extra", "completedmpgs", "completed-other", "failed", "reversed"])(
    "keeps undocumented refund status %s in review rather than releasing capacity", async status => {
      const request = req("getRefund", { originalChargeId: "44", resourceId: "55" });
      const { adapter, fetch } = setup([{ request, ...refundTerms }]);
      fetch.mockResolvedValue(response({ ...refund, status }));
      expect(await adapter.getRefund(request)).toMatchObject({ reviewRequired: true, observations: [{ outcome: "unknown" }] });
    });

  it.each([{ id: 56 }, { transaction_id: 45 }, { transaction_id: undefined }, { flw_ref: "other" }, { account_id: 124 }, { currency: "KES" }, { amount_refunded: 99 }])(
    "rejects unrelated refund evidence %j", async changed => {
      const request = req("getRefund", { originalChargeId: "44", resourceId: "55" });
      const { adapter, fetch } = setup([{ request, ...refundTerms }]);
      fetch.mockResolvedValue(response({ ...refund, ...changed, status: "completed-mpgs" }));
      expect(await adapter.getRefund(request)).toMatchObject({ reviewRequired: true, observations: [{ outcome: "mismatch" }] });
    });

  it("holds review without individual refund ID or if charge ID exceeds path limit", async () => {
    const request = req("getRefund", { originalChargeId: "44" });
    const invalid = req("createRefund", { originalChargeId: "2147483648" });
    const { adapter, fetch } = setup([{ request, ...refundTerms }, { request: invalid, ...refundTerms }]);
    expect(await adapter.getRefund(request)).toEqual({ observations: [], reviewRequired: true });
    await expect(adapter.createRefund(invalid)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([9999n, 9900n, 10001n])("rejects below-minimum or fractional NGN refund %s", async value => {
    const request = req("createRefund", { originalChargeId: "44", amount: createCanonicalMoney(value, "NGN") });
    const { adapter, fetch } = setup([{ request, ...refundTerms }]);
    await expect(adapter.createRefund(request)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("plan and individual subscription", () => {
  const terms = { planId: "12", planName: "Synthetic monthly", interval: "monthly" as const, duration: 12,
    customerEmail: email, customerId: "7" };
  const plan = { id: 12, name: terms.planName, interval: terms.interval, duration: 12, amount: 100, currency: "NGN", status: "active" };
  const approved = { revision: "revision-1", amount };
  const sub = { id: 77, plan: 12, amount: 100, customer: { id: 7, customer_email: email }, status: "active" };
  function list(data: unknown[]) {
    return new Response(JSON.stringify({ status: "success", data, meta: { page_info: { total: data.length, current_page: 1, total_pages: 1 } } }),
      { headers: { "content-type": "application/json" } });
  }
  it("creates a fixed price plan revision, never edits a shared plan", async () => {
    const request = req("syncPlan", { plan: approved });
    const { adapter, fetch } = setup([{ request, planName: terms.planName, interval: terms.interval, duration: 12 }]);
    fetch.mockResolvedValue(response(plan));
    expect(await adapter.syncPlan(request)).toMatchObject({ observations: [{ outcome: "verified_success", ids: { plan: "12" } }] });
    expect(String(fetch.mock.calls[0]![0])).toBe("https://api.flutterwave.com/v3/payment-plans");
  });
  it.each([{ amount: 101 }, { currency: "KES" }])("blocks checkout if provider plan differs %j", async changed => {
    const request = req("initializeCheckout", { plan: approved });
    const { adapter, fetch } = setup([{ request, ...checkoutTerms, ...terms }]);
    fetch.mockResolvedValue(response({ ...plan, ...changed }));
    expect(await adapter.initializeCheckout(request)).toMatchObject({ reviewRequired: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1]!.method).toBe("GET");
  });
  it("cancels only the verified individual subscription and re-reads cancelled state", async () => {
    const request = req("cancelSubscription", { plan: approved, subscriptionId: "77" });
    const read = req("getSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }, { request: read, ...terms }]);
    fetch.mockResolvedValueOnce(list([sub])).mockResolvedValueOnce(response(plan)).mockResolvedValueOnce(response({ ...sub, status: "cancelled" }));
    expect(await adapter.cancelSubscription(request)).toMatchObject({ observations: [{ outcome: "pending" }] });
    expect(String(fetch.mock.calls[2]![0])).toBe("https://api.flutterwave.com/v3/subscriptions/77/cancel");
    fetch.mockResolvedValueOnce(list([{ ...sub, status: "cancelled" }])).mockResolvedValueOnce(response(plan));
    expect(await adapter.getSubscription(read)).toMatchObject({ observations: [{ outcome: "verified_success", ids: { subscription: "77" } }] });
  });
  it("does not cancel ambiguous or another customer's subscription", async () => {
    const request = req("cancelSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }]);
    fetch.mockResolvedValueOnce(list([sub, sub])).mockResolvedValueOnce(list([{ ...sub, customer: { id: 8, customer_email: email } }]));
    expect(await adapter.cancelSubscription(request)).toMatchObject({ reviewRequired: true });
    expect(await adapter.cancelSubscription(request)).toMatchObject({ reviewRequired: true });
    expect(fetch.mock.calls.every(c => c[1]!.method === "GET")).toBe(true);
  });
  it("rejects non-card plan and native trial, and returns review for disputes", async () => {
    const request = req("initializeCheckout", { plan: approved, method: "bank_transfer" });
    const { adapter, fetch } = setup([{ request, ...terms, ...checkoutTerms }]);
    await expect(adapter.initializeCheckout(request)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    await expect(adapter.extendTrial!(req("extendTrial"))).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(await adapter.listAdjustments!(req("listAdjustments"))).toEqual({ observations: [], reviewRequired: true });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("F16 actual v3 refund and subscription notifications", () => {
  const header = new Headers({ "verif-hash": "synthetic-webhook" });
  it("a bare v3 refund payload triggers only the exact persisted refund and original charge", async () => {
    const request = req("getRefund", { resourceId: "55", originalChargeId: "44" });
    const { adapter, fetch } = setup([{ request, ...refundTerms }]);
    const raw = Buffer.from(JSON.stringify({ id: 55, AmountRefunded: 100, AccountId: 123, TransactionId: 44,
      FlwRef: "FLW-synthetic", status: "completed-mpgs" }));
    expect(await adapter.parseAndVerifyWebhook(raw, header)).toMatchObject({ observations: [{ outcome: "pending", ids: { refund: "55", charge: "44" } }] });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("a subscription cancellation without ID only triggers a unique known customer and plan binding", async () => {
    const request = req("getSubscription", { subscriptionId: "77", plan: { revision: "revision-1", amount } });
    const { adapter, fetch } = setup([{ request, customerEmail: email, planId: "12" }]);
    const raw = Buffer.from(JSON.stringify({ event: "subscription.cancelled", data: {
      status: "deactivated", currency: "NGN", amount: 100, customer: { email }, plan: { id: 12 },
    } }));
    expect(await adapter.parseAndVerifyWebhook(raw, header)).toMatchObject({ observations: [{ outcome: "pending", ids: { subscription: "77" } }] });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects wrong secrets, invalid bytes and wrong scope, and never trusts reordered or reused payment claims", async () => {
    const request = req("verifyPayment");
    const { adapter, fetch } = setup([{ request, customerEmail: email }]);
    const bytes = (data: object) => Buffer.from(JSON.stringify({ event: "charge.completed", data }));
    await expect(adapter.parseAndVerifyWebhook(bytes(transaction), new Headers({ "verif-hash": "wrong" }))).rejects.toBeDefined();
    await expect(adapter.parseAndVerifyWebhook(Uint8Array.from([0xff]), header)).rejects.toBeDefined();
    for (const data of [{ ...transaction, mode: "live" }, { ...transaction, account_id: 124 }, { ...transaction, amount: 101 }]) {
      expect(await adapter.parseAndVerifyWebhook(bytes(data), header)).toMatchObject({ reviewRequired: true });
    }
    for (const status of ["successful", "failed", "successful"]) {
      expect(await adapter.parseAndVerifyWebhook(bytes({ ...transaction, status }), header)).toMatchObject({ observations: [{ outcome: "pending" }] });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("dispatch authority and remaining boundary vectors", () => {
  it("rejects recovery-mode mutation even when a fresh adapter is constructed", async () => {
    const request = req("createRefund", { originalChargeId: "44" });
    const { adapter, fetch } = setup([{ request, ...refundTerms, dispatch: "recovery" }]);
    await expect(adapter.createRefund(request)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("blocks a second unresolved automatic refund for the same charge", async () => {
    const first = req("createRefund", { originalChargeId: "44" });
    const second = req("createRefund", { originalChargeId: "44", reference: "rqx-ref-" + "c".repeat(32) });
    const { adapter, fetch } = setup([{ request: first, ...refundTerms }, { request: second, ...refundTerms }]);
    fetch.mockResolvedValueOnce(response(refund));
    await adapter.createRefund(first);
    await expect(adapter.createRefund(second)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([999n, 1000n])("enforces KES refund minimum exactly at %s minor units", async value => {
    const request = req("createRefund", { originalChargeId: "44", region: "KE", method: "mobile_money",
      amount: createCanonicalMoney(value, "KES") });
    const { adapter, fetch } = setup([{ request, originalFlwRef: "FLW-synthetic", originalChargeAmount: createCanonicalMoney(5000n, "KES") }],
      undefined, { capabilities: [{ operation: "createRefund", region: "KE", method: "mobile_money",
        currency: "KES", minMinor: 1n, maxMinor: 100000n, apiVersion: "v3", endpoints: [{ method: "POST", path: "/v3/transactions/:id/refund" }] }] });
    fetch.mockResolvedValue(response({ ...refund, currency: "KES", amount_refunded: 10 }));
    if (value < 1000n) {
      await expect(adapter.createRefund(request)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
      expect(fetch).not.toHaveBeenCalled();
    } else {
      expect(await adapter.createRefund(request)).toMatchObject({ observations: [{ outcome: "pending" }] });
      expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body)).amount).toBe(10);
    }
  });
  it("does not dispatch on an already cancelled signal", async () => {
    const request = req("initializeCheckout");
    const { adapter, fetch } = setup([{ request, ...checkoutTerms }], undefined, { signal: AbortSignal.abort() });
    await expect(adapter.initializeCheckout(request)).rejects.toBeDefined();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("a malicious hosted URL never escapes and a failed mutation reply cannot be replayed", async () => {
    const request = req("initializeCheckout");
    const { adapter, fetch } = setup([{ request, ...checkoutTerms }]);
    fetch.mockResolvedValue(response({ link: "https://checkout.flutterwave.com.evil.invalid/v3/hosted/pay/synthetic" }));
    await expect(adapter.initializeCheckout(request)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    await expect(adapter.initializeCheckout(request)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

it.each([{account_id:999},{mode:"live"},{currency:"USD"}])("Independent cancellation rejects %j",async changed=>{
  const terms = { planId: "12", planName: "Synthetic monthly", interval: "monthly" as const, duration: 12,
    customerEmail: email, customerId: "7" };
  const plan = { id: 12, name: terms.planName, interval: terms.interval, duration: 12, amount: 100, currency: "NGN", status: "active" };
  const approved = { revision: "revision-1", amount };
  const sub = { id: 77, plan: 12, amount: 100, customer: { id: 7, customer_email: email }, status: "active" };
  function list(data: unknown[]) {
    return new Response(JSON.stringify({ status: "success", data, meta: { page_info: { total: data.length, current_page: 1, total_pages: 1 } } }),
      { headers: { "content-type": "application/json" } });
  }
    const request = req("cancelSubscription", { plan: approved, subscriptionId: "77" });
    const read = req("getSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }, { request: read, ...terms }]);
    fetch.mockResolvedValueOnce(list([{...sub, ...changed}])).mockResolvedValueOnce(response(plan)).mockResolvedValueOnce(response({ ...sub, status: "cancelled" }));
 await adapter.cancelSubscription(request).catch(()=>undefined);
 expect(fetch.mock.calls.map(c=>c[1]?.method)).not.toContain("PUT");
});

describe("F15 correction 01: preserve explicit subscription and plan scope", () => {
  const terms = { planId: "12", planName: "Synthetic monthly", interval: "monthly" as const, duration: 12,
    customerEmail: email, customerId: "7" };
  const plan = { id: 12, name: terms.planName, interval: terms.interval, duration: 12, amount: 100, currency: "NGN", status: "active" };
  const approved = { revision: "revision-1", amount };
  const sub = { id: 77, plan: 12, amount: 100, customer: { id: 7, customer_email: email }, status: "active" };
  const matchingScope = { account_id: 123, mode: "test", currency: "NGN" };
  const conflicts = [{ account_id: 999 }, { mode: "live" }, { currency: "USD" }];
  const malformed = [{ account_id: null }, { mode: null }, { currency: null }, { account_id: 0 },
    { mode: "unknown" }, { currency: "" }];
  function list(data: unknown[]) {
    return new Response(JSON.stringify({ status: "success", data, meta: { page_info: { total: data.length, current_page: 1, total_pages: 1 } } }),
      { headers: { "content-type": "application/json" } });
  }

  it.each(conflicts)("rejects contradictory subscription row %j before plan lookup or PUT", async changed => {
    const request = req("cancelSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }]);
    fetch.mockResolvedValueOnce(list([{ ...sub, ...matchingScope, ...changed }]))
      .mockResolvedValueOnce(response(plan)).mockResolvedValueOnce(response({ ...sub, status: "cancelled" }));
    expect(await adapter.cancelSubscription(request)).toMatchObject({
      reviewRequired: true, observations: [{ outcome: "mismatch", source: "api_read" }],
    });
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["GET"]);
  });

  it.each(conflicts)("does not accept an already cancelled subscription read with conflicting scope %j", async changed => {
    const request = req("getSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }]);
    fetch.mockResolvedValueOnce(list([{ ...sub, status: "cancelled", ...matchingScope, ...changed }]))
      .mockResolvedValueOnce(response(plan));
    expect(await adapter.getSubscription(request)).toMatchObject({
      reviewRequired: true, observations: [{ outcome: "mismatch", source: "api_read" }],
    });
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["GET"]);
  });

  it.each(conflicts)("blocks individual cancellation when its supporting plan explicitly conflicts %j", async changed => {
    const request = req("cancelSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }]);
    fetch.mockResolvedValueOnce(list([{ ...sub, ...matchingScope }]))
      .mockResolvedValueOnce(response({ ...plan, ...matchingScope, ...changed }))
      .mockResolvedValueOnce(response({ ...sub, status: "cancelled" }));
    expect(await adapter.cancelSubscription(request)).toMatchObject({
      reviewRequired: true, observations: [{ outcome: "mismatch", source: "api_read" }],
    });
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["GET", "GET"]);
  });

  it.each(conflicts)("returns review for contradictory cancellation reply %j and never replays the PUT", async changed => {
    const request = req("cancelSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }]);
    fetch.mockResolvedValueOnce(list([{ ...sub, ...matchingScope }]))
      .mockResolvedValueOnce(response({ ...plan, ...matchingScope }))
      .mockResolvedValueOnce(response({ ...sub, status: "cancelled", ...matchingScope, ...changed }));
    expect(await adapter.cancelSubscription(request)).toMatchObject({
      reviewRequired: true, observations: [{ outcome: "mismatch", source: "mutation_reply" }],
    });
    // An uncertain mutation reply may still have applied. Re-read only, never send again.
    fetch.mockResolvedValueOnce(list([{ ...sub, ...matchingScope }])).mockResolvedValueOnce(response({ ...plan, ...matchingScope }));
    await expect(adapter.cancelSubscription(request)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(fetch.mock.calls.filter(c => c[1]?.method === "PUT")).toHaveLength(1);
  });

  it.each(conflicts)("rejects a contradictory plan creation reply %j", async changed => {
    const request = req("syncPlan", { plan: approved });
    const { adapter, fetch } = setup([{ request, planName: terms.planName, interval: terms.interval, duration: terms.duration }]);
    fetch.mockResolvedValueOnce(response({ ...plan, ...matchingScope, ...changed }));
    expect(await adapter.syncPlan(request)).toMatchObject({
      reviewRequired: true, observations: [{ outcome: "mismatch", source: "mutation_reply" }],
    });
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["POST"]);
  });

  it.each(conflicts)("rejects a conflicting supporting plan before checkout POST %j", async changed => {
    const request = req("initializeCheckout", { plan: approved });
    const { adapter, fetch } = setup([{ request, ...checkoutTerms, ...terms }]);
    fetch.mockResolvedValueOnce(response({ ...plan, ...matchingScope, ...changed }))
      .mockResolvedValueOnce(response({ link: "https://checkout.flutterwave.com/v3/hosted/pay/synthetic" }));
    expect(await adapter.initializeCheckout(request)).toMatchObject({ reviewRequired: true });
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["GET"]);
  });

  it.each(conflicts)("does not verify a paid plan checkout if the supporting plan conflicts %j", async changed => {
    const request = req("verifyPayment", { plan: approved, resourceId: "44" });
    const { adapter, fetch } = setup([{ request, ...terms }]);
    fetch.mockResolvedValueOnce(response(transaction)).mockResolvedValueOnce(response({ ...plan, ...matchingScope, ...changed }));
    expect(await adapter.verifyPayment(request)).toMatchObject({ reviewRequired: true, observations: [{ outcome: "mismatch" }] });
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["GET", "GET"]);
  });

  it.each(malformed)("does not treat malformed explicit scope as an omitted field %j", async changed => {
    const request = req("cancelSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }]);
    fetch.mockResolvedValueOnce(list([{ ...sub, ...changed }]))
      .mockResolvedValueOnce(response(plan)).mockResolvedValueOnce(response({ ...sub, status: "cancelled" }));
    await expect(adapter.cancelSubscription(request)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["GET"]);
  });

  it.each(malformed)("quarantines malformed scope in the cancellation reply as an uncertain write %j", async changed => {
    const request = req("cancelSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }]);
    fetch.mockResolvedValueOnce(list([sub])).mockResolvedValueOnce(response(plan))
      .mockResolvedValueOnce(response({ ...sub, status: "cancelled", ...changed }));
    await expect(adapter.cancelSubscription(request)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", possiblyDispatched: true });
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["GET", "GET", "PUT"]);
  });

  it("accepts the documented absent fields and explicit matching fields; only an authenticated read confirms cancellation", async () => {
    const request = req("cancelSubscription", { plan: approved, subscriptionId: "77" });
    const read = req("getSubscription", { plan: approved, subscriptionId: "77" });
    const { adapter, fetch } = setup([{ request, ...terms }, { request: read, ...terms }]);
    fetch.mockResolvedValueOnce(list([{ ...sub, ...matchingScope }]))
      .mockResolvedValueOnce(response({ ...plan, ...matchingScope }))
      .mockResolvedValueOnce(response({ ...sub, status: "cancelled", ...matchingScope }));
    expect(await adapter.cancelSubscription(request)).toMatchObject({ observations: [{ outcome: "pending", source: "mutation_reply" }] });
    expect(fetch.mock.calls.map(c => c[1]?.method)).toEqual(["GET", "GET", "PUT"]);
    expect(String(fetch.mock.calls[2]![0])).toBe("https://api.flutterwave.com/v3/subscriptions/77/cancel");
    fetch.mockResolvedValueOnce(list([{ ...sub, status: "cancelled" }])).mockResolvedValueOnce(response(plan));
    expect(await adapter.getSubscription(read)).toMatchObject({ observations: [{ outcome: "verified_success", source: "api_read" }] });
  });
});
