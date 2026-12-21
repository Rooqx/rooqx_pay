import { createHash } from "node:crypto";
import { RooqxError } from "../../foundation/errors";
import { assertPositivePrincipalMinor, isSupportedCurrency } from "../../foundation/money";
import { assertUuidV7 } from "../../infra/database/uuid";
import { invalid, snapshotDate, validateTerms } from "../checkout/orders";
import type { Environment } from "../../types";

/** Approved immutable local terms and a lossless provider plan identity. */
export interface PlanTerms {
  readonly projectId: string;
  readonly environment: Environment;
  readonly accountId: string;
  readonly providerPlanId: string;
  readonly planKey: string;
  readonly revision: number;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly interval: string;
  readonly productRevision: string | number;
  readonly features: string[];
}

/** Keep opaque provider identities byte-for-byte; numeric IDs must arrive as strings. */
export function opaqueIdentity(value: string): string {
  if (typeof value !== "string" || !value.length || value.length > 512 || value.includes("\0") ||
      Buffer.from(value, "utf8").toString("utf8") !== value) invalid();
  return value;
}

/** Snapshot a feature set with the existing approved-order canonicalization and exact money rules. */
export function snapshotPlan(input: PlanTerms) {
  const {projectId, environment, accountId, providerPlanId, planKey, revision, amountMinor,
    currency, interval, productRevision, features} = input;
  assertUuidV7(projectId);
  assertUuidV7(accountId);
  if (environment !== "test" && environment !== "live") invalid();
  opaqueIdentity(providerPlanId);
  if (!Number.isInteger(revision) || revision <= 0 || revision > 2147483647 ||
      typeof planKey !== "string" || typeof productRevision !== "string" && typeof productRevision !== "number" ||
      !["day", "week", "month", "year"].includes(interval) || !Array.isArray(features)) invalid();
  assertPositivePrincipalMinor(amountMinor);
  if (!isSupportedCurrency(currency)) invalid();
  // Validate before sorting so malformed elements cannot be coerced by Array.sort().
  const supplied = validateTerms({mode: "subscription", amountMinor, currency,
    terms: {planKey, planRevision: revision, productRevision, billingInterval: interval, features}});
  const validated = JSON.parse(supplied.json) as {features: string[]};
  const sorted = validated.features.sort();
  const canonical = validateTerms({mode: "subscription", amountMinor, currency,
    terms: {planKey, planRevision: revision, productRevision, billingInterval: interval, features: sorted}});
  // Migration 001 has no product_revision column. Version the JSON document in features
  // rather than losing that term or changing protected bootstrap history.
  const featureDocument = JSON.stringify({version: 1, productRevision, features: sorted});
  const hash = createHash("sha256").update(JSON.stringify([1, projectId, environment, accountId,
    providerPlanId, canonical.hash])).digest("hex");
  return {projectId, environment, accountId, providerPlanId, planKey, revision, amountMinor,
    currency, interval, productRevision, features: sorted, featureDocument, hash};
}

/** Call before any provider operation; automatic immediate/prorated changes are unsupported. */
export function assertPeriodBoundaryChange(policy: string): void {
  if (policy !== "period_boundary") throw new RooqxError("UNSUPPORTED_CAPABILITY");
}

/** Preserve actual provider UTC instants, never derive an end by adding calendar months. */
export function snapshotPeriod(start: Date, end: Date): {start: Date; end: Date} {
  const period = {start: snapshotDate(start), end: snapshotDate(end)};
  if (period.start.getTime() >= period.end.getTime()) invalid();
  return period;
}
