import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { RepairScope, RepairTx } from "./leases";

/** A due candidate is not a claim or evidence of failure. Recheck the row after admission. */
export interface DueCandidate {
  kind:"payment"|"refund"|"case"|"subscription";
  id:string;
  account_id:string|null;
  original_id:string|null;
  /** Exact UTC timestamp (microseconds); pass through unchanged as the next cursor. */
  due_at:string;
}

/** Read a bounded, scoped page of money or subscription candidates.
 * Missing deadlines become due from creation time; payment aliases converge on the attempt.
 * This is a discovery query only, not a financial lock or peer inbox/hook claim.
 */
export async function dueCandidates(tx:RepairTx,scope:RepairScope, workClass:"money"|"subscriptions",
  limit:number, after?:{dueAt:string;id:string;kind:DueCandidate["kind"]}):Promise<DueCandidate[]> {
  if (!Number.isInteger(limit) || limit<1 || limit>25) throw new RooqxError("VALIDATION_ERROR");
  const candidates=workClass==="money" ? sql`
    SELECT 'payment' AS kind,a.id,a.account_id,a.reference AS original_id,
      least(CASE WHEN a.state IN ('sending','usable','uncertain','review','superseded') THEN coalesce(a.next_reconcile_at,a.created_at) ELSE 'infinity'::timestamptz END,coalesce(p.due_at,'infinity'::timestamptz)) AS due_at
    FROM provider_transactions a
    LEFT JOIN LATERAL (SELECT min(coalesce(next_reconcile_at,created_at)) AS due_at FROM payments
      WHERE project_id=a.project_id AND environment=a.environment AND attempt_id=a.id
      AND status IN ('pending','processing','uncertain','quarantined')) p ON true
    WHERE a.project_id=${scope.projectId} AND a.environment=${scope.environment}
      AND (a.state IN ('sending','usable','uncertain','review','superseded') OR p.due_at IS NOT NULL)
    UNION ALL
    SELECT 'refund',id,account_id,provider_ref,coalesce(next_reconcile_at,created_at)
    FROM refunds WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND status IN ('pending','sending','processing','uncertain','needs_attention')
    UNION ALL
    SELECT 'case',id,account_id,case_ref,least(coalesce(next_reconcile_at,created_at),deadline)
    FROM adjustment_cases WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND state='open'
  `:sql`
    SELECT 'subscription' AS kind,id,account_id,remote_id AS original_id,
      least(coalesce(next_reconcile_at,created_at),coalesce(trial_end,'infinity'::timestamptz),
        coalesce(cancel_at,'infinity'::timestamptz),coalesce(paid_through,'infinity'::timestamptz)) AS due_at
    FROM subscriptions WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND state IN ('incomplete','trialing','active','past_due','paused')
  `;
  // pg decodes timestamptz to a millisecond Date. Keep the database's exact
  // timestamp in the cursor, but compare and order using the original typed value.
  return (await sql<DueCandidate>`SELECT kind,id,account_id,original_id,
    CASE WHEN isfinite(candidates.due_at) THEN to_char(candidates.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
         ELSE candidates.due_at::text END AS due_at
    FROM (${candidates}) AS candidates WHERE candidates.due_at<=clock_timestamp()
    ${after?sql`AND (candidates.due_at,id,kind)>(${after.dueAt}::timestamptz,${after.id}::uuid,${after.kind})`:sql``}
    ORDER BY candidates.due_at,id,kind LIMIT ${limit}`.execute(tx.db)).rows;
}
