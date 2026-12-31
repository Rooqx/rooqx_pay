import {bulkAttemptPartition,bulkCasePartition,repairJobKey} from "./ownership";
import { sql } from "kysely";
import { generateUuidV7 } from "../../infra/database/uuid";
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
  /** Ready traversal ordering metadata; absent from chronological diagnostic reads. */
  ready_rank?:number;
  preferred_lane?:"dated"|"missing"|null;
}

function discovery(scope:RepairScope,workClass:"money"|"subscriptions") {
  return workClass==="money" ? sql`
    SELECT 'payment' AS kind,a.id,a.account_id,a.reference AS original_id,
      least(CASE WHEN a.state IN ('sending','usable','uncertain','review','superseded') THEN coalesce(a.next_reconcile_at,a.created_at) ELSE 'infinity'::timestamptz END,coalesce(p.due_at,'infinity'::timestamptz)) AS provider_at,
      CASE WHEN a.state IN ('sending','usable','uncertain','review','superseded') AND NOT EXISTS (
        SELECT 1 FROM audit_logs l WHERE l.project_id=a.project_id AND l.environment=a.environment
        AND l.resource_ref=a.id::text AND l.action='payment.read.review'
      ) THEN coalesce(a.sent_at,a.created_at)+interval '72 hours' ELSE 'infinity'::timestamptz END AS review_at,
      ((a.state IN ('sending','usable','uncertain','review','superseded') AND a.next_reconcile_at IS NULL)
        OR coalesce(p.missing_date,false)) AS missing_date
    FROM provider_transactions a
    -- Aggregate the same scoped pending payments once, rather than scanning the
    -- dense payment cohort per attempt. The original due age and missing-date
    -- lane remain unchanged, including attempts with no pending payment.
    LEFT JOIN (SELECT attempt_id,min(coalesce(next_reconcile_at,created_at)) AS due_at,
      bool_or(next_reconcile_at IS NULL) AS missing_date FROM payments
      WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND status IN ('pending','processing','uncertain','quarantined')
      GROUP BY attempt_id) p ON p.attempt_id=a.id
    WHERE a.project_id=${scope.projectId} AND a.environment=${scope.environment}
      AND (a.state IN ('sending','usable','uncertain','review','superseded') OR p.due_at IS NOT NULL) AND ${bulkAttemptPartition("a",scope,scope.checkoutOwner)}
    UNION ALL
    SELECT 'refund',id,account_id,provider_ref,coalesce(next_reconcile_at,created_at),
      CASE WHEN NOT EXISTS (SELECT 1 FROM audit_logs l WHERE l.project_id=r.project_id AND l.environment=r.environment
        AND l.resource_ref=r.id::text AND l.action='refund.read.review')
      THEN coalesce(sent_at,created_at)+interval '72 hours' ELSE 'infinity'::timestamptz END, next_reconcile_at IS NULL
    FROM refunds r WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND status IN ('pending','sending','processing','uncertain','needs_attention') AND ${!scope.checkoutOwner}
    UNION ALL
    SELECT 'case',id,account_id,case_ref,coalesce(next_reconcile_at,created_at),
      CASE WHEN NOT EXISTS (SELECT 1 FROM audit_logs l WHERE l.project_id=c.project_id AND l.environment=c.environment
        AND l.resource_ref=c.id::text AND l.action='case.review.overdue') THEN deadline ELSE 'infinity'::timestamptz END, next_reconcile_at IS NULL
    FROM adjustment_cases c WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND state IN ('open','review') AND resolution IS NULL AND ${bulkCasePartition("c",scope,scope.checkoutOwner)}
  `:sql`
    SELECT 'subscription' AS kind,id,account_id,remote_id AS original_id,
      least(coalesce(next_reconcile_at,created_at),coalesce(trial_end,'infinity'::timestamptz),
        coalesce(cancel_at,'infinity'::timestamptz),coalesce(paid_through,'infinity'::timestamptz)) AS provider_at, 'infinity'::timestamptz AS review_at, next_reconcile_at IS NULL AS missing_date
    FROM subscriptions WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND state IN ('incomplete','trialing','active','past_due','paused') AND ${!scope.checkoutOwner}
  `;
}

