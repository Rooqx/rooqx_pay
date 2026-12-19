import { describe, expect, it } from "vitest";
import { selectCredential, type CredentialCandidate, type CredentialEvidence, type MerchantBinding } from "../../../../src/infra/vault/eligibility";

const binding: MerchantBinding = { projectId: "project", environment: "test", accountId: "account", provider: "stripe", merchantRef: "merchant" };
const now = new Date("2026-12-19T00:00:00Z");
const current: CredentialCandidate = { binding, purpose: "api", version: 2, source: "environment", activatedAt: now, validUntil: null, revokedAt: null };
const retiring: CredentialCandidate = { ...current, version: 1, validUntil: new Date("2027-01-01T00:00:00Z") };
const proof = (c: CredentialCandidate): CredentialEvidence => ({ binding: c.binding, purpose: c.purpose, version: c.version, source: c.source, status: "verified" });

describe("same-account credential selection", () => {
  it("selects the current same-account version for a historical payment", () => {
    expect(selectCredential(binding, "api", [retiring, current], [proof(retiring), proof(current)], now)).toEqual(current);
  });
  it("allows only explicit unexpired overlap", () => {
    expect(selectCredential(binding, "api", [retiring, current], [proof(retiring), proof(current)], now, 1)).toEqual(retiring);
    expect(() => selectCredential(binding, "api", [retiring, current], [proof(retiring), proof(current)], retiring.validUntil!, 1)).toThrow();
  });
  it("never falls back to another merchant, mode or provider", () => {
    for (const changed of [{accountId: "other"}, {merchantRef: "other"}, {environment: "live" as const}, {provider: "paystack" as const}]) {
      const wrong = {...current, binding: {...binding, ...changed}};
      expect(() => selectCredential(binding, "api", [wrong], [proof(wrong)], now)).toThrow();
    }
  });
  it("rejects restored authority, unknown evidence and revoked overlap", () => {
    for (const status of ["unknown", "revoked"] as const) {
      expect(() => selectCredential(binding, "api", [current], [{...proof(current), status}], now)).toThrow();
    }
    expect(() => selectCredential(binding, "api", [current], [], now)).toThrow();
    expect(() => selectCredential(binding, "api", [{...current, revokedAt: now}], [proof(current)], now)).toThrow();
  });
  it("does not fall back when the current version lacks proof", () => {
    expect(() => selectCredential(binding, "api", [retiring, current], [proof(retiring)], now)).toThrow();
  });
});

it("selects a newly activated replacement without resurrecting an already revoked version", () => {
  const revoked = {...current, revokedAt: now};
  const next = {...current,version:3};
  expect(selectCredential(binding,"api",[revoked,next],[proof(next)],now)).toEqual(next);
});
