import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { sql } from "kysely";
import { readPlanRevision, type PlanRevision } from "../../domain/subscriptions/plans";
import { opaqueIdentity, snapshotPlan, type PlanTerms } from "../../domain/subscriptions/terms";
import { assertNonNegativeStorageMinor, isSupportedCurrency } from "../../foundation/money";
import { type DatabaseClient } from "../../infra/database/client";
import { type DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { assertUuidV7 } from "../../infra/database/uuid";
import { sameBinding, type MerchantBinding } from "../../infra/vault/eligibility";

/** The only input admitted from a command. Neither scope nor authority comes from this data. */
export interface ComparePlanRequest {
  readonly planKey: string;
  readonly revisionId: string;
}

/** Installed server identity; the host must authenticate the operator independently. */
export interface PlanComparisonScope extends Readonly<MerchantBinding> {
  readonly installationId: string;
  readonly operatorId: string;
}

/** Current approval from the trusted host, not a CLI flag or a cached boolean. */
export interface PlanComparisonApproval extends ComparePlanRequest {
  readonly scope: PlanComparisonScope;
  readonly approvalId: string;
  // Changes when the approved read capability, credential eligibility or authorization changes.
  readonly eligibilityVersion: string;
  readonly expiresAtMs: number;
  readonly terms: PlanTerms;
}

/** A fresh read targets exactly one installed account and opaque provider resource. */
export interface PlanReadTarget extends ComparePlanRequest {
  readonly scope: PlanComparisonScope;
  readonly eligibilityVersion: string;
  readonly providerPlanId: string;
  readonly readNonce: string;
}
type EvidenceIdentity = PlanReadTarget & {
  readonly resource: "plan";
  readonly observedAtMs: number;
};

/**
 * Only an independently qualified, read-only provider reader may produce this evidence.
 * A found result means one unambiguous resource; absence requires authoritative scoped evidence,
 * never a timeout, generic 404, partial list or an unsupported adapter response.
 */
export type PlanReadEvidence =
  | (EvidenceIdentity & { readonly status: "found"; readonly amountMinor: bigint;
      readonly currency: string; readonly interval: string; readonly intervalCount: number;
      readonly active: boolean })
  | (EvidenceIdentity & { readonly status: "absent"; readonly authoritative: true })
  | { readonly status: "unavailable" };

/**
 * Server-only installation dependency. The host must resolve live approval and reader eligibility on
 * every authorize call; no implementation or provider adapter is qualified by this internal type.
 * The database must be the installed scoped runtime client. No write capability is supplied to the reader.
 */
export interface PlanComparisonContext {
  readonly scope: PlanComparisonScope;
  readonly database: DatabaseClient<DatabaseSchema>;
  readonly authorize: (scope: PlanComparisonScope, request: ComparePlanRequest) =>
    Promise<PlanComparisonApproval | null>;
  readonly readQualifiedPlan?: ((target: PlanReadTarget) => Promise<PlanReadEvidence>) | undefined;
}

export type PlanDifference = "amountMinor" | "currency" | "interval" | "intervalCount" |
  "active" | "productRevision" | "features";
export type PlanComparisonResult =
  | { readonly status: "in_sync"; readonly differences: readonly [] }
  | { readonly status: "drift"; readonly differences: readonly PlanDifference[] }
  | { readonly status: "missing"; readonly differences: readonly []; readonly reason: "remote_absent" }
  | { readonly status: "unavailable"; readonly differences: readonly []; readonly reason:
      "invalid_request" | "not_authorized" | "reader_unavailable" | "local_unavailable" |
      "identity_conflict" | "evidence_unavailable" };

type UnavailableReason = Extract<PlanComparisonResult, {status: "unavailable"}>["reason"];
const unavailable = (reason: UnavailableReason): PlanComparisonResult => ({status: "unavailable", differences: [], reason});
const scopeKeys = ["installationId", "operatorId", "projectId", "environment", "accountId", "provider", "merchantRef"] as const;
const requestKeys = ["planKey", "revisionId"] as const;
const approvalKeys = [...requestKeys, "scope", "approvalId", "eligibilityVersion", "expiresAtMs", "terms"] as const;
const termKeys = ["projectId", "environment", "accountId", "providerPlanId", "planKey", "revision", "amountMinor",
  "currency", "interval", "productRevision", "features"] as const;
const evidenceKeys = [...requestKeys, "scope", "eligibilityVersion", "providerPlanId", "readNonce",
  "resource", "observedAtMs", "status"] as const;
const maxReadAgeMs = 60_000;

/** Read exact own data only. Reject proxies, getters, extra fields and inherited authority. */
function exactObject(value: unknown, keys: readonly string[]): boolean {
  if (typeof value !== "object" || value === null || types.isProxy(value) ||
      Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null ||
      Object.getOwnPropertySymbols(value).length !== 0) return false;
  const names = Object.getOwnPropertyNames(value);
  return names.length === keys.length && keys.every(key => {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return desc !== undefined && "value" in desc && desc.enumerable;
  });
}

function validKey(key: unknown): key is string {
  return typeof key === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(key);
}

export function snapshotComparisonRequest(raw: unknown): ComparePlanRequest {
  if (!exactObject(raw, requestKeys)) throw new Error("invalid");
  const value = raw as ComparePlanRequest;
  if (!validKey(value.planKey)) throw new Error("invalid");
  assertUuidV7(value.revisionId);
  return Object.freeze({planKey: value.planKey, revisionId: value.revisionId});
}

function scopeSnapshot(value: PlanComparisonScope): PlanComparisonScope {
  if (!exactObject(value, scopeKeys)) throw new Error("invalid");
  assertUuidV7(value.projectId);
  assertUuidV7(value.accountId);
  if (!validKey(value.installationId) || !validKey(value.operatorId) ||
      !["test", "live"].includes(value.environment) ||
      !["stripe", "paystack", "flutterwave"].includes(value.provider)) throw new Error("invalid");
  opaqueIdentity(value.merchantRef);
  return Object.freeze({...value});
}

function sameScope(a: PlanComparisonScope, b: PlanComparisonScope): boolean {
  return sameBinding(a, b) && a.installationId === b.installationId && a.operatorId === b.operatorId;
}

function sameRequest(a: ComparePlanRequest, b: ComparePlanRequest): boolean {
  return a.planKey === b.planKey && a.revisionId === b.revisionId;
}

type TermsSnapshot = ReturnType<typeof snapshotPlan>;
type InstalledSnapshot = PlanRevision & {readonly accountVerifiedAtExact: string};
type ApprovedSnapshot = {readonly approvalId: string; readonly eligibilityVersion: string;
  readonly expiresAtMs: number; readonly terms: TermsSnapshot};

function approvalSnapshot(value: PlanComparisonApproval | null, scope: PlanComparisonScope,
  request: ComparePlanRequest): ApprovedSnapshot {
  if (!value || !exactObject(value, approvalKeys) || !sameRequest(value, request) ||
      !sameScope(scopeSnapshot(value.scope), scope) || !validKey(value.approvalId) ||
      !validKey(value.eligibilityVersion) || !Number.isSafeInteger(value.expiresAtMs) ||
      value.expiresAtMs <= Date.now() || !exactObject(value.terms, termKeys)) throw new Error("invalid");
  const terms = snapshotPlan(value.terms);
  if (terms.projectId !== scope.projectId || terms.environment !== scope.environment ||
      terms.accountId !== scope.accountId || terms.planKey !== request.planKey) throw new Error("invalid");
  return {approvalId: value.approvalId, eligibilityVersion: value.eligibilityVersion,
    expiresAtMs: value.expiresAtMs, terms};
}

function sameApproval(a: ApprovedSnapshot, b: ApprovedSnapshot): boolean {
  return a.approvalId === b.approvalId && a.eligibilityVersion === b.eligibilityVersion &&
    a.expiresAtMs === b.expiresAtMs && a.terms.hash === b.terms.hash;
}

/** Release each read-only transaction and its connection before invoking any host or provider callback. */
async function readInstalledPlan(database: DatabaseClient<DatabaseSchema>, scope: PlanComparisonScope,
  request: ComparePlanRequest): Promise<InstalledSnapshot | undefined> {
  try {
    const result = await runTransaction(database, {maxRetries: 0}, async tx => {
      // The database itself enforces read-only access, even if a future helper accidentally writes.
      await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.execute(tx.db);
      await sql`SET LOCAL statement_timeout = '5s'`.execute(tx.db);
      await sql`SET LOCAL lock_timeout = '2s'`.execute(tx.db);
      // Check the timestamp in PostgreSQL and preserve its full precision across
      // the independent reader. A Date round-trip can hide a changed verification
      // within the same millisecond (and must not qualify an unchanged binding).
      const account = await tx.db.selectFrom("merchant_provider_accounts").select(["provider", "merchant_ref",
        "disabled_at"]).select(sql<string>`verified_at::text`.as("verified_at_exact"))
        .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
        .where("id", "=", scope.accountId).where("verified_at", "<=", sql<Date>`clock_timestamp()`)
        .where(sql<boolean>`pg_catalog.isfinite(verified_at)`).executeTakeFirst();
      if (!account || account.provider !== scope.provider || account.merchant_ref !== scope.merchantRef ||
          typeof account.verified_at_exact !== "string" || !account.verified_at_exact ||
          account.verified_at_exact.length > 128 || account.disabled_at !== null) return undefined;
      const accountVerifiedAtExact = account.verified_at_exact;
      const revision = await readPlanRevision(tx, scope, scope.accountId, request.planKey, request.revisionId);
      // readPlanRevision already validates the immutable hash; independently snapshot its terms as well.
      const terms = snapshotPlan(revision);
      if (revision.id !== request.revisionId || terms.hash !== revision.hash ||
          terms.projectId !== scope.projectId || terms.environment !== scope.environment ||
          terms.accountId !== scope.accountId || terms.planKey !== request.planKey) return undefined;
      return {...terms, id: revision.id, accountVerifiedAtExact};
    });
    // A failed release is not a sufficient guarantee that the provider read is outside the transaction.
    return result.status === "committed" && !result.cleanupFailed ? result.value : undefined;
  } catch {
    // The existing helper's validation error can also mean corrupt terms, not an absent row.
    return undefined;
  }
}

function localDifferences(approved: TermsSnapshot, stored: TermsSnapshot): PlanDifference[] {
  const fields: PlanDifference[] = [];
  if (approved.amountMinor !== stored.amountMinor) fields.push("amountMinor");
  if (approved.currency !== stored.currency) fields.push("currency");
  if (approved.interval !== stored.interval) fields.push("interval");
  if (approved.productRevision !== stored.productRevision) fields.push("productRevision");
  if (JSON.stringify(approved.features) !== JSON.stringify(stored.features)) fields.push("features");
  return fields;
}

function interpretEvidence(raw: PlanReadEvidence, target: PlanReadTarget, terms: TermsSnapshot,
  startedAt: number, finishedAt: number): PlanComparisonResult {
  if (typeof raw !== "object" || raw === null || types.isProxy(raw)) return unavailable("evidence_unavailable");
  const statusDesc = Object.getOwnPropertyDescriptor(raw, "status");
  const status = statusDesc && "value" in statusDesc ? statusDesc.value : undefined;
  if (status === "found" && !exactObject(raw, [...evidenceKeys, "amountMinor", "currency", "interval", "intervalCount", "active"]) ||
      status === "absent" && !exactObject(raw, [...evidenceKeys, "authoritative"]) ||
      status !== "found" && status !== "absent") return unavailable("evidence_unavailable");
  const evidence = raw as Exclude<PlanReadEvidence, {status: "unavailable"}>;
  if (!sameScope(scopeSnapshot(evidence.scope), target.scope) || !sameRequest(evidence, target) ||
      evidence.resource !== "plan" || evidence.providerPlanId !== target.providerPlanId ||
      evidence.eligibilityVersion !== target.eligibilityVersion || evidence.readNonce !== target.readNonce)
    return unavailable("identity_conflict");
  if (!Number.isSafeInteger(evidence.observedAtMs) || evidence.observedAtMs < startedAt ||
      evidence.observedAtMs > finishedAt || finishedAt - startedAt > maxReadAgeMs)
    return unavailable("evidence_unavailable");
  if (evidence.status === "absent") return evidence.authoritative === true
    ? {status: "missing", differences: [], reason: "remote_absent"} : unavailable("evidence_unavailable");
  assertNonNegativeStorageMinor(evidence.amountMinor);
  if (!isSupportedCurrency(evidence.currency) || !["day", "week", "month", "year"].includes(evidence.interval) ||
      !Number.isSafeInteger(evidence.intervalCount) || evidence.intervalCount < 1 ||
      typeof evidence.active !== "boolean") return unavailable("evidence_unavailable");
  const differences: PlanDifference[] = [];
  if (evidence.amountMinor !== terms.amountMinor) differences.push("amountMinor");
  if (evidence.currency !== terms.currency) differences.push("currency");
  if (evidence.interval !== terms.interval) differences.push("interval");
  // Stored approved intervals express exactly one unit; there is no approved multiplier column.
  if (evidence.intervalCount !== 1) differences.push("intervalCount");
  if (!evidence.active) differences.push("active");
  // Product revision and features are local terms. Never infer them from unqualified provider metadata.
  return differences.length ? {status: "drift", differences} : {status: "in_sync", differences: []};
}

/**
 * Compare one approved immutable revision, without writes, secrets, provider synchronization or
 * fallback to a different revision. Safe results never echo identities, amounts or raw exceptions.
 */
export async function comparePlan(context: PlanComparisonContext, input: unknown): Promise<PlanComparisonResult> {
  let request: ComparePlanRequest;
  try { request = snapshotComparisonRequest(input); } catch { return unavailable("invalid_request"); }
  let scope: PlanComparisonScope, approve: PlanComparisonContext["authorize"],
    reader: PlanComparisonContext["readQualifiedPlan"], database: PlanComparisonContext["database"];
  try {
    scope = scopeSnapshot(context.scope);
    ({authorize: approve, readQualifiedPlan: reader, database} = context);
    if (typeof approve !== "function") return unavailable("not_authorized");
  } catch { return unavailable("not_authorized"); }
  const authorized = async (): Promise<ApprovedSnapshot | undefined> => {
    try {
      if (!sameScope(scopeSnapshot(context.scope), scope) || context.authorize !== approve ||
          context.database !== database || context.readQualifiedPlan !== reader) return undefined;
      const current = approvalSnapshot(await approve(scope, request), scope, request);
      // Recheck the pinned installation after asynchronous authorization as well.
      if (!sameScope(scopeSnapshot(context.scope), scope) || context.authorize !== approve ||
          context.database !== database || context.readQualifiedPlan !== reader) return undefined;
      return current;
    } catch { return undefined; }
  };
  const initial = await authorized();
  if (!initial) return unavailable("not_authorized");
  if (typeof reader !== "function") return unavailable("reader_unavailable");
  const stillAuthorized = async () => {
    const current = await authorized();
    return current !== undefined && sameApproval(initial, current);
  };

  const stored = await readInstalledPlan(database, scope, request);
  if (!await stillAuthorized()) return unavailable("not_authorized");
  if (!stored) return unavailable("local_unavailable");
  if (stored.revision !== initial.terms.revision || stored.providerPlanId !== initial.terms.providerPlanId)
    return unavailable("identity_conflict");
  const local = localDifferences(initial.terms, stored);
  if (local.length) return {status: "drift", differences: local};

  const target: PlanReadTarget = Object.freeze({...request, scope, eligibilityVersion: initial.eligibilityVersion,
    providerPlanId: stored.providerPlanId, readNonce: randomUUID()});
  const startedAt = Date.now();
  const startedMonotonic = performance.now();
  let result: PlanComparisonResult;
  try {
    const evidence = await reader(target);
    // Interpret immediately so mutable evidence cannot change while subsequent authorization awaits.
    result = interpretEvidence(evidence, target, stored, startedAt, Date.now());
  } catch { result = unavailable("evidence_unavailable"); }
  if (!await stillAuthorized()) return unavailable("not_authorized");
  // Re-read the same immutable row and account after provider I/O, not the latest or an unrelated account.
  const after = await readInstalledPlan(database, scope, request);
  if (!await stillAuthorized()) return unavailable("not_authorized");
  if (!after || after.hash !== stored.hash || after.accountVerifiedAtExact !== stored.accountVerifiedAtExact)
    return unavailable("local_unavailable");
  // A local wall clock is not an independent authority. Use monotonic time as
  // an additional rejection fence, not to make otherwise stale evidence valid.
  const finishedAt = Date.now(), elapsed = performance.now() - startedMonotonic;
  if (finishedAt < startedAt || finishedAt - startedAt > maxReadAgeMs ||
      !Number.isFinite(elapsed) || elapsed < 0 || elapsed > maxReadAgeMs) return unavailable("evidence_unavailable");
  return result;
}
