import {hookPartition,repairJobKey,type CheckoutRecoveryOwner} from "../reconciliation/ownership";
import { missingDateTurn } from "../../infra/database/queue-turn";
import { randomInt } from "node:crypto";
import { sql, type Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema, HookDeliveriesTable, JsonValue } from "../../infra/database/schema";
import { runTransaction, type DatabaseTransaction, type TransactionResult } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { deliverySignal, type DeliverySignal, type SignalResult } from "../../infra/queue/bullmq/identity";

type Db = DatabaseClient<DatabaseSchema>;
type Tx = DatabaseTransaction<DatabaseSchema>;
type Row = Selectable<HookDeliveriesTable>;
type Scope = { readonly projectId: string; readonly environment: "test" | "live";readonly checkoutOwner?:CheckoutRecoveryOwner };
type ErrorCode = "callback_failed" | "callback_timeout" | "destination_unavailable" | "lease_expired" | "cancelled";
type DispatchOutcome = ErrorCode | "undispatched" | null;
const budgetMs = 5000;
const leaseMs = 15000;
const reserveMs = 1000;
const delays = [5000, 30000, 300000, 1800000];

/** Stable event and destination identity; receiptId is absent for non-purchase effects. */
export interface HookDelivery extends Scope {
  readonly deliveryKey: string;
  readonly eventKey: string;
  readonly destination: string;
  readonly receiptId: string | null;
  readonly envelope: JsonValue;
}

/** Trusted scope-specific application callback; resolve only after committing the host effect. */
export type HookHandler = (delivery: HookDelivery, signal: AbortSignal) => Promise<void>;

/** Absolute Unix millisecond deadline; limit is the maximum rows admitted (1–100). */
export interface HookPollOptions extends Scope {
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly limit: number;
  /** Pause admission without touching intake, settlement, or existing backlog. */
  readonly paused?: boolean;
  /** Optional exact delivery identity for queue acceleration; absent for normal polling. */
  readonly deliveryKey?: string;
}

/** Counts committed transitions; stale completions never overwrite a newer claim. */
export interface HookPollResult {
  claimed: number;
  delivered: number;
  failed: number;
  deadLetter: number;
  stale: number;
  deferred: number;
}

function scopeOf(input: Scope): Scope {
  const scope = {projectId: input.projectId, environment: input.environment,...(input.checkoutOwner?{checkoutOwner:input.checkoutOwner}:{})};
  assertUuidV7(scope.projectId);
  if (scope.environment !== "test" && scope.environment !== "live") throw new RooqxError("VALIDATION_ERROR");
  return scope;
}

async function committed<T>(db: Db, work: (tx: Tx) => Promise<T>, deadline = Date.now() + reserveMs): Promise<T> {
  const result = await runTransaction(db, {maxRetries: 0}, async tx => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new RooqxError("INTERNAL_ERROR");
    const timeout = `${Math.min(reserveMs, remaining)}ms`;
    // Bound PostgreSQL lock and statement waits locally; the host must bound pool and socket waits.
    await sql`select pg_catalog.set_config('lock_timeout', ${timeout}, true),
      pg_catalog.set_config('statement_timeout', ${timeout}, true)`.execute(tx.db);
    return work(tx);
  });
  // Unknown claim/ACK commits must be recovered by PostgreSQL, never guessed.
  if (result.status !== "committed") throw result.error;
  return result.value;
}

function scoped(tx: Tx, s: Scope) {
  return tx.db.selectFrom("hook_deliveries").where("project_id", "=", s.projectId)
    .where("environment", "=", s.environment).where(hookPartition("hook_deliveries",s,s.checkoutOwner));
}

function update(tx: Tx, s: Scope, id: string) {
  return tx.db.updateTable("hook_deliveries").where("project_id", "=", s.projectId)
    .where("environment", "=", s.environment).where("id", "=", id).where(hookPartition("hook_deliveries",s,s.checkoutOwner));
}

