import { describe, expect, it, vi } from "vitest";
import { flutterwave } from "../../../../../src/infra/providers/flutterwave";

describe("F16 Flutterwave static webhook policy", () => {
  it("never reports rejection or success from a matching webhook alone", async () => {
    const scope = { provider: "flutterwave", merchantRef: "merchant_1", environment: "test", apiVersion: "v3" } as const;
    const reference = "rqx-pay-" + "a".repeat(32);
    const request = { ...scope, operation: "verifyPayment", region: "NG", method: "card", reference,
      amount: { kind: "canonical_money", currency: "NGN", amountMinor: 10000n } } as const;
    const fetch = vi.fn();
    const adapter = flutterwave({
      credential: { scope, readSecret: () => "FLWSECK_TEST-synthetic" },
      accountId: "123", capabilities: [], startsEnabled: false,
      bindings: [{ request, customerEmail: "buyer@example.invalid" }],
      webhook: { version: "v3", readSecret: () => "synthetic-webhook" },
      deadlineMs: () => Date.now() + 10000, testFetch: fetch,
    });
    for (const status of ["failed", "successful"]) {
      const bytes = Buffer.from(JSON.stringify({ event: "charge.completed", data: { id: 1234, account_id: 123, tx_ref: reference, status } }));
      const result = await adapter.parseAndVerifyWebhook(bytes, new Headers({ "verif-hash": "synthetic-webhook" }));
      expect(result.observations).toHaveLength(1);
      expect(result.observations[0]).toMatchObject({ source: "verified_webhook", outcome: "pending", nextAction: "verify" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
