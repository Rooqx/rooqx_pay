import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { assertUuidV7 } from "../../infra/database/uuid";
import type { RepairDb, RepairTx } from "../reconciliation/leases";
import { authorizeRights, type RightsAction, type RightsRequest, type RightsVerifier, type SubjectScope } from "./rights";
import { lockPrivacyScope, privacyTransaction } from "./storage";
import { scrubContact, type SuppressionJournal } from "./suppression";
import { approvalOf, claimRequest, requestOutcome } from "./requests";

/** Exact non-secret fact projection. The protected delivery adapter owns recipient authentication. */
export interface PaymentFact {
  id:string;
  amount_minor:string;
  currency:string;
  status:string;
  refund_status:string;
  dispute_status:string;
}
/** Protected handoff must deduplicate by scoped request ID, including after a lost acknowledgment. Never return a reusable URL. */
export type ProtectedExport=(subject:SubjectScope,requestId:string,facts:readonly PaymentFact[])=>Promise<void>;

/** Installed export pins one restore epoch from authorization through dispatch. */
export interface ExportFence {
  check():Promise<void>;
  lock(tx:RepairTx):Promise<void>;
  assertCurrent():void;
}

// JSONB does not preserve key order. Project the same fields on first delivery and every retry.
function projectPaymentFact(row:PaymentFact):PaymentFact {
  return {id:row.id,amount_minor:row.amount_minor,currency:row.currency,status:row.status,
    refund_status:row.refund_status,dispute_status:row.dispute_status};
}

function snapshotRequest(r:RightsRequest):RightsRequest {
  return {...r,dueAt:new Date(r.dueAt),copyRefs:[...r.copyRefs],recipientRefs:[...r.recipientRefs],exceptionRefs:[...r.exceptionRefs]};
}

function validateRequest(r:RightsRequest) {
  assertUuidV7(r.id);assertUuidV7(r.reviewerId);
  if(!/^[A-Z]{2}(?:-[A-Z0-9]{1,8})?$/.test(r.jurisdiction)||!Number.isFinite(r.dueAt.getTime()))
    throw new RooqxError("VALIDATION_ERROR");
  for(const refs of [r.copyRefs,r.recipientRefs,r.exceptionRefs]) {
    if(refs.length>100) throw new RooqxError("VALIDATION_ERROR");
    refs.forEach(assertUuidV7);
  }
}

/** Internal rights operations. All successful mutations and their request outcomes commit together.
 * No external notifications are sent; recipients are tracked as protected inventory references.
 */
