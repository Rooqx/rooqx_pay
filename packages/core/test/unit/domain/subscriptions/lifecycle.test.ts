import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { parseEncryptionKeys } from "../../../../src/foundation/config";
import type { VaultAuthority } from "../../../../src/infra/vault/cipher";
import { generateUuidV7 as id } from "../../../../src/infra/database/uuid";
import { createCanonicalMoney } from "../../../../src/foundation/money";
import {
  evaluateSubscriptionLifecycle,
  nextSubscriptionCheckpoint,
  protectCancellationToken,
  RENEWAL_GRACE_MS,
  useCancellationToken,
  verifyPaystackRenewalEvidence,
} from "../../../../src/domain/subscriptions";
import type { Selectable } from "kysely";
import type { SubscriptionsTable } from "../../../../src/infra/database/schema";
import type { Observation } from "../../../../src/infra/providers/contract";

const T0 = Date.parse("2028-01-31T00:00:00.000Z");
const T1 = Date.parse("2028-02-29T00:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function sub(overrides: Partial<Selectable<SubscriptionsTable>> = {}): Selectable<SubscriptionsTable> {
  return {
    id: id(),
    project_id: id(),
    environment: "test",
    created_at: new Date(T0 - 86_400_000),
    customer_id: id(),
    account_id: id(),
    plan_key: "pro",
    plan_revision_id: id(),
    remote_id: "sub_synthetic_1",
    trial_terms: null,
    trial_start: null,
    trial_end: null,
    paid_from: new Date(T0),
    paid_through: new Date(T1),
    auto_renew: true,
    cancel_at: null,
    revoked_at: null,
    renewal_state: null,
    state: "active",
    generation: "0",
    lease_owner: null,
    lease_until: null,
    next_reconcile_at: new Date(T1),
    last_admitted_at: null,
    attempts: 0,
    last_error_code: null,
    ...overrides,
  };
}

test("half-open paid coverage ends at paid_through and grants 24h grace only for unknown auto-renewing collection", () => {
  const row = sub();

  const lastMs = evaluateSubscriptionLifecycle(row, new Date(T1 - 1), row.plan_revision_id);
  expect(lastMs).toMatchObject({
    coverageKind: "paid",
    hasAccess: true,
    inGrace: false,
    missingDates: false,
    needsRepair: false,
    effectiveEnd: new Date(T1),
    graceEndsAt: null,
    activePlanRevisionId: row.plan_revision_id,
  });

  // Exact paid_through starts the bounded 24-hour grace when collection is unknown.
  const exactEnd = evaluateSubscriptionLifecycle(row, new Date(T1), row.plan_revision_id);
  expect(exactEnd).toMatchObject({
    coverageKind: "grace",
    hasAccess: true,
    inGrace: true,
    missingDates: false,
    needsRepair: true,
    graceEndsAt: new Date(T1 + RENEWAL_GRACE_MS),
    effectiveEnd: new Date(T1 + RENEWAL_GRACE_MS),
  });

  const graceLastMs = evaluateSubscriptionLifecycle(row, new Date(T1 + RENEWAL_GRACE_MS - 1), row.plan_revision_id);
  expect(graceLastMs).toMatchObject({ coverageKind: "grace", hasAccess: true, inGrace: true });

  const graceExpired = evaluateSubscriptionLifecycle(row, new Date(T1 + RENEWAL_GRACE_MS), row.plan_revision_id);
  expect(graceExpired).toMatchObject({
    coverageKind: "none",
    hasAccess: false,
    inGrace: false,
    needsRepair: true,
    graceEndsAt: new Date(T1 + RENEWAL_GRACE_MS),
  });
});

