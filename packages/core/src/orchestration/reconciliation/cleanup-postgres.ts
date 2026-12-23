import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { lockPrivacyScope, privacyTransaction } from "../privacy/storage";
import type { RepairDb, RepairScope } from "./leases";
import type { CleanupStore, CleanupTarget } from "./cleanup";

type Candidate={kind:CleanupTarget["kind"];id:string;due_at:Date};

/** Scoped PG adapter. Requires the separately reviewed privacy schema and cleanup role.
 * Network retention is disabled unless the host supplies its approved window (at least 15 minutes).
 */
export function postgresCleanupStore(db:RepairDb,installationId:string,networkWindowMs?:number):CleanupStore {
  if(!installationId || (networkWindowMs!==undefined &&
    (!Number.isSafeInteger(networkWindowMs)||networkWindowMs<900000||networkWindowMs>2147483647)))
    throw new RooqxError("VALIDATION_ERROR");
  const network=networkWindowMs??null;
  // Cache expiry is set at completion, not command creation. Keep the deduplication row forever
  // until a separate, approved financial retention policy says otherwise.
  function candidates(scope:RepairScope) {
    const p=scope.projectId,e=scope.environment;
    return sql`WITH candidates AS (
      SELECT 'capability' AS kind,id,least(expires_at,revoked_at) AS due_at FROM checkout_tokens
        WHERE project_id=${p} AND environment=${e}
      UNION ALL SELECT 'session',id,least(expires_at,revoked_at) FROM admin_sessions
        WHERE project_id=${p} AND environment=${e}
      UNION ALL SELECT 'network',id,created_at+${network}::integer*interval '1 millisecond' FROM login_attempts
        WHERE project_id=${p} AND environment=${e} AND ${network}::integer IS NOT NULL
      UNION ALL SELECT 'cache',id,cache_until FROM idempotency_keys
        WHERE project_id=${p} AND environment=${e} AND safe_response IS NOT NULL
      UNION ALL SELECT 'diagnostic',id,least(expires_at,created_at+interval '30 days') FROM privacy_diagnostics
        WHERE project_id=${p} AND environment=${e}
    ), due AS (
      SELECT c.* FROM candidates c WHERE c.due_at<=clock_timestamp()
    )`;
  }
  function available(scope:RepairScope) {
    return sql`NOT EXISTS (SELECT 1 FROM privacy_holds h WHERE h.project_id=${scope.projectId}
      AND h.environment=${scope.environment} AND h.record_kind=d.kind AND h.record_id=d.id AND h.released_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM privacy_retries r WHERE r.project_id=${scope.projectId}
      AND r.environment=${scope.environment} AND r.record_kind=d.kind AND r.record_id=d.id AND r.next_at>clock_timestamp())`;
  }
  return {
    async next(tx,scope) {
      await lockPrivacyScope(tx,scope,installationId);
      const row=(await sql<Candidate>`${candidates(scope)} SELECT d.* FROM due d WHERE ${available(scope)}
        ORDER BY due_at,kind,id LIMIT 1`.execute(tx.db)).rows[0];
      return row?{kind:row.kind,id:row.id,dueAt:row.due_at.getTime()}:null;
    },
    async apply(tx,scope,target) {
      await lockPrivacyScope(tx,scope,installationId);
      const p=scope.projectId,e=scope.environment,id=target.id;
      const current=(await sql<Candidate>`${candidates(scope)} SELECT d.* FROM due d
        WHERE d.kind=${target.kind} AND d.id=${id} AND ${available(scope)}`.execute(tx.db)).rows[0];
      if(!current) return false;
      const scoped=sql`project_id=${p} AND environment=${e} AND id=${id}`;
      // Recheck the actual row's eligibility in the mutation; concurrent completion can change cache expiry.
      let query;
      switch(target.kind) {
        case "capability":query=sql`DELETE FROM checkout_tokens WHERE ${scoped} AND least(expires_at,revoked_at)<=clock_timestamp() RETURNING id`;break;
        case "session":query=sql`DELETE FROM admin_sessions WHERE ${scoped} AND least(expires_at,revoked_at)<=clock_timestamp() RETURNING id`;break;
        case "network":query=sql`DELETE FROM login_attempts WHERE ${scoped} AND created_at+${network}::integer*interval '1 millisecond'<=clock_timestamp() RETURNING id`;break;
        case "cache":query=sql`UPDATE idempotency_keys SET safe_response=NULL WHERE ${scoped} AND cache_until<=clock_timestamp() AND safe_response IS NOT NULL RETURNING id`;break;
        case "diagnostic":query=sql`DELETE FROM privacy_diagnostics WHERE ${scoped} AND least(expires_at,created_at+interval '30 days')<=clock_timestamp() RETURNING id`;break;
        default:throw new RooqxError("VALIDATION_ERROR");
      }
      const changed=(await query.execute(tx.db)).rows.length===1;
      await sql`DELETE FROM privacy_retries WHERE project_id=${p} AND environment=${e}
        AND record_kind=${target.kind} AND record_id=${id}`.execute(tx.db);
      return changed;
    },
    async retry(tx,scope,target) {
      await lockPrivacyScope(tx,scope,installationId);
      await sql`${candidates(scope)} INSERT INTO privacy_retries(project_id,environment,record_kind,record_id,next_at,failures)
        SELECT ${scope.projectId},${scope.environment},d.kind,d.id,clock_timestamp()+interval '1 minute',1
        FROM due d WHERE d.kind=${target.kind} AND d.id=${target.id}
        ON CONFLICT(project_id,environment,record_kind,record_id) DO UPDATE SET
          next_at=excluded.next_at,failures=least(privacy_retries.failures+1,1000000)`.execute(tx.db);
    },
    async backlog(scope,signal) {
      if(signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
      return privacyTransaction(db,async tx=>{
        await lockPrivacyScope(tx,scope,installationId);
        const row=(await sql<{remaining:string;oldest_at:Date|null}>`${candidates(scope)}
          SELECT count(*)::text AS remaining,min(due_at) AS oldest_at FROM due`.execute(tx.db)).rows[0]!;
        if(signal.aborted || !Number.isSafeInteger(Number(row.remaining))) throw new RooqxError("OUTCOME_UNKNOWN");
        return {remaining:Number(row.remaining),oldestAt:row.oldest_at?.getTime()??null};
      });
    }
  };
}
