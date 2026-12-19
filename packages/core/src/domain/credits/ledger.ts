import { sql, type Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { assertPositivePrincipalMinor } from "../../foundation/money";
import type { Environment } from "../../types";
import { decodePgInt8, decodePgNumericIntegral, encodePgInt8, toPublicSafeInteger } from "../../infra/database/codecs";
import type { CreditBucketsTable, DatabaseSchema } from "../../infra/database/schema";
import type { DatabaseTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";

export type CreditTransaction = DatabaseTransaction<DatabaseSchema>;
export interface CreditScope {
  readonly projectId: string;
  readonly environment: Environment;
  readonly customerId: string;
}
export interface CreditCommand extends CreditScope {
  readonly groupId: string;
  readonly reason: string;
}
export type Lot = Selectable<CreditBucketsTable>;
type Kind = "grant" | "adjust_up" | "spend" | "adjust_down" | "clawback";
export interface Allocation { readonly bucketId: string; readonly units: bigint }
export type SpendResult = { readonly status: "insufficient"; readonly available: bigint } |
  { readonly status: "applied"; readonly groupId: string; readonly allocations: readonly Allocation[] };
export interface CreditBalance { readonly available: bigint; readonly expired: bigint; readonly held: bigint }

export function invalid(): never { throw new RooqxError("VALIDATION_ERROR"); }

/** Validates the trusted caller's scoped identifiers; authorization itself belongs to the caller. */
export function validateScope(scope: CreditScope): void {
  assertUuidV7(scope.projectId);
  assertUuidV7(scope.customerId);
  if (scope.environment !== "test" && scope.environment !== "live") invalid();
}

/** Validates stable operation identity and a bounded, nonempty reason without echoing input. */
export function validateCommand(command: CreditCommand): void {
  validateScope(command);
  assertUuidV7(command.groupId);
  if (typeof command.reason !== "string" || command.reason.trim().length === 0 ||
      command.reason.length > 256 || /[\x00-\x1f\x7f]/u.test(command.reason)) invalid();
}

export function columns(scope: CreditScope) {
  return {project_id: scope.projectId, environment: scope.environment, customer_id: scope.customerId};
}

/** Serializes all operations for one owner, before any dependent reads or locks. */
export async function lockCustomer(tx: CreditTransaction, scope: CreditScope): Promise<void> {
  validateScope(scope);
  const row = await tx.db.selectFrom("customers").select("id")
    .where("id", "=", scope.customerId).where("project_id", "=", scope.projectId)
    .where("environment", "=", scope.environment).forUpdate().executeTakeFirst();
  if (!row) invalid();
}

/** Locks all owner lots by ascending ID, then lets consumers choose expiry order. */
export async function lockLots(tx: CreditTransaction, scope: CreditScope): Promise<Lot[]> {
  return tx.db.selectFrom("credit_buckets").selectAll().where("project_id", "=", scope.projectId)
    .where("environment", "=", scope.environment).where("customer_id", "=", scope.customerId)
    .orderBy("id").forUpdate().execute();
}

/** One exact database instant, retained as text to avoid truncating PostgreSQL microseconds. */
export async function decisionTime(tx: CreditTransaction): Promise<string> {
  const row = await sql<{instant: string}>`select clock_timestamp()::text as instant`.execute(tx.db);
  if (!row.rows[0]) throw new RooqxError("INTERNAL_ERROR");
  return row.rows[0].instant;
}

/** Local duplicate guard; durable command reuse and outcome replay remain the caller's responsibility. */
export async function requireUnusedGroup(tx: CreditTransaction, command: CreditCommand): Promise<void> {
  const found = await tx.db.selectFrom("credit_ledger_entries").select("id")
    .where("project_id", "=", command.projectId).where("environment", "=", command.environment)
    .where("customer_id", "=", command.customerId).where("group_id", "=", command.groupId).executeTakeFirst();
  if (found) throw new RooqxError("IDEMPOTENCY_CONFLICT");
}

/** Appends signed postings in caller transaction; customer and affected lot locks must already be held. */
export async function post(tx: CreditTransaction, command: CreditCommand, instant: string,
  kind: Kind, movements: readonly {bucketId: string; delta: bigint}[]): Promise<void> {
  if (movements.length === 0) return;
  const row = await tx.db.selectFrom("credit_ledger_entries")
    .select(sql<string>`coalesce(max(sequence_no), 0)::text`.as("sequence"))
    .where("project_id", "=", command.projectId).where("environment", "=", command.environment)
    .where("customer_id", "=", command.customerId).executeTakeFirstOrThrow();
  let sequence = decodePgInt8(row.sequence);
  for (const movement of movements) {
    sequence += 1n;
    await tx.db.insertInto("credit_ledger_entries").values({
      id: generateUuidV7(), ...columns(command), bucket_id: movement.bucketId,
      group_id: command.groupId, sequence_no: encodePgInt8(sequence),
      effective_at: sql<Date>`${instant}::timestamptz`, delta: encodePgInt8(movement.delta),
      reason_code: command.reason, kind
    }).execute();
  }
}

/** Changes only a locked lot's remaining units; signed posting must commit in the same transaction. */
export async function decrease(tx: CreditTransaction, scope: CreditScope, lot: Lot, units: bigint): Promise<void> {
  const remaining = decodePgInt8(lot.remaining_units) - units;
  if (units <= 0n || remaining < 0n) throw new RooqxError("INTERNAL_ERROR");
  await tx.db.updateTable("credit_buckets").set({remaining_units: encodePgInt8(remaining)})
    .where("id", "=", lot.id).where("project_id", "=", scope.projectId)
    .where("environment", "=", scope.environment).where("customer_id", "=", scope.customerId).execute();
}

/** Creates an independent nonpurchase lot and initial posting; null expiry means perpetual. */
export async function grant(tx: CreditTransaction, command: CreditCommand, units: bigint,
  expiresAt: Date | null = null, kind: "grant" | "adjust_up" = "grant"): Promise<string> {
  validateCommand(command);
  assertPositivePrincipalMinor(units);
  if (kind !== "grant" && kind !== "adjust_up") invalid();
  if (expiresAt !== null && (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime()))) invalid();
  await lockCustomer(tx, command);
  await requireUnusedGroup(tx, command);
  const instant = await decisionTime(tx);
  if (expiresAt !== null && expiresAt.getTime() <= new Date(instant).getTime()) invalid();
  const id = generateUuidV7();
  await tx.db.insertInto("credit_buckets").values({
    id, ...columns(command), receipt_id: null, payment_id: null, original_units: encodePgInt8(units),
    remaining_units: encodePgInt8(units), created_at: sql<Date>`${instant}::timestamptz`, expires_at: expiresAt, held_at: null
  }).execute();
  await post(tx, command, instant, kind, [{bucketId: id, delta: units}]);
  return id;
}

/** Atomic grouped deduction or negative adjustment, with no postings on insufficient funds. */
export async function spend(tx: CreditTransaction, command: CreditCommand, units: bigint,
  kind: "spend" | "adjust_down" = "spend"): Promise<SpendResult> {
  validateCommand(command);
  assertPositivePrincipalMinor(units);
  if (kind !== "spend" && kind !== "adjust_down") invalid();
  await lockCustomer(tx, command);
  await lockLots(tx, command);
  await requireUnusedGroup(tx, command);
  const instant = await decisionTime(tx);
  // SQL compares exact timestamps and sorts expiry independently of the lock acquisition order.
  const eligible = await tx.db.selectFrom("credit_buckets").selectAll()
    .where("project_id", "=", command.projectId).where("environment", "=", command.environment)
    .where("customer_id", "=", command.customerId).where("held_at", "is", null)
    .where("remaining_units", ">", "0")
    .where(eb => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", sql<Date>`${instant}::timestamptz`)]))
    .orderBy(sql`expires_at asc nulls last`).orderBy("id").execute();
  const available = eligible.reduce((total, lot) => total + decodePgInt8(lot.remaining_units), 0n);
  if (available < units) return {status: "insufficient", available};
  const allocations: Allocation[] = [];
  let needed = units;
  for (const lot of eligible) {
    if (needed === 0n) break;
    const remaining = decodePgInt8(lot.remaining_units);
    const taken = needed < remaining ? needed : remaining;
    await decrease(tx, command, lot, taken);
    allocations.push({bucketId: lot.id, units: taken});
    needed -= taken;
  }
  await post(tx, command, instant, kind, allocations.map(a => ({bucketId: a.bucketId, delta: -a.units})));
  return {status: "applied", groupId: command.groupId, allocations};
}

/** Reads exact current balance under the customer lock; expired takes precedence over held. */
export async function balance(tx: CreditTransaction, scope: CreditScope): Promise<CreditBalance> {
  await lockCustomer(tx, scope);
  await lockLots(tx, scope);
  const instant = await decisionTime(tx);
  const result = await tx.db.selectFrom("credit_buckets").select([
    sql<string>`coalesce(sum(remaining_units) filter (where expires_at <= ${instant}::timestamptz), 0)::text`.as("expired"),
    sql<string>`coalesce(sum(remaining_units) filter (where (expires_at is null or expires_at > ${instant}::timestamptz) and held_at is not null), 0)::text`.as("held"),
    sql<string>`coalesce(sum(remaining_units) filter (where (expires_at is null or expires_at > ${instant}::timestamptz) and held_at is null), 0)::text`.as("available")
  ]).where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).executeTakeFirstOrThrow();
  return {available: decodePgNumericIntegral(result.available), expired: decodePgNumericIntegral(result.expired), held: decodePgNumericIntegral(result.held)};
}

/** Converts exact internal totals to public-safe numbers, rejecting overflow instead of rounding. */
export function publicBalance(value: CreditBalance) {
  return {available: toPublicSafeInteger(value.available), expired: toPublicSafeInteger(value.expired), held: toPublicSafeInteger(value.held)};
}

/** Ascending per-owner sequence cursor; callers retain the same scope across pages. */
export async function history(tx: CreditTransaction, scope: CreditScope, after = 0n, limit = 50) {
  if (typeof after !== "bigint" || after < 0n || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid();
  const cursor = encodePgInt8(after);
  await lockCustomer(tx, scope);
  const rows = await tx.db.selectFrom("credit_ledger_entries").selectAll()
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).where("sequence_no", ">", cursor)
    .orderBy("sequence_no").limit(limit + 1).execute();
  const entries = rows.slice(0, limit).map(row => ({...row, sequence_no: decodePgInt8(row.sequence_no), delta: decodePgInt8(row.delta)}));
  return {entries, nextCursor: rows.length > limit ? entries.at(-1)!.sequence_no : null};
}

/** Compares every locked lot with its immutable signed movements for restore/reconciliation callers. */
export async function reconcileLots(tx: CreditTransaction, scope: CreditScope) {
  await lockCustomer(tx, scope);
  const lots = await lockLots(tx, scope);
  const totals = await tx.db.selectFrom("credit_ledger_entries").select("bucket_id")
    .select(sql<string>`sum(delta)::text`.as("posted"))
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).groupBy("bucket_id").execute();
  const postings = new Map(totals.map(row => [row.bucket_id, decodePgNumericIntegral(row.posted)]));
  return lots.map(lot => ({bucketId: lot.id, remaining: decodePgInt8(lot.remaining_units),
    posted: postings.get(lot.id) ?? 0n, hasPostings: postings.has(lot.id)}));
}
