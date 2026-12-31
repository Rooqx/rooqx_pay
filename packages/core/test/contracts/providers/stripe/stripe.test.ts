import { createRequire } from "node:module";
import { expect, test, vi } from "vitest";
import { stripe, stripeRequestDigest } from "@rooqx-pay/core/stripe";
test("built ESM and CJS expose named fail-closed factory", () => {
  const require = createRequire(import.meta.url);
  const cjs = require("@rooqx-pay/core/stripe") as { stripe: typeof stripe };
  for (const factory of [stripe, cjs.stripe]) {
    expect(typeof factory).toBe("function");
    expect(() => factory()).toThrow(/does not support/);
  }
});

test("built entry denies unsupported operation and does not invent account discovery", async () => {
  const scope = { provider: "stripe", merchantRef: "acct_fixture", environment: "test", apiVersion: "2025-03-31.basil" } as const;
  const adapter = stripe({ scope, capabilities: [], credential: { scope, readSecret: () => "sk_test_fixture" },
    webhookVersion: "2025-03-31.basil", readWebhookSecret: () => "fixture-signing", authorize: () => undefined });
  expect(adapter.capabilities).toEqual([]);
  await expect(adapter.verifyCredentials()).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  await expect(adapter.parseAndVerifyWebhook(Buffer.from("{}"), new Headers())).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

test("built ESM/CJS checkout returns hosted URL only for the authorized bound customer", async () => {
  const require = createRequire(import.meta.url);
  const cjs = require("@rooqx-pay/core/stripe") as { stripe: typeof stripe; stripeRequestDigest: typeof stripeRequestDigest };
  const scope = { provider: "stripe", merchantRef: "acct_fixture", environment: "test", apiVersion: "2025-03-31.basil" } as const;
  const reference = "rqx-pay-" + "c".repeat(32);
  const base = { ...scope, reference, amount: { kind: "canonical_money", currency: "USD", amountMinor: 500n },
    operation: "initializeCheckout", region: "US", method: "card", operationId: "op_contract", providerRequestKey: "key_contract" } as const;
  const terms = { successUrl: "https://merchant.invalid/success", cancelUrl: "https://merchant.invalid/cancel", productName: "Synthetic order", customerId: "cus_expected" };
  const cap = { operation: "initializeCheckout", region: "US", method: "card", currency: "USD", minMinor: 1n,
    maxMinor: 10000n, apiVersion: scope.apiVersion, endpoints: [{ method: "POST", path: "/v1/checkout/sessions" }] } as const;
  for (const entry of [{ stripe, stripeRequestDigest }, cjs]) {
    for (const customer of ["cus_expected", "cus_other", null]) {
      const r = { ...base, requestDigest: entry.stripeRequestDigest(base, terms) };
      const adapter = entry.stripe({ scope, capabilities: [cap], credential: { scope, readSecret: () => "sk_test_fixture" },
        webhookVersion: scope.apiVersion, readWebhookSecret: () => "fixture-signing",
        authorize: request => ({ request, terms, firstDispatch: true, deadlineMs: Date.now() + 10000 }) });
      const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
        expect(url.href).toBe("https://api.stripe.com/v1/checkout/sessions");
        expect(new URLSearchParams(init.body as string).get("customer")).toBe("cus_expected");
        return Response.json({ id: "cs_test_fixture", object: "checkout.session", created: 1700000000, livemode: false,
          mode: "payment", currency: "usd", amount_total: 500, client_reference_id: reference,
          metadata: { reference, operation_id: base.operationId }, status: "open", payment_status: "unpaid",
          payment_intent: null, subscription: null, invoice: null, customer, url: "https://checkout.stripe.com/c/pay/fixture" });
      });
      vi.stubGlobal("fetch", fetcher);
      try {
        const result = await adapter.initializeCheckout(r);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(result.billingFacts).toBeUndefined();
        if (customer === terms.customerId) {
          expect(result.hostedUrl).toBe("https://checkout.stripe.com/c/pay/fixture");
          expect(result.observations[0]).toMatchObject({ outcome: "pending" });
        } else {
          expect(result.hostedUrl).toBeUndefined();
          expect(result.observations[0]).toMatchObject({ outcome: "mismatch", ids: {} });
          expect(result.reviewRequired).toBe(true);
        }
      } finally { vi.unstubAllGlobals(); }
    }
  }
});

