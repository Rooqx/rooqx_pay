import { types } from "node:util";
import { validateTerms } from "../../domain/checkout/orders";
import { opaqueIdentity } from "../../domain/subscriptions/terms";
import { RooqxError } from "../../foundation/errors";
import { assertUuidV7 } from "../../infra/database/uuid";
import { sameBinding, type MerchantBinding } from "../../infra/vault/eligibility";
import { hashIntent, type CommandIntent } from "../idempotency/intent";
import type { CommandRequest } from "../idempotency/commands";

/** The untrusted request selects a plan and an opaque approval, never financial terms or authority. */
export interface PlanReservationRequest {
  readonly planKey: string;
  readonly approvalRef: string;
}

/** Trusted installed identity, including the authenticated actor (not an input field). */
export interface PlanReservationScope extends Readonly<MerchantBinding> {
  readonly installationId: string;
  readonly operatorId: string;
}

/** No provider plan ID exists yet. Versions are numbers; predecessor IDs are exact row UUIDs. */
export interface NewPlanTerms {
  readonly planKey: string;
  readonly revision: number;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly interval: string;
  readonly productRevision: string | number;
  readonly features: readonly string[];
}
export interface PlanPredecessor {
  readonly revisionId: string;
  readonly revision: number;
}

/** Current server approval. Null predecessor means explicit first version, not unknown. */
export interface PlanReservationApproval extends PlanReservationRequest {
  readonly scope: PlanReservationScope;
  readonly approvalVersion: string;
  readonly expiresAtMs: number;
  readonly predecessor: PlanPredecessor | null;
  readonly terms: NewPlanTerms;
}

function invalid(): never { throw new RooqxError("VALIDATION_ERROR"); }
const key = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);
const version = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 2147483647;

/** Reject proxies before any reflective operation; only exact enumerable own data is accepted. */
export function exactReservationObject(value: unknown, keys: readonly string[]): boolean {
  if (typeof value !== "object" || value === null || types.isProxy(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
      Object.getOwnPropertySymbols(value).length !== 0) return false;
  return Object.getOwnPropertyNames(value).length === keys.length && keys.every(name => {
    const d = Object.getOwnPropertyDescriptor(value, name);
    return d !== undefined && "value" in d && d.enumerable;
  });
}

export function snapshotReservationRequest(raw: unknown): PlanReservationRequest {
  if (!exactReservationObject(raw, ["planKey", "approvalRef"])) invalid();
  const r = raw as PlanReservationRequest;
  if (!key(r.planKey) || !key(r.approvalRef)) invalid();
  return Object.freeze({planKey: r.planKey, approvalRef: r.approvalRef});
}

export function snapshotReservationScope(raw: unknown): PlanReservationScope {
  if (!exactReservationObject(raw, ["installationId", "operatorId", "projectId", "environment", "accountId",
    "provider", "merchantRef"])) invalid();
  const scope = raw as PlanReservationScope;
  assertUuidV7(scope.projectId);
  assertUuidV7(scope.accountId);
  if (!key(scope.installationId) || !key(scope.operatorId) ||
      (scope.environment !== "test" && scope.environment !== "live") ||
      (scope.provider !== "stripe" && scope.provider !== "paystack" && scope.provider !== "flutterwave")) invalid();
  opaqueIdentity(scope.merchantRef);
  return Object.freeze({...scope});
}

/** Copy before validation/sorting; no attacker-controlled iteration, accessor or mutation. */
function featureSnapshot(value: unknown): string[] {
  if (typeof value !== "object" || value === null || types.isProxy(value) || !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype || value.length > 200 ||
      Object.getOwnPropertySymbols(value).length !== 0 || Object.getOwnPropertyNames(value).length !== value.length + 1) invalid();
  const copy: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !("value" in d) || !d.enumerable || typeof d.value !== "string") invalid();
    copy.push(d.value);
  }
  return copy;
}

