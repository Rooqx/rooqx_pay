import type { Selectable, UpdateResult } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { Environment } from "../../types";
import { decodePgInt8, encodePgInt8 } from "../../infra/database/codecs";
import type { DatabaseSchema, IdempotencyKeysTable } from "../../infra/database/schema";
import type { DatabaseTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { assertOpaqueRef, dataProperty, CURRENT_HASH_VERSION, hashIntent, resolveBusinessKey, type BusinessKeySources, type CommandIntent } from "./intent";

type Tx = DatabaseTransaction<DatabaseSchema>;
type Row = Selectable<IdempotencyKeysTable>;

export interface CommandScope {
  readonly projectId: string;
  readonly environment: Environment;
  readonly ownerScope: string;
  readonly operationKind: string;
}

export interface CommandRequest extends CommandScope {
  readonly keys: BusinessKeySources;
  readonly intent: CommandIntent;
}

export interface Authorization {
  readonly scope: CommandScope;
  readonly actorRef: string;
}

export type CommandOutcome = "applied" | "not_applied";
export interface CompactOutcome {
  readonly resourceId: string;
  readonly outcome: CommandOutcome;
}

export interface CommandLease extends CommandScope {
  readonly commandId: string;
  readonly owner: string;
  readonly generation: string;
  readonly actorRef: string;
}

export type ClaimResult =
  | { readonly kind: "execute"; readonly lease: CommandLease }
  | { readonly kind: "recover"; readonly lease: CommandLease; readonly resourceId: string }
  | { readonly kind: "replay"; readonly commandId: string; readonly result: CompactOutcome }
  | { readonly kind: "blocked"; readonly error: RooqxError };

export interface CommandChecks {
  /** Resolve current authorization from trusted host context, not the submitted owner or actor. */
  authorize(tx: Tx, scope: CommandScope): Promise<Authorization | null>;
  /** Verify the scoped resource and current access/expiry; no capability or raw payload is returned. */
  validateReplay(tx: Tx, scope: CommandScope, result: CompactOutcome): Promise<"available" | "expired" | "missing">;
}

const LEASE_MS = 60_000;
const CACHE_MS = 48 * 60 * 60 * 1000;

function validateScope(input: CommandScope): CommandScope {
  const projectId = assertUuidV7(dataProperty(input, "projectId"));
  const environment = dataProperty(input, "environment");
  if (environment !== "live" && environment !== "test") throw new RooqxError("VALIDATION_ERROR");
  const ownerScope = assertOpaqueRef(dataProperty(input, "ownerScope"));
  const operationKind = assertOpaqueRef(dataProperty(input, "operationKind"));
  return Object.freeze({ projectId, environment, ownerScope, operationKind });
}

function sameScope(a: CommandScope, b: CommandScope): boolean {
  return a.projectId === b.projectId && a.environment === b.environment &&
    a.ownerScope === b.ownerScope && a.operationKind === b.operationKind;
}

function byScope(tx: Tx, scope: CommandScope) {
  return tx.db.selectFrom("idempotency_keys").selectAll()
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("owner_scope", "=", scope.ownerScope).where("operation_kind", "=", scope.operationKind);
}

async function requireUpdate(result: Promise<UpdateResult>): Promise<void> {
  if ((await result).numUpdatedRows !== 1n) throw new RooqxError("IDEMPOTENCY_IN_PROGRESS");
}

async function audit(tx: Tx, scope: CommandScope, actorRef: string, row: Row, action: string, outcome: string): Promise<void> {
  await tx.db.insertInto("audit_logs").values({
    id: generateUuidV7(), project_id: scope.projectId, environment: scope.environment,
    action, actor_ref: actorRef, command_ref: row.id, resource_ref: row.resource_id,
    correlation_id: generateUuidV7(), reason_code: null, outcome
  }).execute();
}

function blocked(code: "IDEMPOTENCY_CONFLICT" | "IDEMPOTENCY_IN_PROGRESS" | "OUTCOME_UNKNOWN" | "SESSION_EXPIRED"): ClaimResult {
  return { kind: "blocked", error: new RooqxError(code) };
}

function compact(row: Row): CompactOutcome | undefined {
  if (row.resource_id === null ||
      (row.state === "completed" && row.outcome !== "applied") ||
      (row.state === "rejected" && row.outcome !== "not_applied")) return undefined;
  if (row.outcome !== "applied" && row.outcome !== "not_applied") return undefined;
  return { resourceId: row.resource_id, outcome: row.outcome };
}

/**
 * Claims or replays a command in a caller-owned READ COMMITTED transaction.
 * Commit the claim before doing work. Every call reauthorizes before reading a scoped row.
 */
export async function claimCommand(tx: Tx, request: CommandRequest, checks: CommandChecks): Promise<ClaimResult> {
  const scope = validateScope(request);
  const businessKey = resolveBusinessKey(dataProperty(request, "keys") as BusinessKeySources | undefined);
  const intent = dataProperty(request, "intent") as CommandIntent;
  const authorization = await checks.authorize(tx, scope);
  if (authorization === null || !sameScope(scope, validateScope(authorization.scope))) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  const actorRef = assertOpaqueRef(authorization.actorRef);
  const locked = () => byScope(tx, scope).where("business_key", "=", businessKey).forUpdate();
  let row = await locked().executeTakeFirst();
  let digest: string;
  if (row === undefined) {
    const currentHash = hashIntent(intent);
    await tx.db.insertInto("idempotency_keys").values({
      id: generateUuidV7(), project_id: scope.projectId, environment: scope.environment, owner_scope: scope.ownerScope,
      operation_kind: scope.operationKind, business_key: businessKey,
      hash_version: CURRENT_HASH_VERSION, request_hash: currentHash,
      state: "claimed", generation: "0", attempts: 0, resource_id: null, outcome: null,
      cache_until: null, safe_response: null, lease_owner: null, lease_until: null,
      next_reconcile_at: null, last_admitted_at: null, last_error_code: null
    }).onConflict(conflict => conflict.columns(["project_id", "environment", "owner_scope", "operation_kind", "business_key"]).doNothing()).execute();
    // An initially absent row can be concurrently inserted; read the winning version under lock.
    row = await locked().executeTakeFirstOrThrow();
    digest = row.hash_version === CURRENT_HASH_VERSION ? currentHash : hashIntent(intent, row.hash_version);
  } else {
    digest = hashIntent(intent, row.hash_version);
  }
  const now = await tx.readClockTimestamp();
  if (row.request_hash !== digest) {
    await audit(tx, scope, actorRef, row, "command.claim", "conflict");
    return blocked("IDEMPOTENCY_CONFLICT");
  }

  if (row.state === "completed" || row.state === "rejected") {
    const result = compact(row);
    const availability = result === undefined ? "missing" : await checks.validateReplay(tx, scope, result);
    await audit(tx, scope, actorRef, row, "command.replay", availability);
    if (availability === "expired") return blocked("SESSION_EXPIRED");
    if (availability !== "available" || result === undefined) return blocked("OUTCOME_UNKNOWN");
    // Reconstruct from permanent columns even when the disposable response cache is gone.
    return { kind: "replay", commandId: row.id, result };
  }

  if (row.state === "review") {
    await audit(tx, scope, actorRef, row, "command.claim", "review");
    return blocked("OUTCOME_UNKNOWN");
  }
  if (row.lease_owner !== null && row.lease_until !== null && row.lease_until > now) {
    await audit(tx, scope, actorRef, row, "command.claim", "in_progress");
    return blocked("IDEMPOTENCY_IN_PROGRESS");
  }

  // Only unbound local claims may restart. Possible sends need a durable binding and reconciliation.
  if ((row.state === "pending" && row.resource_id === null) ||
      (row.state === "claimed" && row.resource_id !== null) || row.outcome !== null) {
    await requireUpdate(updateRow(tx, scope, row).set({
      state: "review", lease_owner: null, lease_until: null, last_error_code: "OUTCOME_UNKNOWN",
      next_reconcile_at: now
    }).executeTakeFirstOrThrow());
    await audit(tx, scope, actorRef, row, "command.claim", "review");
    return blocked("OUTCOME_UNKNOWN");
  }
  const generation = encodePgInt8(decodePgInt8(row.generation) + 1n);
  const owner = generateUuidV7();
  await requireUpdate(updateRow(tx, scope, row).set({
    generation, lease_owner: owner, lease_until: new Date(now.getTime() + LEASE_MS),
    last_admitted_at: now, attempts: row.attempts + 1, last_error_code: null
  }).executeTakeFirstOrThrow());
  const lease = Object.freeze({ ...scope, commandId: row.id, owner, generation, actorRef });
  await audit(tx, scope, actorRef, row, "command.claim", row.state === "pending" ? "recover" : "execute");
  return row.state === "pending" && row.resource_id !== null
    ? { kind: "recover", lease, resourceId: row.resource_id }
    : { kind: "execute", lease };
}

function updateRow(tx: Tx, scope: CommandScope, row: Row) {
  return tx.db.updateTable("idempotency_keys")
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("owner_scope", "=", scope.ownerScope).where("operation_kind", "=", scope.operationKind)
    .where("id", "=", row.id).where("generation", "=", row.generation)
    .where(eb => row.lease_owner === null ? eb("lease_owner", "is", null) : eb("lease_owner", "=", row.lease_owner));
}

function assertActive(row: Row | undefined, lease: CommandLease, now: Date): asserts row is Row {
  if (row === undefined || row.generation !== lease.generation || row.lease_owner !== lease.owner ||
      row.lease_until === null || row.lease_until <= now ||
      (row.state !== "claimed" && row.state !== "pending")) {
    throw new RooqxError("IDEMPOTENCY_IN_PROGRESS");
  }
}

async function lockLease(tx: Tx, lease: CommandLease): Promise<{ row: Row; now: Date }> {
  const row = await byScope(tx, lease).where("id", "=", lease.commandId).forUpdate().executeTakeFirst();
  const now = await tx.readClockTimestamp();
  assertActive(row, lease, now);
  return { row, now };
}

/** Renews only the current, unexpired generation for another 60 seconds of database time. */
export async function renewCommand(tx: Tx, lease: CommandLease): Promise<void> {
  const { row, now } = await lockLease(tx, lease);
  await requireUpdate(updateRow(tx, lease, row).set({ lease_until: new Date(now.getTime() + LEASE_MS) }).executeTakeFirstOrThrow());
}

/**
 * Releases a fenced lease without deleting identity or binding.
 * Claimed local work may restart only because all local effects must commit with completion.
 * Pending work remains pending even when its lease is released.
 */
export async function releaseCommand(tx: Tx, lease: CommandLease): Promise<void> {
  const { row, now } = await lockLease(tx, lease);
  await requireUpdate(updateRow(tx, lease, row).set({
    lease_owner: null, lease_until: null, next_reconcile_at: row.state === "pending" ? now : null
  }).executeTakeFirstOrThrow());
  await audit(tx, lease, lease.actorRef, row, "command.release", row.state);
}

/**
 * Prepares and binds a scoped resource before a possible send, locking the command first.
 * Caller commits this transaction before dispatch; no future claim authorizes a repeat send.
 */
export async function preparePossibleSend(tx: Tx, lease: CommandLease, prepare: (tx: Tx, commandId: string) => Promise<string>): Promise<string> {
  const { row } = await lockLease(tx, lease);
  if (row.state !== "claimed" || row.resource_id !== null) throw new RooqxError("OUTCOME_UNKNOWN");
  const resourceId = assertUuidV7(await prepare(tx, row.id));
  const now = await tx.readClockTimestamp();
  assertActive(row, lease, now);
  await requireUpdate(updateRow(tx, lease, row).set({
    resource_id: resourceId, state: "pending", next_reconcile_at: now
  }).executeTakeFirstOrThrow());
  await audit(tx, lease, lease.actorRef, { ...row, resource_id: resourceId }, "command.pending", "possible_send");
  return resourceId;
}

async function finish(tx: Tx, lease: CommandLease, row: Row, result: CompactOutcome): Promise<CompactOutcome> {
  const now = await tx.readClockTimestamp();
  assertActive(row, lease, now);
  const compactResult = { resourceId: assertUuidV7(result.resourceId), outcome: result.outcome };
  if (compactResult.outcome !== "applied" && compactResult.outcome !== "not_applied") throw new RooqxError("VALIDATION_ERROR");
  if (row.resource_id !== null && row.resource_id !== compactResult.resourceId) throw new RooqxError("OUTCOME_UNKNOWN");
  await requireUpdate(updateRow(tx, lease, row).set({
    resource_id: compactResult.resourceId, outcome: compactResult.outcome,
    state: compactResult.outcome === "applied" ? "completed" : "rejected",
    safe_response: JSON.stringify(compactResult), cache_until: new Date(now.getTime() + CACHE_MS),
    lease_owner: null, lease_until: null, next_reconcile_at: null
  }).executeTakeFirstOrThrow());
  await audit(tx, lease, lease.actorRef, { ...row, resource_id: compactResult.resourceId }, "command.complete", compactResult.outcome);
  return compactResult;
}

/**
 * Locks the command first, invokes database-only local work and binds its resource and outcome in
 * the SAME caller-owned transaction. Throw on insufficient funds or other no-effect checks;
 * never catch and commit failures in the caller. The command UUID is a stable effect group ID.
 */
export async function completeLocalCommand(tx: Tx, lease: CommandLease, work: (tx: Tx, commandId: string) => Promise<string>): Promise<CompactOutcome> {
  const { row } = await lockLease(tx, lease);
  if (row.state !== "claimed" || row.resource_id !== null) throw new RooqxError("OUTCOME_UNKNOWN");
  const resourceId = await work(tx, row.id);
  return finish(tx, lease, row, { resourceId, outcome: "applied" });
}

/**
 * Completes a pending command from independently verified evidence, not an elapsed lease or timeout.
 * Apply any local reconciliation effects in the callback; the existing resource cannot be replaced.
 */
export async function completeRecoveredCommand(tx: Tx, lease: CommandLease, reconcile: (tx: Tx, resourceId: string) => Promise<CommandOutcome>): Promise<CompactOutcome> {
  const { row } = await lockLease(tx, lease);
  if (row.state !== "pending" || row.resource_id === null) throw new RooqxError("OUTCOME_UNKNOWN");
  const outcome = await reconcile(tx, row.resource_id);
  return finish(tx, lease, row, { resourceId: row.resource_id, outcome });
}