async function claim(db: Db, s: Scope, owner: string, deadline: number, deliveryKey?: string): Promise<Row | undefined> {
  return committed(db, async tx => {
    // Lock only outbox rows, not financial parents. SKIP LOCKED lets other pollers move on.
    let query = scoped(tx, s).selectAll();
    if (deliveryKey !== undefined) query = query.where("delivery_key", "=", deliveryKey);
    const missing = deliveryKey === undefined ? await missingDateTurn(tx,s,s.checkoutOwner?repairJobKey(s.checkoutOwner)+":hooks":"repair:due:hooks") : false;
    const row = await query.where(eb => eb.or([
      eb.and([eb("state", "in", ["pending", "failed"]), eb.or([
        eb("next_reconcile_at", "is", null), eb("next_reconcile_at", "<=", sql<Date>`clock_timestamp()`)
      ])]),
      eb.and([eb("state", "=", "claimed"), eb.or([
        eb("lease_until", "is", null), eb("lease_until", "<=", sql<Date>`clock_timestamp()`)
      ])])
    ])).orderBy(sql`((CASE WHEN state='claimed' THEN lease_until ELSE next_reconcile_at END) IS NULL) <> ${missing}`)
      .orderBy(sql`coalesce(case when state = 'claimed' then lease_until else next_reconcile_at end, created_at)`)
      .orderBy("id").limit(1).forUpdate().skipLocked().executeTakeFirst();
    if (!row) return undefined;
    const now = await tx.readClockTimestamp();
    // A crash during the fifth invocation consumes that attempt; retain a visible dead letter.
    if (row.attempts >= 5) {
      return update(tx, s, row.id).set({state: "dead_letter", lease_owner: null, lease_until: null,
        next_reconcile_at: null, last_error_code: "lease_expired"}).returningAll().executeTakeFirstOrThrow();
    }
    return update(tx, s, row.id).set({state: "claimed", lease_owner: owner,
      lease_until: new Date(now.getTime() + leaseMs), last_admitted_at: now, next_reconcile_at: null,
      generation: (BigInt(row.generation) + 1n).toString(), attempts: row.attempts + 1})
      .returningAll().executeTakeFirstOrThrow();
  }, deadline);
}

async function complete(db: Db, s: Scope, claim: Row, error: DispatchOutcome, deadline: number) {
  return committed(db, async tx => {
    const row = await scoped(tx, s).selectAll().where("id", "=", claim.id).forUpdate().executeTakeFirst();
    const now = await tx.readClockTimestamp();
    if (!row || row.state !== "claimed" || row.lease_owner !== claim.lease_owner ||
        row.generation !== claim.generation || !row.lease_until || row.lease_until <= now) return "stale";
    if (error === "undispatched") {
      // Known pre-dispatch cancellation is not an invocation. Keep the identity and refund its attempt.
      await update(tx, s, row.id).set({state: "pending", attempts: row.attempts - 1,
        lease_owner: null, lease_until: null, next_reconcile_at: now}).execute();
      return "deferred";
    }
    const state = error === null ? "delivered" : row.attempts >= 5 ? "dead_letter" : "failed";
    const delay = delays[row.attempts - 1] ?? delays[3]!;
    await update(tx, s, row.id).set({state, lease_owner: null, lease_until: null, last_error_code: error,
      next_reconcile_at: state === "failed" ? new Date(now.getTime() + randomInt(Math.floor(delay * 0.8), delay + 1)) : null}).execute();
    return state;
  }, deadline);
}

