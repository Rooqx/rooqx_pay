import { sql } from "kysely";
import { generateUuidV7 } from "../../infra/database/uuid";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import { caseEvidenceSchema } from "../../domain/payments/case-input";
import { lockCustomer } from "../../domain/checkout/orders";
import type { CaseEvidence, CaseScope } from "../../domain/payments/cases";
import { RooqxError } from "../../foundation/errors";
import { committed } from "../webhooks/inbox";
import { acquireLease, releaseLease, withFence, observationAdmissionGapMs, type RepairDb, type RepairScope, type RepairTx, type RepairLease } from "./leases";
import { observeResource } from "./observation";
import type { WorkContext, WorkCounts } from "./runner";

const interval=24*3600000;
const stream="case-history";
const transientDelay=60000;
const evidenceDelay=3600000;
const key=(account:string)=>"coverage:case-history:"+account;

/** Host-qualified listing reader. Cursor binds the fixed provider snapshot; complete pages
 * alone advance the rolling watermark. No credentials, URLs or customer hints in the cursor.
 */
export interface CaseHistoryReader {
  /** The built-in owner adapter requires current credential metadata before and after I/O. */
  qualified?:true;
  readPage(input:{binding:Readonly<MerchantBinding>;since:Date;cursor:string|null;credentialVersion?:number;deadline:number;signal:AbortSignal}):
    Promise<{kind:"unsupported"}|{kind:"page";records:readonly CaseEvidence[];nextCursor:string|null;coveredThrough:Date}>;
  /** Database-only Task 030 import contract. Resolve existing cases under canonical locks,
   * claim before updating existing evidence, and deduplicate provider ID/revision. Must
   * commit in this transaction, not call the public transaction-owning case service.
   * Return blocked only for a persistent evidence issue and deferred for temporary
   * authority/claim contention. Throw infrastructure failures; never conflate them.
   */
  importCase(tx:RepairTx,scope:Readonly<CaseScope>,evidence:Readonly<CaseEvidence>):Promise<"applied"|"replayed"|"deferred"|"blocked">;
  /** Optional qualified case-specific reader. A trusted implementation owns Task 030
   * observation claims and must fence imports through context.commit/its resource claims.
   * No listing or case-read capability is enabled by this seam.
   */
  revisitCase?(context:WorkContext,caseId:string):Promise<WorkCounts>;
}

/** Current API metadata only; external credential proof/transport remains the qualified owner's responsibility. */
export async function currentCredential(tx:RepairTx,b:MerchantBinding) {
  const now=await tx.readClockTimestamp();
  const account=await tx.db.selectFrom("merchant_provider_accounts").select("id")
    .where("project_id","=",b.projectId).where("environment","=",b.environment).where("id","=",b.accountId)
    .where("merchant_ref","=",b.merchantRef).where("provider","=",b.provider)
    .where("verified_at","is not",null).where("disabled_at","is",null).executeTakeFirst();
  if(!account) return undefined;
  const rows=await tx.db.selectFrom("credential_versions").select("version").where("project_id","=",b.projectId)
    .where("environment","=",b.environment).where("account_id","=",b.accountId).where("purpose","=","api")
    .where("activated_at","<=",now).where("valid_until","is",null).where("revoked_at","is",null).execute();
  return rows.length===1?rows[0]!.version:undefined;
}

type CoverageError="review"|"history_evidence_blocked"|"unavailable"|null;
async function finish(tx:RepairTx,lease:RepairLease,assignee:string,accountId:string,error:CoverageError,delay:number,complete:boolean) {
  const now=await tx.readClockTimestamp();
  const prior=await tx.db.selectFrom("job_leases").select("last_error_code").where("id","=",lease.id).executeTakeFirstOrThrow();
  // Transient transport failure cannot erase an unresolved operator assignment.
  const persistent=prior.last_error_code==="review" || prior.last_error_code==="history_evidence_blocked";
  const storedError=error==="unavailable" && persistent?prior.last_error_code:error;
  if(error==="review" || error==="history_evidence_blocked") {
    const reason=error==="review"?"provider_history_unsupported":"provider_history_evidence_blocked";
    const assigned=prior.last_error_code===error && await tx.db.selectFrom("audit_logs").select("actor_ref")
      .where("project_id","=",lease.projectId).where("environment","=",lease.environment)
      .where("resource_ref","=",accountId).where("action","=","coverage.operator_check")
      .where("reason_code","=",reason).orderBy("created_at","desc").orderBy("id","desc").executeTakeFirst();
    // A continuous gap has one named assignment; retries update its due time.
    // The audit contains only local account identity and an allowlisted reason.
    if(!assigned || assigned.actor_ref!==assignee) await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),project_id:lease.projectId,environment:lease.environment,
      action:"coverage.operator_check",actor_ref:assignee,resource_ref:accountId,command_ref:null,correlation_id:generateUuidV7(),
      reason_code:reason,outcome:"recorded"}).execute();
  }
  await tx.db.updateTable("job_leases").set({lease_owner:null,lease_until:new Date(Math.min(8_640_000_000_000_000,now.getTime()+delay)),last_error_code:storedError,
    ...(complete?{last_success_at:now}:{})}).where("id","=",lease.id).execute();
}