export type DueLane = "all"|"urgent"|"dated"|"missing";
type ChronologicalCursor = {dueAt:string;id:string;kind:DueCandidate["kind"]};
/** Sweep-local continuation: rank 0 is urgent, then preferred and other normal lane. */
export type ReadyDueCursor = ChronologicalCursor & {rank:number;preferred:"dated"|"missing"|null};

/** Derive the continuation from the last selected lane, not the last chronological row.
 * Pages still display in chronological order for existing consumers.
 */
export function readyDueCursor(page:readonly DueCandidate[]):ReadyDueCursor {
  let tail:DueCandidate|undefined;
  for(const row of page){
    if(row.ready_rank===undefined || row.preferred_lane===undefined) throw new RooqxError("VALIDATION_ERROR");
    if(!tail || row.ready_rank>=tail.ready_rank!)tail=row;
  }
  if(!tail)throw new RooqxError("VALIDATION_ERROR");
  return {dueAt:tail.due_at,id:tail.id,kind:tail.kind,rank:tail.ready_rank!,preferred:tail.preferred_lane!};
}

/** Build the exact scoped discovery statement for execution or PostgreSQL plan measurement. */
export function dueCandidateStatement(scope:RepairScope, workClass:"money"|"subscriptions",
  limit:number, after?:{dueAt:string;id:string;kind:DueCandidate["kind"]}, readyOnly=false, lane:DueLane="all") {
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
  return sql<DueCandidate>`SELECT kind,id,account_id,original_id,
    provider_at<=statement_timestamp() AND provider_ready AS provider_due,
    CASE WHEN isfinite(candidates.due_at) THEN to_char(candidates.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
         ELSE candidates.due_at::text END AS due_at
    FROM (SELECT *,least(provider_at,review_at) AS due_at,${providerReady} AS provider_ready FROM (${candidates}) AS work) AS candidates
    WHERE candidates.due_at<=statement_timestamp()
    AND (provider_ready OR review_at<=statement_timestamp())
    ${lane==="urgent"?sql`AND review_at<=statement_timestamp()`:lane==="missing"?sql`AND missing_date AND review_at>statement_timestamp()`:lane==="dated"?sql`AND NOT missing_date AND review_at>statement_timestamp()`:sql``}
    ${after?sql`AND (candidates.due_at,id,kind)>(${after.dueAt}::timestamptz,${after.id}::uuid,${after.kind})`:sql``}
    ORDER BY candidates.due_at,id,kind LIMIT ${limit}`;
}

/** Build the exact fair selector. All three disjoint lanes share a READ COMMITTED
 * statement snapshot, so a concurrent deadline change cannot duplicate a row.
 * The rotation is advisory scheduling state, never a financial claim.
 */