async function invoke(row: Row, s: Scope, handler: HookHandler | undefined, signal: AbortSignal,
  deadline: number): Promise<DispatchOutcome> {
  if (signal.aborted || Date.now() + budgetMs + reserveMs > deadline) return "undispatched";
  if (!handler) return "destination_unavailable";
  const started = performance.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  let invoked = false;
  const cutoff = new Promise<DispatchOutcome>(resolve => {
    abort = () => { resolve(invoked ? "cancelled" : "undispatched"); controller.abort(); };
    signal.addEventListener("abort", abort, {once: true});
    timer = setTimeout(() => { resolve("callback_timeout"); controller.abort(); }, budgetMs);
  });
  try {
    const delivery = {projectId:s.projectId,environment:s.environment,deliveryKey: row.delivery_key, eventKey: row.event_key,
      destination: row.destination, receiptId: row.receipt_id, envelope: row.envelope};
    // A timeout cannot undo a host commit. Never persist exception text or acknowledge on timeout.
    const call = Promise.resolve().then(() => {
      if (controller.signal.aborted || signal.aborted) return "undispatched" as const;
      invoked = true;
      return handler(delivery, controller.signal).then(() => null);
    }).catch(() => "callback_failed" as const);
    const outcome = await Promise.race([cutoff, call]);
    // A synchronously blocked event loop may delay the timer past the budget.
    if (performance.now() - started >= budgetMs) { controller.abort(); return "callback_timeout"; }
    return outcome;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

/**
 * Recover due and expired deliveries without Redis. Each claim commits before invoking the
 * named scope-specific handler. Use an externally bounded DB pool; no new work starts near deadline.
 */
export async function pollHooks(db: Db, input: HookPollOptions,
  destinations: ReadonlyMap<string, HookHandler>): Promise<HookPollResult> {
  const s = scopeOf(input), {limit, deadline, signal, paused, deliveryKey} = input;
  if (deliveryKey !== undefined) assertUuidV7(deliveryKey);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(deadline))
    throw new RooqxError("VALIDATION_ERROR");
  const handlers = new Map(destinations);
  const owner = generateUuidV7();
  const result: HookPollResult = {claimed: 0, delivered: 0, failed: 0, deadLetter: 0, stale: 0, deferred: 0};
  // Claim one at a time so slow destinations cannot expire leases for a prefetched batch.
  // A queue hint may claim only its named row; it cannot advance another delivery.
  for (let i = 0; i < (deliveryKey === undefined ? limit : 1) && !paused && !signal.aborted && Date.now() + budgetMs + reserveMs <= deadline; i++) {
    const claimStarted = performance.now();
    const row = await claim(db, s, owner, deadline, deliveryKey);
    if (!row) break;
    if (row.state === "dead_letter") { result.deadLetter++; continue; }
    result.claimed++;
    // A slow claim commit may consume the lease before dispatch even starts.
    const error = performance.now() - claimStarted + budgetMs + reserveMs >= leaseMs
      ? "undispatched" : await invoke(row, s, handlers.get(row.destination), signal, deadline);
    const state = await complete(db, s, row, error, deadline);
    if (state === "dead_letter") result.deadLetter++;
    else result[state]++;
  }
  return result;
}

/** Trusted caller must authorize operator replay; actor is an opaque audit reference, not PII. */
export interface HookReplayRequest extends Scope {
  readonly deliveryKey: string;
  readonly actorRef: string;
  readonly correlationId: string;
}

/** Requeue only a scoped dead letter and record the operator atomically; preserve all identities. */
export async function replayHook(db: Db, input: HookReplayRequest): Promise<boolean> {
  const s = scopeOf(input), {deliveryKey, actorRef, correlationId} = input;
  assertUuidV7(deliveryKey);
  assertUuidV7(correlationId);
  if (typeof actorRef !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(actorRef))
    throw new RooqxError("VALIDATION_ERROR");
  return committed(db, async tx => {
    const row = await scoped(tx, s).selectAll().where("delivery_key", "=", deliveryKey)
      .where("state", "=", "dead_letter").forUpdate().executeTakeFirst();
    if (!row) return false;
    const now = await tx.readClockTimestamp();
    await update(tx, s, row.id).set({state: "pending", attempts: 0, next_reconcile_at: now,
      lease_owner: null, lease_until: null, last_error_code: null,
      generation: (BigInt(row.generation) + 1n).toString()}).execute();
    await tx.db.insertInto("audit_logs").values({id: generateUuidV7(), project_id: s.projectId,
      environment: s.environment, action: "hook.replay", actor_ref: actorRef, resource_ref: deliveryKey,
      command_ref: null, correlation_id: correlationId, reason_code: "dead_letter", outcome: "recorded"}).execute();
    return true;
  });
}

/** Only signal a confirmed transaction result; uncertain or rolled-back writes rely on polling.
 * Limit the post-commit hint to one second. Any failure leaves PostgreSQL responsible for recovery.
 */
export async function signalCommittedHook(result: TransactionResult<DeliverySignal>,
  enqueue: (signal: DeliverySignal) => Promise<SignalResult>): Promise<SignalResult | "not_committed"> {
  if (result.status !== "committed") return "not_committed";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const signal = deliverySignal(result.value);
    const reply = await Promise.race([enqueue(signal), new Promise<"unavailable">(resolve => {
      timer = setTimeout(() => resolve("unavailable"), 1000);
    })]);
    return reply === "queued" || reply === "disabled" ? reply : "unavailable";
  } catch { return "unavailable"; }
  finally { clearTimeout(timer); }
}