test("built Stripe initiation preserves actual open Session expiry without treating it as capture", async () => {
  const require = createRequire(import.meta.url);
  const cjs = require("@rooqx-pay/core/stripe") as { stripe: typeof stripe; stripeRequestDigest: typeof stripeRequestDigest };
  const scope = { provider: "stripe", merchantRef: "acct_fixture", environment: "test", apiVersion: "2025-03-31.basil" } as const;
  const reference = "rqx-pay-" + "d".repeat(32);
  const base = { ...scope, reference, amount: { kind: "canonical_money", currency: "USD", amountMinor: 500n },
    operation: "initializeCheckout", region: "US", method: "card", operationId: "op_expiry", providerRequestKey: "key_expiry" } as const;
  const terms = { successUrl: "https://merchant.invalid/success", cancelUrl: "https://merchant.invalid/cancel", productName: "Synthetic order", customerId: "cus_expected" };
  const cap = { operation: "initializeCheckout", region: "US", method: "card", currency: "USD", minMinor: 1n,
    maxMinor: 10000n, apiVersion: scope.apiVersion, endpoints: [{ method: "POST", path: "/v1/checkout/sessions" }] } as const;
  for (const entry of [{ stripe, stripeRequestDigest }, cjs]) {
    const now = Math.floor(Date.now() / 1000);
    for (const variant of [
      { expires_at: now + 1800, status: "open", customer: terms.customerId, usable: true },
      { expires_at: now - 1, status: "open", customer: terms.customerId, usable: false },
      { expires_at: now + 1800, status: "complete", customer: terms.customerId, usable: false },
      { expires_at: now + 1800, status: "open", customer: "cus_other", usable: false },
      { expires_at: now + 1800, status: "open", customer: terms.customerId, usable: false, region: "GB" },
      { expires_at: now + 1800, status: "open", customer: terms.customerId, usable: false, sessionId: "unexpected_id" },
      { expires_at: now + 1800, status: "open", customer: terms.customerId, usable: false, created: now + 1900 },
      { expires_at: undefined, status: "open", customer: terms.customerId, usable: false },
      { expires_at: -1, status: "open", customer: terms.customerId, usable: false, malformed: true },
      { expires_at: now + 0.5, status: "open", customer: terms.customerId, usable: false, malformed: true }
    ]) {
      const request = { ...base, region: variant.region ?? base.region };
      const r = { ...request, requestDigest: entry.stripeRequestDigest(request, terms) };
      const adapter = entry.stripe({ scope, capabilities: [{...cap,region:request.region}], credential: { scope, readSecret: () => "sk_test_fixture" },
        webhookVersion: scope.apiVersion, readWebhookSecret: () => "fixture-signing",
        authorize: request => ({ request, terms, firstDispatch: true, deadlineMs: Date.now() + 10000 }) });
      const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
        expect(url.href).toBe("https://api.stripe.com/v1/checkout/sessions");
        expect(new URLSearchParams(init.body as string).get("customer")).toBe("cus_expected");
        return Response.json({ id: variant.sessionId ?? "cs_test_fixture", object: "checkout.session", created: variant.created ?? now, livemode: false,
          mode: "payment", currency: "usd", amount_total: 500, client_reference_id: reference,
          metadata: { reference, operation_id: base.operationId }, status: variant.status, payment_status: "unpaid",
          payment_intent: null, subscription: null, invoice: null, customer: variant.customer,
          url: "https://checkout.stripe.com/c/pay/fixture", ...(variant.expires_at !== undefined ? { expires_at: variant.expires_at } : {}) });
      });
      vi.stubGlobal("fetch", fetcher);
      try {
        if (variant.malformed) {
          await expect(adapter.initializeCheckout(r)).rejects.toMatchObject({code:"OUTCOME_UNKNOWN",possiblyDispatched:true});
          expect(fetcher).toHaveBeenCalledTimes(1);
          continue;
        }
        const result = await adapter.initializeCheckout(r);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(result.billingFacts).toBeUndefined();
        expect(result.observations.every(o => o.outcome !== "verified_success")).toBe(true);
        // Existing legacy hostedUrl remains distinct from qualified, expiry-bound initiation.
        const initiation = (result as unknown as { checkoutInitiation?: unknown }).checkoutInitiation;
        if (variant.usable) {
          expect(initiation).toEqual({ sessionId: "cs_test_fixture", expiresAt: (variant.expires_at ?? 0) * 1000 });
          expect(result.hostedUrl).toBe("https://checkout.stripe.com/c/pay/fixture");
        } else expect(initiation).toBeUndefined();
      } finally { vi.unstubAllGlobals(); }
    }
  }
});
