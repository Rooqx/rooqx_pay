import { types } from "node:util";
import { sql } from "kysely";
import { RooqxError, isRooqxError } from "../../foundation/errors";
import { encodePgInt8, decodePgInt8 } from "../../infra/database/codecs";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { renewCommand, type CommandLease } from "../idempotency/commands";
import { decodePreparation, locallyClaimed, matchesReservation, type PreparedPlanRevision,
  type ReservationRow } from "./preparation-material";
import { exactReservationObject, PLAN_RESERVATION_KIND, sameReservationApproval, snapshotReservationApproval,
  snapshotReservationRequest, snapshotReservationScope, type PlanReservationRequest,
  type PlanReservationScope } from "./reservation-intent";
import { lockReservationPlan, predecessorCurrent, verifiedAccount, type PlanReservationContext } from "./reservation";

type Tx = DatabaseTransaction<DatabaseSchema>;
type Reason = "invalid_request" | "not_authorized" | "stale_predecessor" | "local_unavailable";
type Failure = {readonly status: "unavailable"; readonly reason: Reason} |
  {readonly status: "conflict" | "busy" | "outcome_unknown" | "rolled_back" | "recovery_required"};
export type PlanPreparationResult = {readonly status: "prepared"; readonly preparationId: string} | Failure;
export type PreparedPlanLoadResult = {readonly status: "prepared"; readonly material: PreparedPlanRevision} |
  {readonly status: "missing"} | Failure;

const unavailable = (reason: Reason): Failure => ({status: "unavailable", reason});

export function leaseSnapshot(raw: unknown, scope: PlanReservationScope): CommandLease {
  if (!exactReservationObject(raw, ["projectId","environment","ownerScope","operationKind","commandId","owner","generation","actorRef"]))
    throw new RooqxError("VALIDATION_ERROR");
  const lease = raw as CommandLease;
  if (lease.projectId !== scope.projectId || lease.environment !== scope.environment ||
      lease.ownerScope !== scope.accountId || lease.operationKind !== PLAN_RESERVATION_KIND ||
      lease.actorRef !== scope.operatorId || typeof lease.generation !== "string" ||
      decodePgInt8(lease.generation) <= 0n) throw new RooqxError("VALIDATION_ERROR");
  assertUuidV7(lease.commandId); assertUuidV7(lease.owner);
  return Object.freeze({...lease});
}

export function commandQuery(tx: Tx, s: PlanReservationScope, commandId: string) {
  return tx.db.selectFrom("idempotency_keys").selectAll()
    .where("id","=",commandId).where("project_id","=",s.projectId).where("environment","=",s.environment)
    .where("owner_scope","=",s.accountId).where("operation_kind","=",PLAN_RESERVATION_KIND);
}

// Only call after locking and authorizing the scoped command UUID. The FK and unique
// command_id ensure the lookup belongs to that command; the decoder also rejects any
// corrupt cross-scope snapshot instead of mistaking it for known absence.
export function preparationQuery(tx: Tx, commandId: string) {
  return tx.db.selectFrom("plan_preparations").selectAll()
    .select(sql<string>`product_revision::text`.as("product_revision_exact")).where("command_id","=",commandId);
}

export async function bounded(tx: Tx) {
  await sql`SET LOCAL statement_timeout = '5s'`.execute(tx.db);
  await sql`SET LOCAL lock_timeout = '4s'`.execute(tx.db);
}

export async function sameActiveOwner(tx: Tx, command: ReservationRow, lease: CommandLease) {
  if (command.id !== lease.commandId || command.lease_owner !== lease.owner || command.generation !== lease.generation ||
      command.lease_until === null || command.lease_until <= await tx.readClockTimestamp()) return false;
  // The lease's actor field is not durable authority. The latest successful claim audit
  // identifies the actor who admitted this generation; blocked claims cannot replace it.
  const audit = await tx.db.selectFrom("audit_logs").select(["actor_ref","created_at"])
    .where("project_id","=",lease.projectId).where("environment","=",lease.environment)
    .where("command_ref","=",lease.commandId).where("action","=","command.claim").where("outcome","=","execute")
    .orderBy("created_at","desc").orderBy("id","desc").limit(1).executeTakeFirst();
  return command.last_admitted_at !== null && audit?.actor_ref === lease.actorRef &&
    audit.created_at >= command.last_admitted_at;
}

