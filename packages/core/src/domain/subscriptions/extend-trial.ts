import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { BillingFact } from "../../infra/providers/contract";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { assertUuidV7 } from "../../infra/database/uuid";
import { invalid, lockCustomer, snapshotDate, type CheckoutTx } from "../checkout/orders";
import { readPlanRevision } from "./plans";
import { opaqueIdentity } from "./terms";
import { lockTrialCommand, lockTrialSubscription, recordTrialEvent, trialCommand, trialConflict, type TrialCommand } from "./trial-records";
import { readNativeTrial, stripeTrialBinding, verifiedTrial } from "./trials";

/** Authorized extension with a stable business key and auditable operator intent. */
export interface TrialExtension extends TrialCommand {
  subscriptionId: string;
  actor: string;
  reason: string;
  end: Date;
}

/** Original identity of a native command. Time values are UTC epoch milliseconds. */
export interface NativeExtensionTarget {
  readonly projectId: string;
  readonly environment: "test" | "live";
  readonly accountId: string;
  readonly merchantRef: string;
  readonly apiVersion: string;
  readonly reference: string;
  readonly customer: string;
  readonly subscription: string;
  readonly item: string;
  readonly plan: string;
  readonly planRevision: string;
  readonly previousEnd: number;
  readonly end: number;
  readonly amountMinor: bigint;
  readonly currency: string;
}

/**
 * Supply qualified, scoped services only. Send must enforce the original prior end and deadline.
 * Verify must freshly read the same subscription. No provider reply can complete the command directly.
 */
export interface NativeExtensionServices {
  send(target: NativeExtensionTarget): Promise<void>;
  verify(target: NativeExtensionTarget): Promise<Extract<BillingFact, {kind: "trial"}> | null>;
}

type ExtensionStatus = "pending" | "completed" | "review";
type ExtensionRequest = ReturnType<typeof snapshotExtension>;
type Reservation = {kind: ExtensionStatus} | {kind: "verify"; send: boolean; target: NativeExtensionTarget;
  id: string; generation: string; admittedAt: number; correlationId: string};

function snapshotExtension(request: TrialExtension) {
  const {actor, reason, subscriptionId} = request;
  assertUuidV7(subscriptionId);
  return {...trialCommand(request), actor: opaqueIdentity(actor), reason: opaqueIdentity(reason),
    subscriptionId, end: snapshotDate(request.end)};
}

function intent(input: ExtensionRequest) {
  return [input.subscriptionId, input.actor, input.reason, input.end.toISOString()];
}

function canExtend(sub: Awaited<ReturnType<typeof lockTrialSubscription>>, now: Date, end: Date) {
  return sub.state === "trialing" && sub.trial_start !== null && sub.trial_start <= now &&
    sub.trial_end !== null && sub.trial_end > now && sub.trial_end < end && !sub.cancel_at && !sub.revoked_at;
}

async function applyExtension(tx: CheckoutTx, input: ExtensionRequest, commandId: string,
  previousEnd: Date, now: Date, native: boolean) {
  const {owner, subscriptionId, end, correlationId, destination, actor, reason} = input;
  await tx.db.updateTable("subscriptions").set({trial_end: end,
    ...(native ? {next_reconcile_at: end} : {})}).where("id", "=", subscriptionId).execute();
  await recordTrialEvent(tx, owner, subscriptionId, {key: "trial:extended:" + commandId,
    kind: "trial_extended", source: native ? "lookup" : "local", at: now, correlationId, destination,
    facts: {actor, reason, commandId, previousEnd: previousEnd.toISOString(), end: end.toISOString()},
    deliveryFacts: {previousEnd: previousEnd.toISOString(), end: end.toISOString()}});
  await tx.db.updateTable("idempotency_keys").set({state: "completed", resource_id: subscriptionId,
    next_reconcile_at: null}).where("id", "=", commandId).execute();
}

