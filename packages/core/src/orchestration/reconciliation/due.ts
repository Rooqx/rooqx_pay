import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { observationAdmissionGapMs, type RepairScope, type RepairTx } from "./leases";

/** A due candidate is not a claim or evidence of failure. Recheck the row after admission. */
export interface DueCandidate {
  kind:"payment"|"refund"|"case"|"subscription";
  id:string;
  account_id:string|null;
  original_id:string|null;
  /** Exact UTC timestamp (microseconds); pass through unchanged as the next cursor. */
  due_at:string;
  /** Provider deadline reached, and (for ready-only discovery) admission appears available. */
  provider_due:boolean;
}

function discovery(scope:RepairScope,workClass:"money"|"subscriptions") {
  return workClass==="money" ? sql`
    SELECT 'payment' AS kind,a.id,a.account_id,a.reference AS original_id,
      least(CASE WHEN a.state IN ('sending','usable','uncertain','review','superseded') THEN coalesce(a.next_reconcile_at,a.created_at) ELSE 'infinity'::timestamptz END,coalesce(p.due_at,'infinity'::timestamptz)) AS provider_at,
      CASE WHEN a.state IN ('sending','usable','uncertain','review','superseded') AND NOT EXISTS (
        SELECT 1 FROM audit_logs l WHERE l.project_id=a.project_id AND l.environment=a.environment
        AND l.resource_ref=a.id::text AND l.action='payment.read.review'
      ) THEN coalesce(a.sent_at,a.created_at)+interval '72 hours' ELSE 'infinity'::timestamptz END AS review_at
    FROM provider_transactions a
    LEFT JOIN LATERAL (SELECT min(coalesce(next_reconcile_at,created_at)) AS due_at FROM payments
      WHERE project_id=a.project_id AND environment=a.environment AND attempt_id=a.id
      AND status IN ('pending','processing','uncertain','quarantined')) p ON true
    WHERE a.project_id=${scope.projectId} AND a.environment=${scope.environment}
      AND (a.state IN ('sending','usable','uncertain','review','superseded') OR p.due_at IS NOT NULL)
    UNION ALL
    SELECT 'refund',id,account_id,provider_ref,coalesce(next_reconcile_at,created_at),
      CASE WHEN NOT EXISTS (SELECT 1 FROM audit_logs l WHERE l.project_id=r.project_id AND l.environment=r.environment
        AND l.resource_ref=r.id::text AND l.action='refund.read.review')
      THEN coalesce(sent_at,created_at)+interval '72 hours' ELSE 'infinity'::timestamptz END
    FROM refunds r WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND status IN ('pending','sending','processing','uncertain','needs_attention')
    UNION ALL
    SELECT 'case',id,account_id,case_ref,coalesce(next_reconcile_at,created_at),
      CASE WHEN NOT EXISTS (SELECT 1 FROM audit_logs l WHERE l.project_id=c.project_id AND l.environment=c.environment
        AND l.resource_ref=c.id::text AND l.action='case.review.overdue') THEN deadline ELSE 'infinity'::timestamptz END
    FROM adjustment_cases c WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND state IN ('open','review') AND resolution IS NULL
  `:sql`
    SELECT 'subscription' AS kind,id,account_id,remote_id AS original_id,
      least(coalesce(next_reconcile_at,created_at),coalesce(trial_end,'infinity'::timestamptz),
        coalesce(cancel_at,'infinity'::timestamptz),coalesce(paid_through,'infinity'::timestamptz)) AS provider_at, 'infinity'::timestamptz AS review_at
    FROM subscriptions WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND state IN ('incomplete','trialing','active','past_due','paused')
  `;
}

/** Read a bounded, scoped page of money or subscription candidates.
 * Missing deadlines become due from creation time; payment aliases converge on the attempt.
 * This is a discovery query only, not a financial lock or peer inbox/hook claim.
 */
export async function dueCandidates(tx:RepairTx,scope:RepairScope, workClass:"money"|"subscriptions",
  limit:number, after?:{dueAt:string;id:string;kind:DueCandidate["kind"]}, readyOnly=false):Promise<DueCandidate[]> {
  if (!Number.isInteger(limit) || limit<1 || limit>25) throw new RooqxError("VALIDATION_ERROR");
  const candidates=discovery(scope,workClass);
  // pg decodes timestamptz to a millisecond Date. Keep the database's exact
  // timestamp in the cursor, but compare and order using the original typed value.
  // Both keys use UUIDs and fixed kinds, so the JSON encoding matches resourceKey.
  // Discovery is only a snapshot: observeResource still acquires and fences both leases.
  // A busy resource must not spend an admission or suppress its independently due local review.
  const providerReady=readyOnly?sql`(kind='case' OR NOT EXISTS (
    SELECT 1 FROM job_leases j WHERE j.project_id=${scope.projectId} AND j.environment=${scope.environment}
    AND (
      (j.job_key='resource:'||encode(sha256(convert_to('["'||work.account_id::text||'","account",""]','UTF8')),'hex')
        AND (j.lease_until>statement_timestamp() OR j.started_at+${observationAdmissionGapMs.account}*interval '1 millisecond'>statement_timestamp()))
      OR (work.kind IN ('payment','refund')
        AND j.job_key='resource:'||encode(sha256(convert_to('["'||work.account_id::text||'","'||work.kind||'","'||work.id::text||'"]','UTF8')),'hex')
        AND (j.lease_until>statement_timestamp() OR j.started_at+${observationAdmissionGapMs.resource}*interval '1 millisecond'>statement_timestamp()))
    )
  ))`:sql`true`;
  return (await sql<DueCandidate>`SELECT kind,id,account_id,original_id,
    provider_at<=statement_timestamp() AND provider_ready AS provider_due,
    CASE WHEN isfinite(candidates.due_at) THEN to_char(candidates.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
         ELSE candidates.due_at::text END AS due_at
    FROM (SELECT *,least(provider_at,review_at) AS due_at,${providerReady} AS provider_ready FROM (${candidates}) AS work) AS candidates
    WHERE candidates.due_at<=statement_timestamp()
    AND (provider_ready OR review_at<=statement_timestamp())
    ${after?sql`AND (candidates.due_at,id,kind)>(${after.dueAt}::timestamptz,${after.id}::uuid,${after.kind})`:sql``}
    ORDER BY candidates.due_at,id,kind LIMIT ${limit}`.execute(tx.db)).rows;
}

/** Count the same due predicate as discovery, without truncating the reported backlog. */
export async function dueBacklog(tx:RepairTx,scope:RepairScope,workClass:"money"|"subscriptions") {
  const row=(await sql<{remaining:string;oldest:Date|null}>`SELECT count(*)::text as remaining,min(due_at) as oldest
    FROM (SELECT least(provider_at,review_at) AS due_at FROM (${discovery(scope,workClass)}) AS work) AS candidates WHERE due_at<=clock_timestamp()`.execute(tx.db)).rows[0]!;
  return {remaining:Number(row.remaining),oldestAt:row.oldest?.getTime()??null};
}