export function createRightsService(db:RepairDb,installationId:string,verify:RightsVerifier,journal:SuppressionJournal,
  deliver:ProtectedExport, installedScope?:Omit<SubjectScope,"customerId">) {
  async function prepare(scope:SubjectScope,r:RightsRequest,action:RightsAction) {
    if(scope.installationId!==installationId || (installedScope &&
      (scope.projectId!==installedScope.projectId || scope.environment!==installedScope.environment))) throw new RooqxError("VALIDATION_ERROR");
    const actor=await authorizeRights(verify,scope,action);
    validateRequest(r);
    assertUuidV7(scope.customerId);assertUuidV7(scope.projectId);
    assertUuidV7(actor.operatorId);assertUuidV7(actor.requesterId);
    return actor;
  }
  async function claim(tx:RepairTx,s:SubjectScope,r:RightsRequest,action:RightsAction,actor:{requesterId:string;operatorId:string}) {
    return claimRequest(tx,approvalOf(s,r,actor),action,action==="erase"||action==="access");
  }
  async function outcome(tx:RepairTx,s:SubjectScope,r:RightsRequest,value:string) {
    await requestOutcome(tx,s,r.id,value);
  }
  async function journalContains(s:SubjectScope):Promise<boolean> {
    try {return await journal.contains({...s});} catch {throw new RooqxError("OUTCOME_UNKNOWN");}
  }
  return {
    /** Export allowlisted payment facts only; no identity mapping, secrets, provider bodies or URLs. */
    async access(s:SubjectScope,r:RightsRequest, fence?:ExportFence):Promise<void> {
      s={...s};r=snapshotRequest(r);
      const actor=await prepare(s,r,"access");
      if(fence) await fence.check();
      const facts=await privacyTransaction(db,async tx=>{
        if(fence) await fence.lock(tx);
        const status=await claim(tx,s,r,"access",actor);
        if(status==="handed_off") return null;
        if(status!=="pending") throw new RooqxError("OUTCOME_UNKNOWN");
        const saved=(await sql<{export_facts:PaymentFact[]|null}>`SELECT export_facts FROM privacy_requests WHERE id=${r.id}`.execute(tx.db)).rows[0]!;
        if(saved.export_facts!==null) return saved.export_facts.map(projectPaymentFact);
        const rows=await tx.db.selectFrom("payments").select(["id","amount_minor","currency","status","refund_status","dispute_status"])
          .where("project_id","=",s.projectId).where("environment","=",s.environment).where("customer_id","=",s.customerId)
          .orderBy("id").limit(1001).execute();
        const selected=rows.map(projectPaymentFact);
        if(selected.length>1000) throw new RooqxError("OUTCOME_UNKNOWN");
        // Keep the exact allowlisted projection stable across lost handoff acknowledgments.
        await sql`UPDATE privacy_requests SET export_facts=${JSON.stringify(selected)}::jsonb WHERE id=${r.id}`.execute(tx.db);
        return selected;
      });
      if(facts===null) return;
      if(fence) {await fence.check();fence.assertCurrent();}
      try {await deliver({...s},r.id,facts);} catch {throw new RooqxError("OUTCOME_UNKNOWN");}
      await privacyTransaction(db,async tx=>{
        if(fence) await fence.lock(tx);
        await lockPrivacyScope(tx,s,installationId);
        await outcome(tx,s,r,"handed_off");
        await sql`UPDATE privacy_requests SET export_facts=NULL WHERE id=${r.id}`.execute(tx.db);
      });
    },
    /** Correct the mutable encrypted contact mapping. Caller supplies authenticated encrypted bytes,
     * never raw contact data. Suppressed contacts cannot be repopulated. */
    async correctContact(s:SubjectScope,r:RightsRequest,ciphertext:Buffer):Promise<void> {
      s={...s};r=snapshotRequest(r);
      if(!Buffer.isBuffer(ciphertext)||!ciphertext.length||ciphertext.length>65536) throw new RooqxError("VALIDATION_ERROR");
      const replacement=Buffer.from(ciphertext);
      const actor=await prepare(s,r,"correct");
      if(await journalContains(s)) throw new RooqxError("VALIDATION_ERROR");
      await privacyTransaction(db,async tx=>{
        await claim(tx,s,r,"correct",actor);
        // Approval is committed before journal publication, so a concurrent erasure cannot race this preflight.
        const intent=await sql`SELECT 1 FROM privacy_requests WHERE project_id=${s.projectId} AND environment=${s.environment}
          AND customer_id=${s.customerId} AND action='erase' LIMIT 1`.execute(tx.db);
        if(intent.rows.length) throw new RooqxError("VALIDATION_ERROR");
        const row=await tx.db.selectFrom("customers").select("scrubbed_at").where("id","=",s.customerId)
          .where("project_id","=",s.projectId).where("environment","=",s.environment).executeTakeFirstOrThrow();
        const held=await sql`SELECT 1 FROM privacy_holds WHERE project_id=${s.projectId} AND environment=${s.environment}
          AND record_kind='contact' AND record_id=${s.customerId} AND released_at IS NULL`.execute(tx.db);
        if(row.scrubbed_at || held.rows.length) throw new RooqxError("VALIDATION_ERROR");
        await tx.db.updateTable("customers").set({contact_ciphertext:replacement}).where("id","=",s.customerId)
          .where("project_id","=",s.projectId).where("environment","=",s.environment).execute();
        await outcome(tx,s,r,"corrected");
      });
    },
    /** Append a correction reference without editing immutable evidence or changing money. */
    async appendCorrection(s:SubjectScope,r:RightsRequest,paymentId:string,evidenceRef:string):Promise<void> {
      s={...s};r=snapshotRequest(r);
      const actor=await prepare(s,r,"correct");assertUuidV7(paymentId);assertUuidV7(evidenceRef);
      await privacyTransaction(db,async tx=>{
        await claim(tx,s,r,"correct",actor);
        await tx.db.selectFrom("payments").select("id").where("project_id","=",s.projectId)
          .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("id","=",paymentId).executeTakeFirstOrThrow();
        await sql`INSERT INTO privacy_corrections(request_id,payment_id,evidence_ref) VALUES(${r.id},${paymentId},${evidenceRef})`.execute(tx.db);
        await outcome(tx,s,r,"appended");
      });
    },
    /** Journal the approved erasure before scrubbing; if the local commit fails, replay is safe. */
    async eraseContact(s:SubjectScope,r:RightsRequest):Promise<"held"|"scrubbed"> {
      s={...s};r=snapshotRequest(r);
      const actor=await prepare(s,r,"erase");
      const approval=approvalOf(s,r,actor);
      // Durable approval first. Never hold application locks across independent journal I/O.
      await privacyTransaction(db,tx=>claim(tx,s,r,"erase",actor));
      try {await journal.record(approval);} catch {throw new RooqxError("OUTCOME_UNKNOWN");}
      return privacyTransaction(db,async tx=>{
        await claim(tx,s,r,"erase",actor);
        const value=await scrubContact(tx,s);
        await outcome(tx,s,r,value);
        return value;
      });
    },
    /** Place a record-specific contact hold with accountable owner, lawful evidence and review date. */
    async holdContact(s:SubjectScope,r:RightsRequest,reasonRef:string,reviewAt:Date):Promise<void> {
      s={...s};r=snapshotRequest(r);reviewAt=new Date(reviewAt);
      const actor=await prepare(s,r,"hold");assertUuidV7(reasonRef);
      if(!Number.isFinite(reviewAt.getTime())||reviewAt.getTime()<=Date.now()) throw new RooqxError("VALIDATION_ERROR");
      await privacyTransaction(db,async tx=>{
        await claim(tx,s,r,"hold",actor);
        await sql`INSERT INTO privacy_holds(id,project_id,environment,record_kind,record_id,owner_id,reason_ref,review_at)
          VALUES(${r.id},${s.projectId},${s.environment},'contact',${s.customerId},${actor.operatorId},${reasonRef},${reviewAt})`.execute(tx.db);
        await outcome(tx,s,r,"held");
      });
    },
    /** Release only the named hold, then resume a previously approved suppression if no hold remains. */
    async releaseContact(s:SubjectScope,r:RightsRequest,holdId:string):Promise<void> {
      s={...s};r=snapshotRequest(r);
      const actor=await prepare(s,r,"release");assertUuidV7(holdId);
      const suppressed=await journalContains(s);
      await privacyTransaction(db,async tx=>{
        await claim(tx,s,r,"release",actor);
        const released=await sql`UPDATE privacy_holds SET released_at=clock_timestamp(),released_by=${actor.operatorId}
          WHERE id=${holdId} AND project_id=${s.projectId} AND environment=${s.environment} AND record_kind='contact'
          AND record_id=${s.customerId} AND released_at IS NULL RETURNING id`.execute(tx.db);
        if(released.rows.length!==1) throw new RooqxError("VALIDATION_ERROR");
        // If publication is still pending, the erasure retry will observe this release.
        const attributed=await sql<{outcome:string}>`SELECT outcome FROM privacy_requests WHERE project_id=${s.projectId} AND environment=${s.environment}
          AND customer_id=${s.customerId} AND action='erase'`.execute(tx.db);
        if(suppressed && !attributed.rows.length) throw new RooqxError("OUTCOME_UNKNOWN");
        // A hold may have been observed by the erasure after the journal read but before this lock.
        const published=suppressed||attributed.rows.some(row=>row.outcome==="held"||row.outcome==="scrubbed");
        const value=published?await scrubContact(tx,s):"released";
        if(value==="scrubbed") await sql`UPDATE privacy_requests SET outcome='scrubbed'
          WHERE project_id=${s.projectId} AND environment=${s.environment} AND customer_id=${s.customerId}
          AND action='erase' AND outcome='held'`.execute(tx.db);
        await outcome(tx,s,r,value);
      });
    }
  };
}

/** Scoped operator-only aggregate of pending and held requests; no subject or recipient identifiers.
 * Caller verifies operational authority before requesting the metric.
 */
export async function rightsBacklog(db:RepairDb,scope:Omit<SubjectScope,"customerId">,signal:AbortSignal):
  Promise<{remaining:number;overdue:number;oldestAt:number|null}> {
  return privacyTransaction(db,async tx=>{
    if(signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
    await lockPrivacyScope(tx,scope,scope.installationId);
    const row=(await sql<{remaining:string;overdue:string;oldest:Date|null}>`
      SELECT count(*)::text AS remaining,count(*) FILTER(WHERE due_at<=clock_timestamp())::text AS overdue,min(created_at) AS oldest
      FROM privacy_requests WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND outcome IN ('pending','held') AND action IN ('access','erase')`.execute(tx.db)).rows[0]!;
    if(signal.aborted || !Number.isSafeInteger(Number(row.remaining)) || !Number.isSafeInteger(Number(row.overdue)))
      throw new RooqxError("OUTCOME_UNKNOWN");
    return {remaining:Number(row.remaining),overdue:Number(row.overdue),oldestAt:row.oldest?.getTime()??null};
  });
}