export function readyDueCandidateStatement(scope:RepairScope,workClass:"money"|"subscriptions",
  limit:number,after?:ReadyDueCursor) {
  if(after && (![0,1,2].includes(after.rank) || (after.preferred!==null && after.preferred!=="dated" && after.preferred!=="missing")
    || (after.rank>0 && after.preferred===null)))throw new RooqxError("VALIDATION_ERROR");
  const rank=(lane:"dated"|"missing")=>after?.preferred===lane?1:2;
  const active=(lane:"dated"|"missing")=>!after || after.rank===0 || rank(lane)>=after.rank;
  const key=(lane:"dated"|"missing")=>after && after.rank>0 && rank(lane)===after.rank?after:undefined;
  const urgent=dueCandidateStatement(scope,workClass,limit,after?.rank===0?after:undefined,true,"urgent");
  const dated=dueCandidateStatement(scope,workClass,limit,key("dated"),true,"dated");
  const missing=dueCandidateStatement(scope,workClass,limit,key("missing"),true,"missing");
  // Do not advance the normal turn when urgent work consumes the page. History
  // and urgent-only sweeps must not systematically steal a missing-date turn.
  return sql<DueCandidate>`
    WITH urgent AS MATERIALIZED (SELECT * FROM (${urgent}) AS u WHERE ${!after || after.rank===0}),
    rotation AS (
      INSERT INTO job_leases (id,project_id,environment,job_key,generation)
      SELECT ${generateUuidV7()},${scope.projectId},${scope.environment},${scope.checkoutOwner?repairJobKey(scope.checkoutOwner)+":"+workClass:"repair:due:"+workClass},1
      WHERE ${after?.preferred==null} AND (SELECT count(*) FROM urgent)<${limit}
      ON CONFLICT (project_id,environment,job_key) DO UPDATE SET generation=job_leases.generation+1
      RETURNING CASE WHEN generation%2=0 THEN 'missing' ELSE 'dated' END AS preferred
    ), preference AS (
      SELECT coalesce(${after?.preferred??null}::text,(SELECT preferred FROM rotation)) AS preferred
    ), lanes AS (
      SELECT u.*,0 AS ready_rank FROM urgent u
      UNION ALL
      SELECT d.*,CASE WHEN p.preferred='dated' THEN 1 ELSE 2 END
      FROM preference p CROSS JOIN LATERAL (SELECT * FROM (${dated}) AS d
        WHERE ${active("dated")} AND p.preferred IS NOT NULL AND (SELECT count(*) FROM urgent)<${limit}) d
      UNION ALL
      SELECT m.*,CASE WHEN p.preferred='missing' THEN 1 ELSE 2 END
      FROM preference p CROSS JOIN LATERAL (SELECT * FROM (${missing}) AS m
        WHERE ${active("missing")} AND p.preferred IS NOT NULL AND (SELECT count(*) FROM urgent)<${limit}) m
    ), picked AS (
      SELECT * FROM lanes ORDER BY ready_rank,due_at::timestamptz,id,kind LIMIT ${limit}
    )
    SELECT picked.*,p.preferred AS preferred_lane FROM picked CROSS JOIN preference p
    ORDER BY due_at::timestamptz,id,kind`;
}

/** Read a bounded scoped page. Chronological reads use the timestamp/id/kind
 * cursor; ready traversals must use readyDueCursor to preserve the lane order.
 * Pages are snapshots, not claims; changing rows may be revisited in later sweeps.
 */
export async function dueCandidates(tx:RepairTx,scope:RepairScope,workClass:"money"|"subscriptions",
  limit:number, after?:ChronologicalCursor|ReadyDueCursor, readyOnly=false):Promise<DueCandidate[]> {
  if(!readyOnly)return (await dueCandidateStatement(scope,workClass,limit,after).execute(tx.db)).rows;
  if(after && !("rank" in after))throw new RooqxError("VALIDATION_ERROR");
  return (await readyDueCandidateStatement(scope,workClass,limit,after).execute(tx.db)).rows;
}

/** Exact untruncated backlog statement, including work hidden by admission cooldowns. */
export function dueBacklogStatement(scope:RepairScope,workClass:"money"|"subscriptions") {
  return sql<{remaining:string;oldest:Date|null}>`SELECT count(*)::text as remaining,min(due_at) as oldest
    FROM (SELECT least(provider_at,review_at) AS due_at FROM (${discovery(scope,workClass)}) AS work) AS candidates WHERE due_at<=statement_timestamp()`;
}

/** Count the same due predicate as discovery without truncating the reported backlog. */
export async function dueBacklog(tx:RepairTx,scope:RepairScope,workClass:"money"|"subscriptions") {
  const row=(await dueBacklogStatement(scope,workClass).execute(tx.db)).rows[0]!;
  return {remaining:Number(row.remaining),oldestAt:row.oldest?.getTime()??null};
}
