import { createHash } from "node:crypto";
import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { JsonValue } from "../../infra/database/schema";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { invalid, scopeColumns, type CheckoutTx } from "../checkout/orders";
import type { CustomerRef } from "../customers";
import { opaqueIdentity } from "./terms";

/** Immutable authorization and business identity supplied by the trial caller. */
export interface TrialCommand {
  owner: CustomerRef;
  commandKey: string;
  correlationId: string;
  destination?: string | undefined;
}

export function trialCommand(input: TrialCommand) {
  const {owner, commandKey, correlationId, destination} = input;
  assertUuidV7(owner.projectId);
  assertUuidV7(owner.customerId);
  assertUuidV7(correlationId);
  if (owner.environment !== "test" && owner.environment !== "live") invalid();
  opaqueIdentity(commandKey);
  if (destination !== undefined) opaqueIdentity(destination);
  return {owner: {...owner}, commandKey, correlationId, destination};
}

export function trialConflict(): never {
  throw new RooqxError("IDEMPOTENCY_CONFLICT");
}

/** Acquire the idempotency row before any customer or subscription lock. */
export async function lockTrialCommand(tx: CheckoutTx, input: TrialCommand,
  operation: "trial.start" | "trial.extend", intent: JsonValue) {
  const {projectId, environment, customerId} = input.owner;
  const hash = createHash("sha256").update(JSON.stringify([intent, input.destination ?? null])).digest("hex");
  const query = tx.db.selectFrom("idempotency_keys").selectAll()
    .where("project_id", "=", projectId).where("environment", "=", environment)
    .where("owner_scope", "=", customerId).where("operation_kind", "=", operation)
    .where("business_key", "=", input.commandKey);
  await tx.db.insertInto("idempotency_keys").values({id: generateUuidV7(), project_id: projectId,
    environment, owner_scope: customerId, operation_kind: operation, business_key: input.commandKey,
    hash_version: 1, request_hash: hash, state: "claimed"}).onConflict(c => c.doNothing()).execute();
  const row = await query.forUpdate().executeTakeFirstOrThrow();
  if (row.hash_version !== 1 || row.request_hash !== hash) trialConflict();
  return row;
}

/** Lock the exact authorized subscription after the customer and any checkout locks. */
export async function lockTrialSubscription(tx: CheckoutTx, owner: CustomerRef, subscriptionId: string) {
  assertUuidV7(subscriptionId);
  const sub = await tx.db.selectFrom("subscriptions").selectAll().where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment).where("customer_id", "=", owner.customerId)
    .where("id", "=", subscriptionId).forUpdate().executeTakeFirst();
  if (!sub) invalid();
  return sub;
}

/** Append a transition and its configured delivery using the same business identity. */
export async function recordTrialEvent(tx: CheckoutTx, owner: CustomerRef, subscriptionId: string,
  event: {key: string; kind: string; at: Date; correlationId: string; source: "local" | "lookup"; facts: JsonValue; deliveryFacts?: JsonValue;
    destination?: string | undefined}) {
  const inserted = await tx.db.insertInto("subscription_events").values({id: generateUuidV7(), ...scopeColumns(owner),
    subscription_id: subscriptionId, fact_key: event.key, kind: event.kind, source: event.source,
    correlation_id: event.correlationId, observed_at: event.at, facts: JSON.stringify(event.facts)})
    .onConflict(c => c.columns(["project_id", "environment", "subscription_id", "fact_key"]).doNothing())
    .returning("id").executeTakeFirst();
  if (inserted && event.destination) {
    await tx.db.insertInto("hook_deliveries").values({id: generateUuidV7(), project_id: owner.projectId, environment: owner.environment,
      event_key: event.key, destination: event.destination, delivery_key: generateUuidV7(), state: "pending",
      next_reconcile_at: event.at, envelope: JSON.stringify({version: 1, kind: "onSubscriptionChanged",
        projectId: owner.projectId, environment: owner.environment, customerId: owner.customerId, subscriptionId,
        eventId: inserted.id, transition: event.kind, effectiveAt: event.at.toISOString(), facts: event.deliveryFacts ?? event.facts})}).execute();
  }
}


/** Serialize first claims of one remote subscription across customers of the same merchant. */
export async function lockTrialProviderIdentity(tx: CheckoutTx, owner: CustomerRef, accountId: string, remoteId: string) {
  const identity = JSON.stringify(["rqxp:trial-subscription", tx.schema, owner.projectId, owner.environment, accountId, remoteId]);
  await sql`select pg_advisory_xact_lock(hashtextextended(${identity}, 0))`.execute(tx.db);
}