/** Use the existing approved subscription validator, without inventing a future remote identity. */
function termsSnapshot(raw: unknown, planKey: string): NewPlanTerms {
  if (!exactReservationObject(raw, ["planKey", "revision", "amountMinor", "currency", "interval",
    "productRevision", "features"])) invalid();
  const t = raw as NewPlanTerms;
  if (t.planKey !== planKey || !version(t.revision) || typeof t.amountMinor !== "bigint" ||
      typeof t.currency !== "string" || typeof t.interval !== "string" ||
      (typeof t.productRevision !== "string" && typeof t.productRevision !== "number")) invalid();
  const features = featureSnapshot(t.features);
  // Validate before sorting. The validator checks positive bounded minor units, currency,
  // interval, product revision, canonical key and duplicate features.
  validateTerms({mode: "subscription", amountMinor: t.amountMinor, currency: t.currency,
    terms: {planKey, planRevision: t.revision, productRevision: t.productRevision,
      billingInterval: t.interval, features}});
  return Object.freeze({...t, features: Object.freeze(features.sort())});
}

export function snapshotReservationApproval(raw: unknown, scope: PlanReservationScope,
  request: PlanReservationRequest): PlanReservationApproval {
  if (!exactReservationObject(raw, ["planKey", "approvalRef", "scope", "approvalVersion", "expiresAtMs",
    "predecessor", "terms"])) invalid();
  const a = raw as PlanReservationApproval;
  const bound = snapshotReservationScope(a.scope);
  if (a.planKey !== request.planKey || a.approvalRef !== request.approvalRef ||
      !sameBinding(bound, scope) || bound.installationId !== scope.installationId ||
      bound.operatorId !== scope.operatorId || !key(a.approvalVersion) ||
      !Number.isSafeInteger(a.expiresAtMs) || a.expiresAtMs <= 0) invalid();
  let predecessor: PlanPredecessor | null = null;
  if (a.predecessor !== null) {
    if (!exactReservationObject(a.predecessor, ["revisionId", "revision"]) || !version(a.predecessor.revision)) invalid();
    predecessor = Object.freeze({revisionId: assertUuidV7(a.predecessor.revisionId), revision: a.predecessor.revision});
  }
  return Object.freeze({planKey: request.planKey, approvalRef: request.approvalRef,
    scope: bound, approvalVersion: a.approvalVersion, expiresAtMs: a.expiresAtMs,
    predecessor, terms: termsSnapshot(a.terms, request.planKey)});
}

export const PLAN_RESERVATION_KIND = "plan.reserve.v1";

/** Natural identity is the scoped account + key + proposed revision, not the actor or quote.
 * A versioned digest bounds even the maximum-length plan key without ambiguous separators.
 */
export function planReservationCommand(a: PlanReservationApproval): CommandRequest {
  const t = a.terms, s = a.scope;
  const derived = "plan-v1:" + hashIntent({terms: {version: 1, planKey: t.planKey, revision: t.revision}});
  const intent: CommandIntent = {terms: {version: 1, installationId: s.installationId, projectId: s.projectId,
    environment: s.environment, accountId: s.accountId, provider: s.provider, merchantRef: s.merchantRef,
    planKey: t.planKey, revision: t.revision, predecessor: a.predecessor,
    amountMinor: t.amountMinor.toString(), currency: t.currency, interval: t.interval,
    productRevision: t.productRevision, features: t.features}};
  return {projectId: s.projectId, environment: s.environment, ownerScope: s.accountId,
    operationKind: PLAN_RESERVATION_KIND, keys: {derived}, intent};
}

/** Reauthorization must still be the same current approval, not merely the same business digest. */
export function sameReservationApproval(a: PlanReservationApproval, b: PlanReservationApproval): boolean {
  return a.approvalRef === b.approvalRef && a.approvalVersion === b.approvalVersion &&
    a.expiresAtMs === b.expiresAtMs && a.scope.operatorId === b.scope.operatorId &&
    hashIntent(planReservationCommand(a).intent) === hashIntent(planReservationCommand(b).intent);
}