async function reserveExtension(tx: CheckoutTx, input: ExtensionRequest, servicesAvailable: boolean): Promise<Reservation> {
  const {owner, subscriptionId, end} = input;
  const command = await lockTrialCommand(tx, input, "trial.extend", intent(input));
  await lockCustomer(tx, owner);
  const sub = await lockTrialSubscription(tx, owner, subscriptionId);
  if (command.state === "completed" || command.state === "review") return {kind: command.state};
  const now = await tx.readClockTimestamp();
  if (!sub.trial_end || !canExtend(sub, now, end)) {
    if (command.state !== "pending") invalid();
    await tx.db.updateTable("idempotency_keys").set({state: "review", last_error_code: "trial_extension_window_closed",
      next_reconcile_at: null}).where("id", "=", command.id).execute();
    return {kind: "review"};
  }
  const reserved = await tx.db.selectFrom("idempotency_keys").select("id").where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment).where("owner_scope", "=", owner.customerId)
    .where("operation_kind", "=", "trial.extend").where("resource_id", "=", subscriptionId)
    .where("state", "in", ["pending", "review"]).where("id", "!=", command.id).executeTakeFirst();
  if (reserved) trialConflict();
  const termsDoc = sub.trial_terms;
  const cardless = termsDoc && typeof termsDoc === "object" && !Array.isArray(termsDoc) && termsDoc.kind === "cardless" && termsDoc.version === 1;
  if (sub.account_id === null || (cardless && sub.remote_id === null)) {
    await applyExtension(tx, input, command.id, sub.trial_end, now, false);
    return {kind: "completed"};
  }
  if (!servicesAvailable) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  const terms = readNativeTrial(sub.trial_terms);
  if (!sub.account_id || !sub.plan_revision_id || sub.remote_id !== terms.remoteId || end.getTime() % 1000 !== 0) invalid();
  const plan = await readPlanRevision(tx, owner, sub.account_id, sub.plan_key, sub.plan_revision_id);
  const binding = await stripeTrialBinding(tx, owner, sub.account_id);
  const send = command.state === "claimed";
  if (send && !binding.enabled) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  const previousEnd = sub.trial_end.getTime();
  // Keep the original intent even if the first process dies before it can record a reply.
  const saved = command.safe_response;
  const recorded = saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved : null;
  const correlationId = send ? input.correlationId : recorded?.correlationId;
  if (typeof correlationId !== "string" || (!send && recorded?.previousEnd !== previousEnd)) {
    await tx.db.updateTable("idempotency_keys").set({state: "review", last_error_code: "trial_extension_end_changed",
      next_reconcile_at: null}).where("id", "=", command.id).execute();
    return {kind: "review"};
  }
  const generation = (BigInt(command.generation) + 1n).toString();
  await tx.db.updateTable("idempotency_keys").set({state: "pending", resource_id: subscriptionId, generation,
    safe_response: send ? JSON.stringify({version: 1, previousEnd, end: end.getTime(), correlationId,
      actor: input.actor, reason: input.reason, accountId: sub.account_id, subscription: terms.remoteId,
      item: terms.itemId, planRevision: plan.id, destination: input.destination ?? null}) : JSON.stringify(recorded),
    last_admitted_at: now, next_reconcile_at: new Date(now.getTime() + 30_000),
    attempts: command.attempts + 1}).where("id", "=", command.id).execute();
  return {kind: "verify", id: command.id, send, generation, admittedAt: now.getTime(), correlationId,
    target: {projectId: owner.projectId, environment: owner.environment, accountId: sub.account_id,
      merchantRef: binding.merchantRef, customer: binding.customer, apiVersion: binding.apiVersion, reference: command.id,
      subscription: terms.remoteId, item: terms.itemId, plan: plan.providerPlanId, planRevision: plan.id,
      previousEnd, end: end.getTime(), amountMinor: plan.amountMinor, currency: plan.currency}};
}

async function finishExtension(tx: CheckoutTx, input: ExtensionRequest, reservation: Extract<Reservation, {kind: "verify"}>,
  fact: Extract<BillingFact, {kind: "trial"}>): Promise<ExtensionStatus> {
  const command = await lockTrialCommand(tx, input, "trial.extend", intent(input));
  await lockCustomer(tx, input.owner);
  const sub = await lockTrialSubscription(tx, input.owner, input.subscriptionId);
  if (command.state === "completed" || command.state === "review") return command.state;
  if (command.state !== "pending" || command.generation !== reservation.generation) return "pending";
  const now = await tx.readClockTimestamp();
  if (!sub.trial_end || !canExtend(sub, now, input.end) || sub.trial_end.getTime() !== reservation.target.previousEnd) {
    await tx.db.updateTable("idempotency_keys").set({state: "review", last_error_code: "trial_extension_window_closed",
      next_reconcile_at: null}).where("id", "=", command.id).execute();
    return "review";
  }
  try {
    const checked = verifiedTrial(fact, {...reservation.target, provider: "stripe", end: input.end});
    const period = checked.billingPeriod;
    // The fresh period must include the entire original trial. A later period would
    // manufacture access across a gap even when the provider reports the requested end.
    if (!sub.trial_start || !period || period.start !== sub.trial_start.getTime() ||
        checked.observedAt < reservation.admittedAt || checked.observedAt > now.getTime()) return "pending";
  } catch (error) {
    if (error instanceof RooqxError && error.code === "VALIDATION_ERROR") return "pending";
    throw error;
  }
  await applyExtension(tx, {...input, correlationId: reservation.correlationId}, command.id, sub.trial_end, now, true);
  return "completed";
}

/**
 * Extend an unexpired trial. Reuse the original command after timeouts or commit uncertainty.
 * A native retry only reads the provider. A confirmed local commit is required before sending.
 */
export async function extendTrial(db: DatabaseClient<DatabaseSchema>, request: TrialExtension,
  services?: NativeExtensionServices): Promise<ExtensionStatus> {
  const input = snapshotExtension(request);
  const admitted = await runTransaction(db, tx => reserveExtension(tx, input, services !== undefined));
  if (admitted.status !== "committed") throw admitted.error;
  const reservation = admitted.value;
  if (reservation.kind !== "verify") return reservation.kind;
  let fact;
  try {
    if (reservation.send) await services!.send({...reservation.target});
    fact = await services!.verify({...reservation.target});
  } catch {
    // The provider may already have applied the mutation. Leave the original command recoverable.
    return "pending";
  }
  if (!fact) return "pending";
  const finished = await runTransaction(db, tx => finishExtension(tx, input, reservation, fact));
  if (finished.status !== "committed") throw finished.error;
  return finished.value;
}