/** Persist local approved terms once after a separately confirmed reservation. The only command
 * change is fenced renewal. No pending binding, completion, dispatch, or provider access.
 */
export async function preparePlanRevision(context: PlanReservationContext, input: unknown,
  confirmedLease: CommandLease): Promise<PlanPreparationResult> {
  let scope: PlanReservationScope, request: PlanReservationRequest, lease: CommandLease;
  let database: DatabaseClient<DatabaseSchema>, authorize: PlanReservationContext["authorize"];
  try {
    if (!exactReservationObject(context, ["scope","database","authorize"]) ||
        typeof context.authorize !== "function" || types.isProxy(context.authorize)) return unavailable("invalid_request");
    scope = snapshotReservationScope(context.scope);
    request = snapshotReservationRequest(input);
    lease = leaseSnapshot(confirmedLease, scope);
    database = context.database; authorize = context.authorize;
  } catch { return unavailable("invalid_request"); }

  let rejected: Failure | undefined;
  const reject = (failure: Failure): never => { rejected = failure; throw new RooqxError("VALIDATION_ERROR"); };
  try {
    const result = await runTransaction(database, {maxRetries:0}, async tx => {
      await bounded(tx);
      const resolve = async () => {
        try {
          const approved = snapshotReservationApproval(await authorize(tx, scope, request), scope, request);
          return approved.expiresAtMs > (await tx.readClockTimestamp()).getTime() ? approved : undefined;
        } catch { return undefined; }
      };
      const approved = await resolve();
      if (!approved) return unavailable("not_authorized");
      const account = await verifiedAccount(tx, scope);
      if (account === undefined) return unavailable("not_authorized");
      const currentApproval = async () => {
        const fresh = await resolve();
        if (!fresh || !sameReservationApproval(approved, fresh) || await verifiedAccount(tx, scope) !== account ||
            fresh.expiresAtMs <= (await tx.readClockTimestamp()).getTime()) return reject(unavailable("not_authorized"));
      };
      // renewCommand takes the exact scoped command lock and checks active generation first.
      // Any subsequent denial throws, rolling the renewal back with the preparation.
      await renewCommand(tx, lease);
      await currentApproval();
      const command = await commandQuery(tx, scope, lease.commandId).executeTakeFirst();
      if (!command || !locallyClaimed(command)) return reject({status:"recovery_required"});
      if (!matchesReservation(command, approved)) return reject({status:"conflict"});
      if (!await sameActiveOwner(tx, command, lease)) return reject(unavailable("not_authorized"));
      await lockReservationPlan(tx, scope, request.planKey);
      const current = async () => {
        await currentApproval();
        if (!await predecessorCurrent(tx, approved)) return reject(unavailable("stale_predecessor"));
        if (approved.expiresAtMs <= (await tx.readClockTimestamp()).getTime() || await verifiedAccount(tx, scope) !== account)
          return reject(unavailable("not_authorized"));
      };
      await current();
      const terms = approved.terms;
      let existing = await preparationQuery(tx, command.id).executeTakeFirst();
      if (!existing) {
        // The natural target and command uniqueness are independent. Conflict never replaces
        // a saved snapshot; after a competing insert, only the exact winning row can be used.
        await tx.db.insertInto("plan_preparations").values({
          id:generateUuidV7(), command_id:command.id, project_id:scope.projectId, environment:scope.environment,
          account_id:scope.accountId, installation_id:scope.installationId, provider:scope.provider,
          plan_key:terms.planKey, revision:terms.revision, predecessor_id:approved.predecessor?.revisionId ?? null,
          predecessor_revision:approved.predecessor?.revision ?? null, amount_minor:encodePgInt8(terms.amountMinor),
          currency:terms.currency, billing_interval:terms.interval, product_revision:JSON.stringify(terms.productRevision),
          features:JSON.stringify(terms.features), format_version:1, hash_version:command.hash_version, request_hash:command.request_hash
        }).onConflict(c=>c.doNothing()).execute();
        existing = await preparationQuery(tx, command.id).executeTakeFirst();
      }
      if (!existing) return reject({status:"conflict"});
      const decoded = decodePreparation(existing, command, scope);
      // Re-observe after any insert/foreign-key wait; account and legacy writers need not
      // share the advisory lock. This is local eligibility, not a durable dispatch fence.
      await current();
      await renewCommand(tx, lease);
      if (approved.expiresAtMs <= (await tx.readClockTimestamp()).getTime()) return reject(unavailable("not_authorized"));
      return {status:"prepared", preparationId:decoded.preparationId} as const;
    });
    if (result.status === "outcome_unknown" || (result.status === "committed" && result.cleanupFailed)) return {status:"outcome_unknown"};
    if (result.status === "rolled_back") return {status:"rolled_back"};
    return result.value;
  } catch (error) {
    if (isRooqxError(error) && error.code === "OUTCOME_UNKNOWN") return {status:"outcome_unknown"};
    if (isRooqxError(error) && error.code === "IDEMPOTENCY_IN_PROGRESS") return {status:"busy"};
    return rejected ?? unavailable("local_unavailable");
  }
}

