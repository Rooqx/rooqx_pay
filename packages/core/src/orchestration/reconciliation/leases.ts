import type {CheckoutRecoveryOwner} from "./ownership";
import { createHash } from "node:crypto";
import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";

/** Scope must be resolved by trusted server code, not by a browser or provider. */
export interface RepairScope { readonly projectId: string; readonly environment: "test" | "live";readonly checkoutOwner?:CheckoutRecoveryOwner }
export type RepairDb = DatabaseClient<DatabaseSchema>;
export type RepairTx = DatabaseTransaction<DatabaseSchema>;

/** Opaque generation token for an individual admission; never reuse after release. */
export interface RepairLease extends RepairScope {
  readonly id: string;
  readonly owner: string;
  readonly generation: string;
  readonly nextClass: number;
}
export type RepairError = "partial_failure" | "deadline" | "unavailable" | "rate_limited" | "review";

function ms(value: number, minimum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > 3600000) throw new RooqxError("VALIDATION_ERROR");
}

/** Shared observation admission gaps in milliseconds, used by discovery and the lease recheck. */
export const observationAdmissionGapMs = {account:1000,resource:3000} as const;

/** Stable key for a canonical resource or account. Callers resolve aliases before admission. */
export function resourceKey(accountId: string, kind: string, originalId: string): string {
  return "resource:" + createHash("sha256").update(JSON.stringify([accountId,kind,originalId])).digest("hex");
}

async function committed<T>(db: RepairDb, work: (tx: RepairTx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}

/** Acquire a scoped generation using database time; gap and TTL are milliseconds.
 * A released resource still observes its last admission gap. Default job TTL is 90 seconds.
 * For the sweep only, rotateOnAcquire advances the persisted class before returning
 * the previous first class, even if the caller crashes immediately after admission.
 */
export async function acquireLease(db: RepairDb, input: RepairScope, key: string, ttlMs = 90000, gapMs = 0, rotateOnAcquire = false): Promise<RepairLease | null> {
  const scope = {...input};
  assertUuidV7(scope.projectId);
  if (!["test","live"].includes(scope.environment) || !key || key.length > 128) throw new RooqxError("VALIDATION_ERROR");
  ms(ttlMs,1);
  ms(gapMs,0);
  const owner = generateUuidV7();
  return committed(db, async tx => {
    // PostgreSQL serializes competing inserts and rechecks the predicate after waiting.
    const row = (await sql<{id:string; generation:string; next_class:number}>`
      INSERT INTO job_leases (id, project_id, environment, job_key, generation, lease_owner, lease_until, started_at, next_class)
      VALUES (${generateUuidV7()}, ${scope.projectId}, ${scope.environment}, ${key}, 1, ${owner},
        clock_timestamp() + ${ttlMs} * interval '1 millisecond', clock_timestamp(), ${rotateOnAcquire?1:0})
      ON CONFLICT (project_id, environment, job_key) DO UPDATE SET
        generation = job_leases.generation + 1, lease_owner = EXCLUDED.lease_owner,
        lease_until = clock_timestamp() + ${ttlMs} * interval '1 millisecond', started_at = clock_timestamp(),
        next_class = CASE WHEN ${rotateOnAcquire} THEN (job_leases.next_class+1)%5 ELSE job_leases.next_class END
      WHERE (job_leases.lease_until IS NULL OR job_leases.lease_until <= clock_timestamp())
        AND (job_leases.started_at IS NULL OR job_leases.started_at + ${gapMs} * interval '1 millisecond' <= clock_timestamp())
      RETURNING id, generation, CASE WHEN ${rotateOnAcquire} THEN (next_class+4)%5 ELSE next_class END AS next_class
    `.execute(tx.db)).rows[0];
    return row ? {...scope,id:row.id,owner,generation:row.generation,nextClass:row.next_class} : null;
  });
}

function fence(tx: RepairTx, lease: RepairLease) {
  return tx.db.selectFrom("job_leases").select(["id","lease_until"])
    .where("id","=",lease.id).where("project_id","=",lease.projectId).where("environment","=",lease.environment)
    .where("lease_owner","=",lease.owner).where("generation","=",lease.generation);
}

/** Renew only a still-current, unexpired lease. Expired workers must reacquire. */
export async function heartbeat(db: RepairDb, lease: RepairLease, ttlMs = 90000): Promise<boolean> {
  ms(ttlMs,1);
  return committed(db,async tx => {
    const row = await fence(tx,lease).forUpdate().executeTakeFirst();
    const now = await tx.readClockTimestamp();
    if (!row?.lease_until || row.lease_until <= now) return false;
    await tx.db.updateTable("job_leases").set({lease_until:new Date(now.getTime()+ttlMs)})
      .where("id","=",row.id).execute();
    return true;
  });
}

/** Release or finish only while owned. Optional cooldown honors a provider retry hint. */
export async function releaseLease(db: RepairDb, lease: RepairLease, finish?: {nextClass:number; error:RepairError|null}, cooldownMs = 0): Promise<boolean> {
  // Retry-After is not a lease TTL. A valid long provider cooldown must not be shortened.
  if(!Number.isSafeInteger(cooldownMs) || cooldownMs<0 || cooldownMs>8_640_000_000_000_000) throw new RooqxError("VALIDATION_ERROR");
  if (finish && (!Number.isInteger(finish.nextClass) || finish.nextClass < 0 || finish.nextClass > 4 ||
    (finish.error !== null && !["partial_failure","deadline","unavailable","rate_limited","review"].includes(finish.error)))) throw new RooqxError("VALIDATION_ERROR");
  return committed(db,async tx => {
    const row = await fence(tx,lease).forUpdate().executeTakeFirst();
    const now = await tx.readClockTimestamp();
    if (!row?.lease_until || row.lease_until <= now) return false;
    await tx.db.updateTable("job_leases").set({
      lease_owner:null, lease_until:new Date(Math.min(8_640_000_000_000_000,now.getTime()+cooldownMs)),
      ...(finish ? {next_class:finish.nextClass,last_error_code:finish.error,
        ...(finish.error === null ? {last_success_at:now} : {})} : {})
    }).where("id","=",row.id).execute();
    return true;
  });
}

/** Execute a DATABASE-ONLY callback under all fences, in stable ID order.
 * The callback must re-read the domain state under its canonical locks before applying evidence.
 * A stale or expired fence rolls back the whole unit; no HTTP in this transaction.
 */
export async function withFence<T>(db: RepairDb, leases: readonly RepairLease[], work: (tx: RepairTx) => Promise<T>): Promise<T> {
  const tokens = leases.map(l=>({...l})).sort((a,b)=>a.id.localeCompare(b.id));
  if (!tokens.length || tokens.some(l=>l.projectId!==tokens[0]!.projectId || l.environment!==tokens[0]!.environment)) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  return committed(db,async tx => {
    const expiries: Date[] = [];
    for (const token of tokens) {
      const row = await fence(tx,token).forUpdate().executeTakeFirst();
      if (!row?.lease_until) throw new RooqxError("OUTCOME_UNKNOWN");
      expiries.push(row.lease_until);
    }
    const check = async () => {
      const now = await tx.readClockTimestamp();
      if (expiries.some(expiry=>expiry<=now)) throw new RooqxError("OUTCOME_UNKNOWN");
    };
    await check();
    const result = await work(tx);
    // Lock waits in the domain callback can cross expiry even if admission was valid.
    await check();
    return result;
  });
}