test("no extra grace is granted for cancellation, revocation, confirmed failure, action_required, non-auto-renew or trial end", () => {
  const disallowed: Partial<Selectable<SubscriptionsTable>>[] = [
    { auto_renew: false },
    { cancel_at: new Date(T1) },
    { revoked_at: new Date(T1 - 1) },
    { renewal_state: "failed" },
    { renewal_state: "action_required" },
    { renewal_state: "missing_dates" },
    { renewal_state: "review" },
    { state: "past_due", renewal_state: "failed" },
    { state: "paused" },
    { state: "canceled" },
    { state: "expired" },
    { state: "trialing", paid_from: null, paid_through: null, trial_start: new Date(T0), trial_end: new Date(T1) },
  ];

  for (const override of disallowed) {
    const row = sub(override);
    const facts = evaluateSubscriptionLifecycle(row, new Date(T1), row.plan_revision_id);
    expect(facts.hasAccess).toBe(false);
    expect(facts.inGrace).toBe(false);
    expect(facts.coverageKind).toBe("none");
    expect(facts.graceEndsAt).toBeNull();
  }

  // Already-earned paid time stays accessible when action_required occurs before paid_through.
  const actionEarned = evaluateSubscriptionLifecycle(sub({ renewal_state: "action_required" }), new Date(T1 - 1), null);
  expect(actionEarned).toMatchObject({
    hasAccess: true,
    coverageKind: "paid",
    inGrace: false,
    needsRepair: true,
    effectiveEnd: new Date(T1),
    graceEndsAt: null,
  });

  // A future revoked_at preserves paid access until revoked_at, caps effectiveEnd, and grants no grace.
  const futureRevoke = new Date(T1 - 3600_000);
  const beforeRevoke = evaluateSubscriptionLifecycle(sub({ revoked_at: futureRevoke }), new Date(futureRevoke.getTime() - 1), null);
  expect(beforeRevoke).toMatchObject({
    hasAccess: true,
    coverageKind: "paid",
    inGrace: false,
    effectiveEnd: futureRevoke,
    graceEndsAt: null,
  });
  const atRevoke = evaluateSubscriptionLifecycle(sub({ revoked_at: futureRevoke }), futureRevoke, null);
  expect(atRevoke).toMatchObject({
    hasAccess: false,
    coverageKind: "none",
    inGrace: false,
    effectiveEnd: futureRevoke,
    graceEndsAt: null,
  });
});

test("missing required dates trigger repair and never grant indefinite access", () => {
  for (const override of [
    { state: "active" as const, paid_from: null, paid_through: null },
    { state: "active" as const, paid_from: new Date(T0), paid_through: null },
    { state: "active" as const, paid_from: null, paid_through: new Date(T1) },
    { state: "past_due" as const, paid_from: null, paid_through: null },
    { state: "trialing" as const, paid_from: null, paid_through: null, trial_start: new Date(T0), trial_end: null },
  ]) {
    const facts = evaluateSubscriptionLifecycle(sub(override), new Date(T0 + 1000), null);
    expect(facts).toMatchObject({
      coverageKind: "none",
      hasAccess: false,
      inGrace: false,
      missingDates: true,
      needsRepair: true,
      effectiveEnd: null,
    });
  }
});

test("F19 bounded recovery checkpoints advance through 72h, skip elapsed steps and honor retryAfterMs", () => {
  const first = T0;
  expect(nextSubscriptionCheckpoint(first, first)).toEqual({
    nextAt: new Date(first + 5 * MINUTE),
    reviewAt: new Date(first + 72 * HOUR),
    escalate: false,
  });
  expect(nextSubscriptionCheckpoint(first, first + 25 * MINUTE)).toEqual({
    nextAt: new Date(first + 80 * MINUTE),
    reviewAt: new Date(first + 72 * HOUR),
    escalate: false,
  });
  // A provider retry-after hint pushes the next attempt past the schedule checkpoint.
  expect(nextSubscriptionCheckpoint(first, first + 5 * MINUTE, 40 * MINUTE)).toEqual({
    nextAt: new Date(first + 45 * MINUTE),
    reviewAt: new Date(first + 72 * HOUR),
    escalate: false,
  });
  // At 72h escalate is true, while bounded follow-up continues rather than inferring failure.
  expect(nextSubscriptionCheckpoint(first, first + 72 * HOUR)).toEqual({
    nextAt: new Date(first + 96 * HOUR),
    reviewAt: new Date(first + 72 * HOUR),
    escalate: true,
  });
});

