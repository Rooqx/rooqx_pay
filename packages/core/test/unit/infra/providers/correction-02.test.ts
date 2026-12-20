import { describe, expect, it } from "vitest";
import { createCanonicalMoney } from "../../../../src/foundation/money";
import { correlateObservation, failedRenewal, unknownStatusDigest } from "../../../../src/infra/providers/contract";
import type { Observation, ObservationExpectation } from "../../../../src/infra/providers/contract";

const resources = ["payment", "refund", "subscription", "plan", "adjustment"] as const;
const terminalStates = [
  { outcome: "verified_success", nextAction: "none", reason: "confirmed" },
  { outcome: "rejected", nextAction: "none", reason: "declined" }
] as const;

function fixture(resource: Observation["resource"], provider: Observation["provider"] = "flutterwave") {
  const apiVersion = provider === "flutterwave" ? "v3" : provider === "stripe" ? "2025-08-27.basil" : "snapshot";
  const ids = { [resource]: "resource_1", ...(resource === "refund" ? { charge: "charge_1" } : {}) };
  const expected: ObservationExpectation = {
    provider, merchantRef: "merchant_1", environment: "test", apiVersion,
    reference: resource === "refund" ? "rqx-ref-" + "b".repeat(32) : "rqx-pay-" + "a".repeat(32),
    resource, amount: createCanonicalMoney(5000n, "NGN"),
    ids
  };
  const api: Observation = {
    ...expected, ids, schemaVersion: 1, observedAt: 1000, effectiveAt: 999,
    source: "api_read", ...terminalStates[0]
  };
  const webhook: Observation = { ...api, source: "verified_webhook", webhookVersion: apiVersion };
  return { expected, api, webhook };
}

describe("C5 Flutterwave webhook evidence", () => {
  describe.each(resources)("%s", resource => {
    it.each(terminalStates)("quarantines matching webhook $outcome without exposing untrusted money or IDs", state => {
      const { expected, webhook } = fixture(resource);
      const result = correlateObservation({ ...webhook, ...state }, expected, "v3");
      expect(result).toMatchObject({ outcome: "mismatch", nextAction: "review", reason: "incompatible_schema", ids: {} });
      expect(result).not.toHaveProperty("amount");
    });

    it.each(terminalStates)("preserves authenticated API $outcome", state => {
      const { expected, api } = fixture(resource);
      const evidence = { ...api, ...state };
      expect(correlateObservation(evidence, expected)).toEqual(evidence);
    });

    it("preserves matching pending and unknown status, but quarantines missing or mismatched versions", () => {
      const { expected, webhook } = fixture(resource);
      const pending: Observation = { ...webhook, outcome: "pending", nextAction: "verify", reason: "processing" };
      const unknown: Observation = { ...webhook, outcome: "unknown", nextAction: "review", reason: "unknown_status",
        unknownStatusDigest: unknownStatusDigest("synthetic_unrecognized_status") };
      expect(correlateObservation(pending, expected, "v3")).toEqual(pending);
      expect(correlateObservation(unknown, expected, "v3")).toEqual(unknown);
      for (const version of [undefined, "old"]) {
        expect(correlateObservation(pending, expected, version)).toMatchObject({
          outcome: "mismatch", nextAction: "review", reason: "incompatible_schema"
        });
      }
    });
  });

  it.each(["stripe", "paystack"] as const)("preserves matching %s terminal webhooks and rejects incompatible versions", provider => {
    for (const resource of resources) {
      const { expected, webhook } = fixture(resource, provider);
      for (const state of terminalStates) {
        const evidence = { ...webhook, ...state };
        expect(correlateObservation(evidence, expected, webhook.webhookVersion)).toEqual(evidence);
        expect(correlateObservation(evidence, expected, "old")).toMatchObject({ outcome: "mismatch", nextAction: "review" });
      }
    }
  });

  it.each(["payment", "subscription"] as const)("requires API evidence for Flutterwave failed %s renewal", resource => {
    const { api, webhook } = fixture(resource);
    const rejection = { ...terminalStates[1], ids: { invoice: "inv_1", subscription: "sub_1" } };
    expect(() => failedRenewal({ ...webhook, ...rejection }, "inv_1", "sub_1")).toThrow();
    expect(failedRenewal({ ...api, ...rejection }, "inv_1", "sub_1"))
      .toMatchObject({ kind: "renewal", collection: "failed" });
  });
});