/** One account/page per bounded sweep. No provider I/O under a database transaction.
 * A missing capability records the operator's assignment even when no local payment exists.
 */
export async function coverAccount(db:RepairDb,context:WorkContext,assignee:string,reader?:CaseHistoryReader):Promise<WorkCounts> {
  const scope={projectId:context.projectId,environment:context.environment};
  const account=await committed(db,async tx=>(await sql<{id:string;provider:MerchantBinding["provider"];merchant_ref:string;created_at:Date;busy:boolean}>`
    SELECT a.id,a.provider,a.merchant_ref,a.created_at,
      ${reader?sql`EXISTS (SELECT 1 FROM job_leases r WHERE r.project_id=a.project_id AND r.environment=a.environment
        AND ((r.job_key='resource:'||encode(sha256(convert_to('["'||a.id::text||'","account",""]','UTF8')),'hex')
          AND (r.lease_until>statement_timestamp() OR r.started_at+${observationAdmissionGapMs.account}*interval '1 millisecond'>statement_timestamp()))
          OR (r.job_key='resource:'||encode(sha256(convert_to('["'||a.id::text||'","case-history","'||a.id::text||'"]','UTF8')),'hex')
          AND (r.lease_until>statement_timestamp() OR r.started_at+${observationAdmissionGapMs.resource}*interval '1 millisecond'>statement_timestamp()))))`:sql`false`} AS busy
    FROM merchant_provider_accounts a
    LEFT JOIN job_leases j ON j.project_id=a.project_id AND j.environment=a.environment
      AND j.job_key='coverage:case-history:'||a.id::text
    WHERE a.project_id=${scope.projectId} AND a.environment=${scope.environment}
      AND a.verified_at IS NOT NULL AND a.disabled_at IS NULL
      AND (j.lease_until IS NULL OR j.lease_until<=clock_timestamp())
    ORDER BY busy,coalesce(j.lease_until,a.created_at),a.id LIMIT 1`.execute(tx.db)).rows[0]);
  const idle={processed:0,healed:0,skipped:0,error:null} as const;
  if(!account) return idle;
  if(context.signal.aborted || Date.now()>=context.deadline-1000) return {...idle,deferred:1,error:"deadline"};
  // Prefer a ready account; contention is not an empty queue or an evidence gap.
  if(account.busy) return {...idle,skipped:1,error:"unavailable"};
  const lease=await acquireLease(db,scope,key(account.id));
  if(!lease) return {...idle,skipped:1,error:"unavailable"};
  let completed=false;
  let credentialVersion:number|undefined;
  // Only our explicitly classified evidence error may open a gap after rollback.
  // A generic validation/DB error or an unknown commit outcome is not that signal.
  const blocked=new RooqxError("VALIDATION_ERROR");
  const binding:MerchantBinding={...scope,accountId:account.id,provider:account.provider,merchantRef:account.merchant_ref};
  try {
    if(!reader) {
      await withFence(db,[context.job,lease],async tx=>{
        if(context.signal.aborted || Date.now()>=context.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        await finish(tx,lease,assignee,account.id,"review",interval,false);
        if(context.signal.aborted || Date.now()>=context.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
      });
      completed=true;
      return {...idle,processed:1,error:"review"};
    }
    const saved=await committed(db,tx=>tx.db.selectFrom("recovery_cursors").select(["cursor_value","watermark"])
      .where("project_id","=",scope.projectId).where("environment","=",scope.environment)
      .where("account_id","=",account.id).where("stream","=",stream).executeTakeFirst());
    const since=new Date(Math.max(account.created_at.getTime(),(saved?.watermark?.getTime()??account.created_at.getTime())-interval));
    // Qualified pages persist the fixed snapshot boundary together with the opaque
    // provider cursor, but never send the internal envelope back to the provider.
    let cursor=saved?.cursor_value??null, fixedThrough:Date|null=null;
    if(reader.qualified && cursor!==null) {
      try {
        const value=JSON.parse(cursor) as {version:number;cursor:string;through:string};
        if(value.version!==1 || typeof value.cursor!=="string" || !value.cursor || value.cursor.length>512 ||
          typeof value.through!=="string" || !Number.isFinite(Date.parse(value.through))) throw blocked;
        cursor=value.cursor;fixedThrough=new Date(value.through);
      } catch {throw blocked;}
    }
    credentialVersion=reader.qualified?await committed(db,tx=>currentCredential(tx,binding)):undefined;
    let error:WorkCounts["error"]="unavailable";
    const result=await observeResource(db,scope,{accountId:account.id,kind:"case-history",originalId:account.id},
      {deadline:context.deadline,reserveMs:1000,signal:context.signal,job:context.job,additionalFences:[lease]},
      async budget=>reader.qualified && credentialVersion===undefined?{kind:"review"}:
        ({kind:"verified",value:structuredClone(await reader.readPage({binding,since,cursor,...(credentialVersion!==undefined?{credentialVersion}:{}),...budget}))}),
      async(tx,observation)=>{
        if(observation.kind!=="verified" || observation.value.kind==="unsupported"){
          error=observation.kind==="rate_limited"?"rate_limited":observation.kind==="unavailable"?"unavailable":"review";
          await finish(tx,lease,assignee,account.id,error==="review"?"review":"unavailable",
            observation.kind==="rate_limited"?Math.max(transientDelay,observation.retryAfterMs):error==="review"?interval:transientDelay,false);
          return;
        }
        if(reader.qualified && await currentCredential(tx,binding)!==credentialVersion) throw new RooqxError("VALIDATION_ERROR");
        const eligible=await tx.db.selectFrom("merchant_provider_accounts").select("id")
          .where("project_id","=",scope.projectId).where("environment","=",scope.environment).where("id","=",account.id)
          .where("provider","=",account.provider).where("merchant_ref","=",account.merchant_ref)
          .where("verified_at","is not",null).where("disabled_at","is",null).executeTakeFirst();
        if(!eligible) throw new RooqxError("VALIDATION_ERROR");
        const page=observation.value;
        const now=await tx.readClockTimestamp();
        if(!Array.isArray(page.records) || page.records.length>10 || !(page.coveredThrough instanceof Date) || !Number.isFinite(page.coveredThrough.getTime()) || page.coveredThrough<since || (saved?.watermark && page.coveredThrough<saved.watermark) || page.coveredThrough>now || (fixedThrough!==null && page.coveredThrough.getTime()!==fixedThrough.getTime()) ||
          (page.nextCursor!==null && (typeof page.nextCursor!=="string" || !page.nextCursor || page.nextCursor.length>512 || page.nextCursor===cursor)))
          throw blocked;
        // Resolve local owners before locking. For qualified multi-customer pages,
        // lock customer parents in canonical order before any dependent financial rows.
        const pending:{target:CaseScope;evidence:CaseEvidence}[]=[];
        const revisions=new Map<string,string>();
        async function applyEvidence(target:CaseScope,evidence:CaseEvidence) {
          const outcome=await reader!.importCase(tx,target,structuredClone(evidence));
          if(outcome==="blocked") throw blocked;
          if(outcome!=="applied" && outcome!=="replayed") throw new RooqxError("IDEMPOTENCY_IN_PROGRESS");
        }
        for(const evidence of page.records) {
          // Never accept a remote customer or payment ID as authority.
          if(!evidence || evidence.source!=="lookup" || evidence.reviewed || evidence.accountId!==account.id ||
            evidence.provider!==account.provider || evidence.merchantRef!==account.merchant_ref ||
            (reader.qualified && !caseEvidenceSchema.safeParse(evidence).success)) throw blocked;
          // Multiple revisions of one account-scoped case cannot be resolved by
          // array order: a case created in this transaction cannot be independently
          // claimed after rollback. Reject the whole snapshot, not either revision.
          const identity=JSON.stringify([evidence.kind,evidence.providerId]);
          const priorRevision=revisions.get(identity);
          if(priorRevision!==undefined && priorRevision!==evidence.revision) throw blocked;
          revisions.set(identity,evidence.revision);
          const payment=await tx.db.selectFrom("payments").select(["id","customer_id"]).where("project_id","=",scope.projectId)
            .where("environment","=",scope.environment).where("account_id","=",account.id).where("capture_id","=",evidence.captureId)
            .where("status","=","succeeded").where("currency","=",evidence.currency).executeTakeFirst();
          if(!payment) throw blocked;
          const target={...scope,customerId:payment.customer_id,paymentId:payment.id};
          if(reader.qualified) pending.push({target,evidence});
          else await applyEvidence(target,evidence);
        }
        if(reader.qualified) {
          const customers=[...new Set(pending.map(p=>p.target.customerId))].sort();
          for(const customerId of customers) await lockCustomer(tx,{...scope,customerId});
          for(const p of pending) await applyEvidence(p.target,p.evidence);
          if(await currentCredential(tx,binding)!==credentialVersion) throw new RooqxError("VALIDATION_ERROR");
        }
        // The page and cursor share the same fenced transaction. A crash repeats the old
        // page rather than moving the watermark past uncommitted financial evidence.
        const nextCursor=reader.qualified && page.nextCursor!==null?JSON.stringify({version:1,cursor:page.nextCursor,through:page.coveredThrough.toISOString()}):page.nextCursor;
        await tx.db.insertInto("recovery_cursors").values({id:generateUuidV7(),project_id:scope.projectId,environment:scope.environment,
          account_id:account.id,stream,cursor_value:nextCursor,watermark:page.nextCursor===null?page.coveredThrough:saved?.watermark??null})
          .onConflict(c=>c.columns(["project_id","environment","account_id","stream"]).doUpdateSet({
            cursor_value:nextCursor,watermark:page.nextCursor===null?page.coveredThrough:saved?.watermark??null})).execute();
        await finish(tx,lease,assignee,account.id,null,page.nextCursor===null?interval:3000,page.nextCursor===null);
        error=null;
      });
    completed=result==="applied";
    return {...idle,processed:completed?1:0,skipped:completed?0:1,error};
  } catch(cause) {
    if(cause!==blocked || context.signal.aborted || Date.now()>=context.deadline) throw cause;
    // The page transaction has rolled back. Only a still-current job and coverage
    // owner can record a new assignment; never move the saved page cursor here.
    await withFence(db,[context.job,lease],async tx=>{
      if(context.signal.aborted || Date.now()>=context.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
      // A credential rotated during a lock wait must not authorize a persistent
      // assignment from the old read. Malformed saved cursors need no provider proof.
      if(credentialVersion!==undefined && await currentCredential(tx,binding)!==credentialVersion) throw new RooqxError("VALIDATION_ERROR");
      await finish(tx,lease,assignee,account.id,"history_evidence_blocked",evidenceDelay,false);
      if(credentialVersion!==undefined && await currentCredential(tx,binding)!==credentialVersion) throw new RooqxError("VALIDATION_ERROR");
      if(context.signal.aborted || Date.now()>=context.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
    });
    completed=true;
    return {...idle,processed:1,error:"review"};
  } finally {
    // A failed page must be retried, not advance history or release a successor.
    if(!completed) await releaseLease(db,lease,undefined,3000);
  }
}

/** Account coverage is independent of scheduler freshness and does not expose provider identities. */
export async function coverageHealth(tx:RepairTx,scope:RepairScope) {
  const row=(await sql<{accounts:string;incomplete:string;gaps:string}>`
    SELECT count(*)::text AS accounts,
      count(*) FILTER(WHERE j.last_success_at IS NULL OR j.last_error_code IS NOT NULL OR j.last_success_at+interval '24 hours'<clock_timestamp())::text AS incomplete,
      count(*) FILTER(WHERE j.last_error_code IN ('review','history_evidence_blocked'))::text AS gaps
    FROM merchant_provider_accounts a LEFT JOIN job_leases j
      ON j.project_id=a.project_id AND j.environment=a.environment AND j.job_key='coverage:case-history:'||a.id::text
    WHERE a.project_id=${scope.projectId} AND a.environment=${scope.environment} AND a.verified_at IS NOT NULL AND a.disabled_at IS NULL
  `.execute(tx.db)).rows[0]!;
  return {accounts:Number(row.accounts),incomplete:Number(row.incomplete),gaps:Number(row.gaps)};
}