/** A host-authenticated recovery operation must independently authorize the exact installation,
 * actor, scope and command identity using local state on each call, without old request material.
 */
export interface PlanPreparationRecoveryContext {
  readonly scope: PlanReservationScope;
  readonly database: DatabaseClient<DatabaseSchema>;
  readonly authorizeRecovery: (tx: Tx, scope: PlanReservationScope, commandId: string) => Promise<boolean>;
}

/** Return immutable facts only, never a lease. Missing is known absence on an authorized,
 * matching claimed command, not a claim that uncertain or unauthorized data does not exist.
 */
export async function loadPreparedPlanRevision(context: PlanPreparationRecoveryContext,
  committedCommandId: unknown): Promise<PreparedPlanLoadResult> {
  let scope: PlanReservationScope, commandId: string;
  let database: DatabaseClient<DatabaseSchema>, authorize: PlanPreparationRecoveryContext["authorizeRecovery"];
  try {
    if (!exactReservationObject(context, ["scope","database","authorizeRecovery"]) ||
        typeof context.authorizeRecovery !== "function" || types.isProxy(context.authorizeRecovery)) return unavailable("invalid_request");
    scope = snapshotReservationScope(context.scope); commandId = assertUuidV7(committedCommandId);
    database = context.database; authorize = context.authorizeRecovery;
  } catch { return unavailable("invalid_request"); }
  try {
    const result = await runTransaction(database, {maxRetries:0}, async tx => {
      await bounded(tx);
      const permitted = async () => await authorize(tx, scope, commandId) === true;
      if (!await permitted()) return unavailable("not_authorized");
      const account = await verifiedAccount(tx, scope);
      if (account === undefined) return unavailable("not_authorized");
      const stillPermitted = async () => await permitted() && await verifiedAccount(tx, scope) === account;
      const command = await commandQuery(tx, scope, commandId).forUpdate().executeTakeFirst();
      if (!await stillPermitted()) return unavailable("not_authorized");
      if (!command) return unavailable("local_unavailable");
      if (!locallyClaimed(command) || command.hash_version !== 1) return {status:"recovery_required"} as const;
      if (!/^plan-v1:[0-9a-f]{64}$/.test(command.business_key) || !/^[0-9a-f]{64}$/.test(command.request_hash)) return unavailable("local_unavailable");
      const row = await preparationQuery(tx, commandId).executeTakeFirst();
      // A negative result reveals private status too; recheck after each potentially
      // blocking lookup before returning absence, stale predecessor, or material.
      if (!await stillPermitted()) return unavailable("not_authorized");
      if (!row) return {status:"missing"} as const;
      const decoded = decodePreparation(row, command, scope);
      await lockReservationPlan(tx, scope, decoded.terms.planKey);
      if (!await stillPermitted()) return unavailable("not_authorized");
      const current = await predecessorCurrent(tx, {scope, terms:decoded.terms, predecessor:decoded.predecessor});
      if (!await stillPermitted()) return unavailable("not_authorized");
      if (!current) return unavailable("stale_predecessor");
      return {status:"prepared", material:decoded} as const;
    });
    if (result.status === "outcome_unknown" || (result.status === "committed" && result.cleanupFailed)) return {status:"outcome_unknown"};
    if (result.status === "rolled_back") return {status:"rolled_back"};
    return result.value;
  } catch (error) {
    return isRooqxError(error) && error.code === "OUTCOME_UNKNOWN" ? {status:"outcome_unknown"} : unavailable("local_unavailable");
  }
}
