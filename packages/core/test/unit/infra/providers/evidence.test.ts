import { createCanonicalMoney } from "../../../../src/foundation/money";
import { describe, expect, it } from "vitest";
import { correlateObservation, failedRenewal, paystackSigningScheme, stripeTrialFact, unknownStatusDigest } from "../../../../src/infra/providers/contract";
import type { Observation } from "../../../../src/infra/providers/contract";

const observation: Observation = {
  provider: "stripe", merchantRef: "merchant_1", environment: "test", apiVersion: "2025-08-27.basil",
  schemaVersion: 1, reference: "rqx-pay-00000000000000000000000000000000", resource: "subscription",
  source: "api_read", observedAt: 1000, effectiveAt: 1000, outcome: "verified_success", nextAction: "none",
  reason: "confirmed", ids: { subscription: "sub_1", customer: "cus_1", item: "si_1" }
};
const expected = { provider: observation.provider, merchantRef: observation.merchantRef, environment: observation.environment,
  apiVersion: observation.apiVersion, reference: observation.reference, resource: "subscription" as const };

describe("F13 and F14 shared evidence", () => {
  it("requires the current signing scheme when both signatures exist and rejects implicit legacy fallback", () => {
    expect(paystackSigningScheme({ mode: "legacy_api_secret", acknowledgedUnmigratedEndpoint: true }, true)).toBe("current");
    expect(paystackSigningScheme({ mode: "current" }, false)).toBe("reject");
    expect(paystackSigningScheme({ mode: "legacy_api_secret", acknowledgedUnmigratedEndpoint: true }, false)).toBe("legacy");
  });
  it("represents Paystack renewal failure separately from successful payment", () => {
    const result = failedRenewal({ ...observation, provider: "paystack", outcome: "rejected", reason: "declined", ids: { subscription: "sub_1", invoice: "invoice_1" } }, "invoice_1", "sub_1");
    expect(result).toMatchObject({ kind: "renewal", collection: "failed" });
  });
  it("requires actual single-item trialing subscription, not a paid zero invoice", () => {
    const intended = { customerId: "cus_1", subscriptionId: "sub_1", itemId: "si_1", planRevision: "rev_1", trialEnd: 2000 };
    const actual = { ...intended, itemIds: ["si_1"], status: "trialing" };
    expect(stripeTrialFact(observation, actual, intended)).toMatchObject({ kind: "trial", trialEnd: 2000 });
    expect(() => stripeTrialFact(observation, { ...actual, status: "active" }, intended)).toThrow();
    expect(() => stripeTrialFact(observation, { ...actual, itemIds: ["si_1", "si_2"] }, intended)).toThrow();
    expect(() => stripeTrialFact({ ...observation, resource: "payment" }, actual, intended)).toThrow();
  });
  it("quarantines old webhook schema independently of the API pin", () => {
    expect(correlateObservation({ ...observation, source: "verified_webhook", webhookVersion: "old" }, expected, "new")).toMatchObject({ outcome: "mismatch", reason: "incompatible_schema" });
    expect(correlateObservation({ ...observation, source: "verified_webhook", webhookVersion: "new" }, expected, "new").outcome).toBe("verified_success");
  });
  it("never treats zero amount payment or unknown enum as verified collection", () => {
    expect(correlateObservation({ ...observation, resource: "payment", amount: { kind: "canonical_money", amountMinor: 0n, currency: "NGN" } }, expected).outcome).toBe("mismatch");
    expect(correlateObservation({ ...observation, outcome: "unknown", nextAction: "review", reason: "unknown_status", unknownStatusDigest: unknownStatusDigest("synthetic_unknown") }, expected).outcome).toBe("unknown");
  });
});

it("quarantines success with the wrong approved amount or currency", () => {
  const payment: Observation = { ...observation, resource: "payment", ids: { payment: "pi_1" }, amount: { kind: "canonical_money", amountMinor: 100n, currency: "NGN" } };
  expect(correlateObservation(payment, { ...expected, resource: "payment" }, undefined, { kind: "canonical_money", amountMinor: 200n, currency: "NGN" })).toMatchObject({ outcome: "mismatch", reason: "amount_mismatch" });
});

it("accepts a refund return only from a correlated Stripe read of the exact refund",()=>{
  const ids={charge:"ch_1",refund:"re_1"}, amount=createCanonicalMoney(60n,"USD");
  const terms={...expected,resource:"refund" as const,ids,amount};
  const proof:Observation={...observation,...terms,outcome:"verified_reversal",refundReturnId:"txn_1"};
  expect(correlateObservation(proof,terms).outcome).toBe("verified_reversal");
  for(const change of [
    {ids:{...ids,charge:"ch_2"}},{ids:{...ids,refund:"re_2"}},{source:"mutation_reply" as const},
    {source:"verified_webhook" as const,webhookVersion:"v1"},{merchantRef:"other"},{environment:"live" as const},
    {amount:createCanonicalMoney(61n,"USD")},{amount:createCanonicalMoney(60n,"NGN")},{refundReturnId:"re_1"}
  ]) expect(correlateObservation({...proof,...change},terms,"v1").outcome).toBe("mismatch");
  expect(correlateObservation(proof,{...terms,ids:{charge:"ch_1"}}).outcome).toBe("mismatch");
  expect(correlateObservation({...proof,provider:"paystack"},{...terms,provider:"paystack"}).outcome).toBe("mismatch");
});
