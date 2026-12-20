import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { flutterwave, flutterwaveManifest } from "@rooqx-pay/core/flutterwave";

describe("built Flutterwave v3 adapter exports", () => {
  it.each([flutterwave, (createRequire(import.meta.url)("@rooqx-pay/core/flutterwave") as typeof import("@rooqx-pay/core/flutterwave")).flutterwave])(
    "ESM/CJS factory verifies lossless reference response and does not settle webhook", async factory => {
      const scope = { provider: "flutterwave", merchantRef: "merchant_1", environment: "test", apiVersion: "v3" } as const;
      const reference = "rqx-pay-" + "f".repeat(32);
      const request = { ...scope, reference, operation: "verifyPayment", method: "card", region: "NG",
        amount: { kind: "canonical_money", amountMinor: 10000n, currency: "NGN" } } as const;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(
        '{"status":"success","data":{"id":9007199254740993,"tx_ref":"' + reference +
        '","flw_ref":"FLW-synthetic","account_id":123,"amount":100,"currency":"NGN","status":"successful","payment_type":"card","customer":{"id":7,"email":"buyer@example.invalid"}}}',
        { headers: { "content-type": "application/json" } }));
      const adapter = factory({ credential: { scope, readSecret: () => "FLWSECK_TEST-synthetic" }, accountId: "123",
        startsEnabled: false, capabilities: [{ operation: "verifyPayment", region: "NG", method: "card",
          currency: "NGN", minMinor: 1n, maxMinor: 100000n, apiVersion: "v3",
          endpoints: [{ method: "GET", path: "/v3/transactions/verify_by_reference" }] }],
        bindings: [{ request, customerEmail: "buyer@example.invalid", customerId: "7" }],
        webhook: { version: "v3", readSecret: () => "synthetic-webhook" },
        deadlineMs: () => Date.now() + 10000, testFetch: fetch });
      expect(flutterwaveManifest.apiVersion).toBe("v3");
      expect(await adapter.parseAndVerifyWebhook(Buffer.from('{"event":"charge.completed","data":{"id":9007199254740993,"tx_ref":"' + reference + '","status":"failed"}}'),
        new Headers({ "verif-hash": "synthetic-webhook" }))).toMatchObject({ observations: [{ outcome: "pending", ids: { payment: "9007199254740993" } }] });
      expect(fetch).not.toHaveBeenCalled();
      expect(await adapter.verifyPayment(request)).toMatchObject({ observations: [{ source: "api_read", outcome: "verified_success", ids: { payment: "9007199254740993" } }] });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
});

describe("F15 correction 01 on built ESM/CJS exports", () => {
  it.each([flutterwave, (createRequire(import.meta.url)("@rooqx-pay/core/flutterwave") as typeof import("@rooqx-pay/core/flutterwave")).flutterwave])(
    "blocks contradictory subscription scope before cancellation, accepts matching scope", async factory => {
      const scope = { provider: "flutterwave", merchantRef: "merchant_1", environment: "test", apiVersion: "v3" } as const;
      const amount = { kind: "canonical_money", amountMinor: 10000n, currency: "NGN" } as const;
      const request = { ...scope, operation: "cancelSubscription", region: "NG", method: "card", amount,
        reference: "rqx-pay-" + "f".repeat(32), subscriptionId: "77", plan: { revision: "revision-1", amount } } as const;
      const terms = { planId: "12", planName: "Synthetic monthly", interval: "monthly" as const, duration: 12,
        customerEmail: "buyer@example.invalid", customerId: "7" };
      const sub = { id: 77, plan: 12, amount: 100, customer: { id: 7, customer_email: terms.customerEmail }, status: "active",
        account_id: 123, mode: "test", currency: "NGN" };
      const plan = { id: 12, name: terms.planName, interval: terms.interval, duration: 12, amount: 100, currency: "NGN", status: "active" };
      const reply = (data: unknown, meta?: object) => new Response(JSON.stringify({ status: "success", data, ...(meta ? { meta } : {}) }),
        { headers: { "content-type": "application/json" } });
      const page = { page_info: { total: 1, current_page: 1, total_pages: 1 } };
      const fetch = vi.fn<typeof globalThis.fetch>();
      const adapter = factory({ credential: { scope, readSecret: () => "FLWSECK_TEST-synthetic" }, accountId: "123",
        startsEnabled: true, capabilities: [
          { operation: "getSubscription", region: "NG", method: "card", currency: "NGN", minMinor: 1n, maxMinor: 100000n,
            apiVersion: "v3", endpoints: [{ method: "GET", path: "/v3/subscriptions" }, { method: "GET", path: "/v3/payment-plans/:id" }] },
          { operation: "cancelSubscription", region: "NG", method: "card", currency: "NGN", minMinor: 1n, maxMinor: 100000n,
            apiVersion: "v3", endpoints: [{ method: "PUT", path: "/v3/subscriptions/:id/cancel" }] },
        ], bindings: [{ request, ...terms, dispatch: "fresh" }],
        webhook: { version: "v3", readSecret: () => "synthetic-webhook" }, deadlineMs: () => Date.now() + 10000, testFetch: fetch });
      for (const conflict of [{ account_id: 999 }, { mode: "live" }, { currency: "USD" }]) {
        fetch.mockResolvedValueOnce(reply([{ ...sub, ...conflict }], page));
        expect(await adapter.cancelSubscription(request)).toMatchObject({ reviewRequired: true, observations: [{ outcome: "mismatch" }] });
      }
      expect(fetch.mock.calls.map(call => call[1]?.method)).toEqual(["GET", "GET", "GET"]);
      fetch.mockResolvedValueOnce(reply([sub], page)).mockResolvedValueOnce(reply(plan))
        .mockResolvedValueOnce(reply({ ...sub, status: "cancelled" }));
      expect(await adapter.cancelSubscription(request)).toMatchObject({ observations: [{ outcome: "pending", source: "mutation_reply" }] });
      expect(fetch.mock.calls.map(call => call[1]?.method)).toEqual(["GET", "GET", "GET", "GET", "GET", "PUT"]);
    });
});
