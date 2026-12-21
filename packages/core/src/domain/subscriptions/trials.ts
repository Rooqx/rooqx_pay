import type { Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { SubscriptionsTable } from "../../infra/database/schema";
import { correlateObservation, type BillingFact, type Observation } from "../../infra/providers/contract";
import { STRIPE_API_VERSION } from "../../infra/providers/stripe";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { invalid, lockCheckout, lockCustomer, scopeColumns, snapshotDate, snapshotSessionScope, validateStoredRevision,
  type CheckoutTx, type SessionScope } from "../checkout/orders";
import { requireMatchingTerms } from "./billing";
import { readPlanRevision } from "./plans";
import { opaqueIdentity } from "./terms";
import { lockTrialCommand, lockTrialSubscription, lockTrialProviderIdentity, recordTrialEvent, trialCommand, trialConflict, type TrialCommand } from "./trial-records";

type StripeTrial = Extract<BillingFact, {kind: "trial"}>;

/** Trusted configured UTC duration, or exactly one explicit duration or end. */
export type TrialDuration = {days: number; end?: never} | {end: Date; days?: never};

/** Approved trial intent. For card-first, the original checkout must already be verified by lookup. */
export type TrialStart = TrialCommand & {
  accountId: string;
  planKey: string;
  planRevisionId: string;
} & (
  | {kind: "cardless"; duration?: TrialDuration; configuredDays?: number}
  | {kind: "card-first"; end: Date; session: SessionScope; attemptId: string;
      /** A scoped Checkout Session lookup that associates the remote subscription with this attempt. */
      checkout: Observation; itemId: string}
);

function snapshotDuration(duration: TrialDuration | undefined, configuredDays: number | undefined) {
  if (duration?.days !== undefined && duration.end !== undefined) invalid();
  if (duration?.end !== undefined) return {end: snapshotDate(duration.end).getTime()};
  const days = duration === undefined ? configuredDays : duration.days;
  if (typeof days !== "number" || !Number.isSafeInteger(days) || days <= 0 || !Number.isSafeInteger(days * 86400_000)) invalid();
  return {days};
}

/** Read the trusted Stripe account and its customer link inside the already-locked customer scope. */
export async function stripeTrialBinding(tx: CheckoutTx, owner: TrialCommand["owner"], accountId: string) {
  const account = await tx.db.selectFrom("merchant_provider_accounts").selectAll()
    .where("project_id", "=", owner.projectId).where("environment", "=", owner.environment)
    .where("id", "=", accountId).executeTakeFirst();
  if (!account || account.provider !== "stripe" || account.verified_at === null) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  const customer = await tx.db.selectFrom("customer_provider_links").select("remote_id")
    .where("project_id", "=", owner.projectId).where("environment", "=", owner.environment)
    .where("customer_id", "=", owner.customerId).where("account_id", "=", accountId).executeTakeFirst();
  if (!customer) invalid();
  return {merchantRef: account.merchant_ref, environment: owner.environment, provider: "stripe" as const,
    apiVersion: STRIPE_API_VERSION, customer: customer.remote_id, enabled: account.disabled_at === null};
}

/** Match authoritative adapter output to the exact original Stripe resource and expected terms. */
export function verifiedTrial(fact: StripeTrial, expected: Omit<Awaited<ReturnType<typeof stripeTrialBinding>>, "enabled"> & {
  reference: string; subscription: string; item: string; plan: string; planRevision: string; end: Date
}) {
  const {evidence} = fact;
  const checked = correlateObservation(evidence, {...expected, resource: "subscription",
    ids: {customer: expected.customer, subscription: expected.subscription, item: expected.item, plan: expected.plan}});
  if (fact.kind !== "trial" || checked.source !== "api_read" || checked.outcome !== "verified_success" ||
      fact.customerId !== expected.customer || fact.subscriptionId !== expected.subscription || fact.itemId !== expected.item ||
      fact.planRevision !== expected.planRevision || fact.trialEnd !== expected.end.getTime() ||
      fact.trialEnd <= checked.observedAt || checked.billingPeriod?.end !== fact.trialEnd ||
      checked.billingPeriod.start >= fact.trialEnd) invalid();
  return checked;
}

/** Reserve one plan trial for an authorized customer. Card-first stays incomplete pending authoritative confirmation. */
export async function startTrial(tx: CheckoutTx, request: TrialStart): Promise<string> {
  const input = trialCommand(request);
  const {owner} = input;
  const {accountId, planKey, planRevisionId, kind} = request;
  assertUuidV7(accountId);
  assertUuidV7(planRevisionId);
  opaqueIdentity(planKey);
  const native = kind === "card-first" ? {session: snapshotSessionScope(request.session),
    attemptId: request.attemptId, checkout: {...request.checkout, ids: {...request.checkout.ids}}, itemId: opaqueIdentity(request.itemId)} : null;
  if (native && (native.session.customerId !== owner.customerId || native.session.projectId !== owner.projectId ||
      native.session.environment !== owner.environment)) invalid();
  const duration = kind === "cardless" ? snapshotDuration(request.duration, request.configuredDays) :
    {end: snapshotDate(request.end).getTime()};
  const command = await lockTrialCommand(tx, input, "trial.start", [kind, accountId, planKey, planRevisionId,
    duration, native ? [native.session.orderId, native.session.sessionId, native.attemptId, native.checkout.ids.subscription ?? null,
      native.itemId] : null]);
  await lockCustomer(tx, owner);
  if (command.state === "completed" && command.resource_id) return command.resource_id;
  const plan = await readPlanRevision(tx, owner, accountId, planKey, planRevisionId);
  let nativeTerms = null;
  if (native) {
    assertUuidV7(native.attemptId);
    const {order, session, revision} = await lockCheckout(tx, native.session);
    if (order.cancelled_at || order.hold_reason !== null || session.state === "cancelled" || session.state === "completed") invalid();
    requireMatchingTerms(plan, revision);
    const approvedDays = validateStoredRevision(revision).trialDays;
    if (typeof approvedDays !== "number" || approvedDays <= 0 || duration.end === undefined || duration.end % 1000 !== 0) invalid();
    const attempt = await tx.db.selectFrom("provider_transactions").selectAll()
      .where("id", "=", native.attemptId).where("session_id", "=", session.id).where("account_id", "=", accountId)
      .where("project_id", "=", owner.projectId).where("environment", "=", owner.environment)
      .where("customer_id", "=", owner.customerId).where("order_id", "=", order.id)
      .where("revision_id", "=", revision.id).forUpdate().executeTakeFirst();
    if (!attempt?.remote_session_id || !attempt.sent_at || attempt.request_hash !== revision.terms_hash) invalid();
    const binding = await stripeTrialBinding(tx, owner, accountId);
    const checkout = correlateObservation(native.checkout, {...binding, reference: attempt.reference, resource: "payment",
      ids: {session: attempt.remote_session_id, customer: binding.customer}});
    if (checkout.source !== "api_read" || checkout.outcome !== "pending" || !checkout.ids.subscription) invalid();
    nativeTerms = {session: {...native.session}, attemptId: attempt.id, remoteId: checkout.ids.subscription,
      reference: attempt.reference, itemId: native.itemId};
  }
  const existing = await tx.db.selectFrom("trial_claims").select("id")
    .where("project_id", "=", owner.projectId).where("environment", "=", owner.environment)
    .where("customer_id", "=", owner.customerId).where("plan_key", "=", planKey).executeTakeFirst();
  if (existing) trialConflict();
  if (nativeTerms) await lockTrialProviderIdentity(tx, owner, accountId, nativeTerms.remoteId);
  const now = await tx.readClockTimestamp();
  const end = new Date(duration.end ?? now.getTime() + duration.days! * 86400_000);
  if (!Number.isFinite(end.getTime()) || end <= now) invalid();
  const id = generateUuidV7();
  const terms = {version: 1, kind, accountId, planRevisionId, planKey, revision: plan.revision,
    productRevision: plan.productRevision, features: plan.features, interval: plan.interval,
    amountMinor: plan.amountMinor.toString(), currency: plan.currency, requested: duration,
    originalEnd: end.toISOString(), native: nativeTerms, destination: input.destination ?? null};
  const inserted = await tx.db.insertInto("subscriptions").values({id, ...scopeColumns(owner), plan_key: planKey,
    account_id: nativeTerms ? accountId : null, plan_revision_id: nativeTerms ? planRevisionId : null,
    remote_id: nativeTerms?.remoteId ?? null, trial_terms: JSON.stringify(terms),
    trial_start: nativeTerms ? null : now, trial_end: nativeTerms ? null : end,
    state: nativeTerms ? "incomplete" : "trialing", auto_renew: !!nativeTerms})
    .onConflict(c => c.doNothing()).returning("id").executeTakeFirst();
  if (!inserted) trialConflict();
  await tx.db.insertInto("trial_claims").values({id: generateUuidV7(), ...scopeColumns(owner), plan_key: planKey,
    subscription_id: id}).execute();
  if (!nativeTerms) {
    await recordTrialEvent(tx, owner, id, {key: "trial:started:" + id, kind: "trial_started", source: "local",
      at: now, correlationId: input.correlationId, destination: input.destination, facts: terms});
  }
  await tx.db.updateTable("idempotency_keys").set({state: "completed", resource_id: id}).where("id", "=", command.id).execute();
  return id;
}

/** Match only the versioned native terms saved by startTrial. Legacy or partial rows fail closed. */
export function readNativeTrial(value: unknown) {
  const terms = value as {version?: number; kind?: string; originalEnd?: string; destination?: string | null;
    native?: {session: SessionScope; remoteId: string; reference: string; itemId: string}} | null;
  if (terms?.version !== 1 || terms.kind !== "card-first" || !terms.native || !terms.originalEnd) invalid();
  return {...terms.native, originalEnd: snapshotDate(new Date(terms.originalEnd)), destination: terms.destination ?? undefined};
}

/** Verify a reserved native trial and atomically complete its original checkout without financial writes. */
export async function confirmCardFirstTrial(tx: CheckoutTx, request: {owner: TrialCommand["owner"]; subscriptionId: string;
  session: SessionScope; correlationId: string}, supplied: StripeTrial): Promise<string> {
  const owner = {...request.owner};
  const {subscriptionId, correlationId} = request;
  const scope = snapshotSessionScope(request.session);
  const fact = {...supplied, evidence: {...supplied.evidence, ids: {...supplied.evidence.ids},
    ...(supplied.evidence.billingPeriod ? {billingPeriod: {...supplied.evidence.billingPeriod}} : {})}};
  assertUuidV7(correlationId);
  if (scope.projectId !== owner.projectId || scope.environment !== owner.environment || scope.customerId !== owner.customerId) invalid();
  const {order, session, revision} = await lockCheckout(tx, scope);
  const sub = await lockTrialSubscription(tx, owner, subscriptionId);
  const terms = readNativeTrial(sub.trial_terms);
  if (terms.session.sessionId !== session.id || terms.session.orderId !== order.id || !sub.account_id || !sub.plan_revision_id ||
      sub.remote_id !== terms.remoteId) invalid();
  const plan = await readPlanRevision(tx, owner, sub.account_id, sub.plan_key, sub.plan_revision_id);
  requireMatchingTerms(plan, revision);
  const approvedDays = validateStoredRevision(revision).trialDays;
  const binding = await stripeTrialBinding(tx, owner, sub.account_id);
  const evidence = verifiedTrial(fact, {...binding, reference: terms.reference, subscription: terms.remoteId,
    item: terms.itemId, plan: plan.providerPlanId, planRevision: plan.id, end: terms.originalEnd});
  const eventKey = "trial:started:" + sub.id;
  const existing = await tx.db.selectFrom("subscription_events").select("id").where("subscription_id", "=", sub.id)
    .where("fact_key", "=", eventKey).executeTakeFirst();
  if (existing) return sub.id;
  const now = await tx.readClockTimestamp();
  const start = evidence.billingPeriod ? new Date(evidence.billingPeriod.start) : null;
  if (sub.state !== "incomplete" || order.cancelled_at || order.hold_reason !== null ||
      session.state === "cancelled" || session.state === "completed" || !start || start > now ||
      evidence.observedAt > now.getTime() || start.getTime() > evidence.observedAt ||
      evidence.billingPeriod?.end !== fact.trialEnd || now >= terms.originalEnd || start >= terms.originalEnd ||
      typeof approvedDays !== "number" || fact.trialEnd - start.getTime() > approvedDays * 86400_000) invalid();
  await tx.db.updateTable("subscriptions").set({state: "trialing", trial_start: start, trial_end: terms.originalEnd,
    next_reconcile_at: terms.originalEnd}).where("id", "=", sub.id).execute();
  await tx.db.updateTable("checkout_sessions").set({state: "completed", completed_at: now, closed_at: session.closed_at ?? now})
    .where("id", "=", session.id).execute();
  await recordTrialEvent(tx, owner, sub.id, {key: eventKey, kind: "trial_started", source: "lookup", at: now, correlationId,
    destination: terms.destination, facts: {planRevisionId: plan.id, start: start.toISOString(), end: terms.originalEnd.toISOString()}});
  return sub.id;
}

/** Resolves the single expected recurring provider item ID bound to this subscription, if known. */
export async function resolveExpectedItemId(
  tx: CheckoutTx,
  sub: Selectable<SubscriptionsTable>,
): Promise<string | undefined> {
  const terms = sub.trial_terms;
  if (terms && typeof terms === "object" && !Array.isArray(terms) && terms.version === 1 && terms.kind === "card-first") {
    return readNativeTrial(terms).itemId;
  }
  const prior = await tx.db
    .selectFrom("provider_transactions as a")
    .innerJoin("billing_occurrences as b", (join) =>
      join
        .onRef("b.project_id", "=", "a.project_id")
        .onRef("b.environment", "=", "a.environment")
        .onRef("b.id", "=", "a.occurrence_id"),
    )
    .select("a.remote_item_id")
    .where("a.project_id", "=", sub.project_id)
    .where("a.environment", "=", sub.environment)
    .where("a.customer_id", "=", sub.customer_id)
    .where("a.account_id", "=", sub.account_id!)
    .where("b.subscription_id", "=", sub.id)
    .where("a.remote_item_id", "is not", null)
    .orderBy("a.created_at", "desc")
    .executeTakeFirst();
  return prior?.remote_item_id ?? undefined;
}
