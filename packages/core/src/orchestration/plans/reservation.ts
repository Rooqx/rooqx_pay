import { types } from "node:util";
import { sql } from "kysely";
import { decodePlan } from "../../domain/subscriptions/plans";
import { isRooqxError, RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../infra/database/transaction";
import { claimCommand, releaseCommand, renewCommand, type CommandLease } from "../idempotency/commands";
import { exactReservationObject, planReservationCommand, sameReservationApproval,
  snapshotReservationApproval, snapshotReservationRequest, snapshotReservationScope,
  type PlanReservationApproval, type PlanReservationRequest, type PlanReservationScope } from "./reservation-intent";

type Tx = DatabaseTransaction<DatabaseSchema>;

/** Trusted server-only binding. The resolver must authenticate and check live approval on every
 * call using local server state/database only. No network or provider capabilities inside a transaction.
 */
export interface PlanReservationContext {
  readonly scope: PlanReservationScope;
  readonly database: DatabaseClient<DatabaseSchema>;
  readonly authorize: (tx: Tx, scope: PlanReservationScope, request: PlanReservationRequest) =>
    Promise<PlanReservationApproval | null>;
}

export type PlanReservationResult =
  | {readonly status: "reserved"; readonly lease: CommandLease}
  | {readonly status: "busy" | "conflict" | "outcome_unknown" | "rolled_back" | "recovery_required"}
  | {readonly status: "unavailable"; readonly reason: "invalid_request" | "not_authorized" | "stale_predecessor" | "local_unavailable"};

type Reason = Extract<PlanReservationResult, {status: "unavailable"}>["reason"];
const unavailable = (reason: Reason): PlanReservationResult => ({status: "unavailable", reason});

/** Observe only the installed account; the runtime role cannot update or row-lock credential tables. */
export async function verifiedAccount(tx: Tx, s: PlanReservationScope): Promise<string | undefined> {
  // PostgreSQL compares verification time at full precision. Keep the exact timestamp text
  // for the second observation rather than rounding a changed verification to JS milliseconds.
  const row = await tx.db.selectFrom("merchant_provider_accounts")
    .select(sql<string>`verified_at::text`.as("verified_at_exact"))
    .where("project_id", "=", s.projectId).where("environment", "=", s.environment).where("id", "=", s.accountId)
    .where("provider", "=", s.provider).where("merchant_ref", "=", s.merchantRef)
    .where("disabled_at", "is", null).where("verified_at", "<=", sql<Date>`clock_timestamp()`)
    .executeTakeFirst();
  return row?.verified_at_exact;
}

/** Verify the latest actual immutable scoped row, never infer absence from a query/decoding error. */
export async function predecessorCurrent(tx: Tx, a: Pick<PlanReservationApproval, "scope" | "terms" | "predecessor">): Promise<boolean> {
  const s = a.scope, t = a.terms;
  const latest = await tx.db.selectFrom("provider_plans").selectAll()
    .where("project_id", "=", s.projectId).where("environment", "=", s.environment)
    .where("account_id", "=", s.accountId).where("plan_key", "=", t.planKey)
    .orderBy("revision", "desc").limit(1).executeTakeFirst();
  if (a.predecessor === null) return latest === undefined && t.revision === 1;
  if (!latest) return false;
  const p = decodePlan(latest);
  return p.id === a.predecessor.revisionId && p.revision === a.predecessor.revision &&
    t.revision === p.revision + 1;
}

/** Command row must be locked first; this serializes all local revisions of a scoped plan. */
export async function lockReservationPlan(tx: Tx, scope: PlanReservationScope, planKey: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["plan.reservation.v1", tx.schema,
    scope.projectId, scope.environment, scope.accountId, planKey])}, 0))`.execute(tx.db);
}

/** Reserve only a local command. A reservation is never dispatch permission. Unknown commit or
 * cleanup means lookup later using the same approved natural identity, never mint a new key.
 */
export async function reservePlanRevision(context: PlanReservationContext, input: unknown): Promise<PlanReservationResult> {
  let scope: PlanReservationScope, request: PlanReservationRequest;
  let database: DatabaseClient<DatabaseSchema>, authorize: PlanReservationContext["authorize"];
  try {
    if (!exactReservationObject(context, ["scope", "database", "authorize"]) ||
        typeof context.authorize !== "function" || types.isProxy(context.authorize)) return unavailable("invalid_request");
    scope = snapshotReservationScope(context.scope);
    request = snapshotReservationRequest(input);
    database = context.database;
    authorize = context.authorize;
  } catch { return unavailable("invalid_request"); }

  let rejected: Reason | undefined;
  try {
    const result = await runTransaction(database, {maxRetries: 0}, async tx => {
      await sql`SET LOCAL statement_timeout = '5s'`.execute(tx.db);
      await sql`SET LOCAL lock_timeout = '4s'`.execute(tx.db);
      const resolve = async (): Promise<PlanReservationApproval | undefined> => {
        try {
          const approved = snapshotReservationApproval(await authorize(tx, scope, request), scope, request);
          return approved.expiresAtMs > (await tx.readClockTimestamp()).getTime() ? approved : undefined;
        } catch { return undefined; }
      };
      const approved = await resolve();
      if (!approved) return unavailable("not_authorized");
      const verified = await verifiedAccount(tx, scope);
      if (verified === undefined) return unavailable("not_authorized");
      const command = planReservationCommand(approved);

      const current = async () => {
        const a = await resolve();
        if (!a || !sameReservationApproval(approved, a) || await verifiedAccount(tx, scope) !== verified) return false;
        return a.expiresAtMs > (await tx.readClockTimestamp()).getTime();
      };
      // claimCommand owns the natural-key unique row lock, generations and required audit.
      // It authorizes before looking up even an existing command. The final fence below covers its lock wait.
      const claim = await claimCommand(tx, command, {
        async authorize() {
          if (await current()) return {scope: {projectId: command.projectId, environment: command.environment,
            ownerScope: command.ownerScope, operationKind: command.operationKind}, actorRef: scope.operatorId};
          rejected = "not_authorized";
          return null;
        },
        async validateReplay() {
          // This checkpoint never binds a verified created resource. Even an apparent terminal
          // result is not proof of the exact original resource; retain the helper's replay audit.
          await current();
          return "missing";
        }
      });
      if (claim.kind === "blocked" || claim.kind === "replay") {
        // Do not throw on an authorized blocked result; its audit must commit.
        if (!await current()) return unavailable("not_authorized");
        if (claim.kind === "replay") return {status: "outcome_unknown"} as const;
        if (claim.error.code === "IDEMPOTENCY_CONFLICT") return {status: "conflict"} as const;
        if (claim.error.code === "IDEMPOTENCY_IN_PROGRESS") return {status: "busy"} as const;
        return {status: "outcome_unknown"} as const;
      }

      const reject = (reason: Reason): never => {
        // Roll back an invalid newly admitted lease and its audit together; no claimed work survives.
        rejected = reason;
        throw new RooqxError("VALIDATION_ERROR");
      };
      // Command first, then a transaction-scoped plan lock shared by all revisions of that plan.
      // This serializes reservation observations without granting writes on protected account/plan rows.
      // A future writer must use this fence and a fresh predecessor CAS before binding any resource.
      await lockReservationPlan(tx, scope, request.planKey);
      if (!await current()) reject("not_authorized");
      if (claim.kind === "recover") {
        // Possible prior send: no executable reservation. This stage cannot recover/bind resources.
        // Release through the existing fenced helper, keeping the pending state and identity.
        await releaseCommand(tx, claim.lease);
        return {status: "recovery_required"} as const;
      }
      if (!await predecessorCurrent(tx, approved)) reject("stale_predecessor");
      // Check live approval, exact account verification and DB expiry after waits and immediately
      // before admission. No remote work takes place even if this commit is later lost.
      if (!await current()) reject("not_authorized");
      // A slow local authorization cannot turn an elapsed generation into a reservation.
      // Renewal is fenced by the existing lease helper and runs before the commit, never in a timer.
      await renewCommand(tx, claim.lease);
      if (approved.expiresAtMs <= (await tx.readClockTimestamp()).getTime()) reject("not_authorized");
      return {status: "reserved", lease: claim.lease} as const;
    });
    if (result.status === "outcome_unknown" || (result.status === "committed" && result.cleanupFailed)) return {status: "outcome_unknown"};
    if (result.status === "rolled_back") return {status: "rolled_back"};
    return result.value;
  } catch (error) {
    if (isRooqxError(error) && error.code === "OUTCOME_UNKNOWN") return {status: "outcome_unknown"};
    // No uncontrolled exception or payload escapes. No lease is returned on any error.
    return unavailable(rejected ?? "local_unavailable");
  }
}