test("Paystack renewal verification binds original invoice, subscription, customer, plan, amount and mode", () => {
  const expected = {
    merchantRef: "123456",
    environment: "test" as const,
    apiVersion: "2026-12-20",
    invoiceCode: "INV_synthetic_1",
    subscriptionCode: "SUB_synthetic_1",
    customerCode: "CUS_synthetic_1",
    planCode: "PLN_synthetic_1",
    amount: createCanonicalMoney(500_000n, "NGN"),
  };

  const baseObs: Observation = {
    schemaVersion: 1,
    provider: "paystack",
    merchantRef: expected.merchantRef,
    environment: "test",
    apiVersion: expected.apiVersion,
    reference: "rqx-pay-0123456789abcdef0123456789abcdef",
    source: "verified_webhook",
    observedAt: T1 + 5000,
    effectiveAt: T1,
    ids: {
      subscription: expected.subscriptionCode,
      invoice: expected.invoiceCode,
      customer: expected.customerCode,
      plan: expected.planCode,
      transaction: "9007199254740993",
    },
    resource: "subscription",
    outcome: "rejected",
    nextAction: "none",
    reason: "declined",
    webhookVersion: "paystack-signature-v1",
    billingPeriod: { start: T0, end: T1 },
  };

  const failed = verifyPaystackRenewalEvidence(
    {
      kind: "renewal",
      evidence: baseObs,
      invoiceId: expected.invoiceCode,
      subscriptionId: expected.subscriptionCode,
      collection: "failed",
    },
    expected,
  );
  expect(failed).toMatchObject({ kind: "failed", invoiceCode: expected.invoiceCode, subscriptionCode: expected.subscriptionCode });

  const paid = verifyPaystackRenewalEvidence(
    {
      kind: "payment",
      evidence: {
        ...baseObs,
        source: "api_read",
        resource: "payment",
        outcome: "verified_success",
        nextAction: "none",
        reason: "confirmed",
        amount: expected.amount,
        ids: { ...baseObs.ids, payment: "9007199254740993", charge: "9007199254740993" },
      },
    },
    expected,
  );
  expect(paid).toMatchObject({
    kind: "paid",
    invoiceCode: expected.invoiceCode,
    subscriptionCode: expected.subscriptionCode,
    captureId: "9007199254740993",
  });

  // Wrong invoice, subscription, customer, plan or amount must fail closed.
  expect(() =>
    verifyPaystackRenewalEvidence(
      {
        kind: "renewal",
        evidence: { ...baseObs, ids: { ...baseObs.ids, invoice: "INV_other" } },
        invoiceId: "INV_other",
        subscriptionId: expected.subscriptionCode,
        collection: "failed",
      },
      expected,
    ),
  ).toThrow();
  expect(() =>
    verifyPaystackRenewalEvidence(
      {
        kind: "renewal",
        evidence: { ...baseObs, ids: { ...baseObs.ids, subscription: "SUB_other" } },
        invoiceId: expected.invoiceCode,
        subscriptionId: "SUB_other",
        collection: "failed",
      },
      expected,
    ),
  ).toThrow();
  expect(() =>
    verifyPaystackRenewalEvidence(
      {
        kind: "payment",
        evidence: {
          ...baseObs,
          source: "api_read",
          resource: "payment",
          outcome: "verified_success",
          nextAction: "none",
          reason: "confirmed",
          amount: createCanonicalMoney(499_999n, "NGN"),
        },
      },
      expected,
    ),
  ).toThrow();
  expect(() =>
    verifyPaystackRenewalEvidence(
      {
        kind: "renewal",
        evidence: { ...baseObs, environment: "live" },
        invoiceId: expected.invoiceCode,
        subscriptionId: expected.subscriptionCode,
        collection: "failed",
      },
      expected,
    ),
  ).toThrow();
});

test("Paystack cancellation tokens use vault cancellation-token purpose and reject tampered context", async () => {
  const key = randomBytes(32);
  const salt = randomBytes(32);
  const vault = parseEncryptionKeys({ ENCRYPTION_KEYS: `1:${key.toString("base64")}` });
  const burned = new Set<string>();
  const authority: VaultAuthority = {
    masterStatus: (v) => (v === 1 ? "active" : "unknown"),
    async reserveNonce(fp, nonce) {
      const k = `${fp}:${nonce.toString("hex")}`;
      if (burned.has(k)) return false;
      burned.add(k);
      return true;
    },
    allowsSecret: (ctx) => ctx.purpose === "cancellation-token" && ctx.provider === "paystack",
  };
  const scope = {
    app: "rooqx-test",
    projectId: id(),
    environment: "test" as const,
    accountId: id(),
    merchantRef: "123456",
    subscriptionId: id(),
    credentialVersion: 1,
  };
  const token = "synth_cancel_token_do_not_leak";
  const sealed = await protectCancellationToken(vault, salt, scope, token, authority);
  expect(sealed.ciphertext.toString("utf8")).not.toContain(token);
  let consumed = "";
  useCancellationToken(vault, salt, scope, sealed, authority, (plain) => {
    consumed = plain;
  });
  expect(consumed).toBe(token);
  expect(() =>
    useCancellationToken(vault, salt, { ...scope, subscriptionId: id() }, sealed, authority, () => {}),
  ).toThrow();
});
