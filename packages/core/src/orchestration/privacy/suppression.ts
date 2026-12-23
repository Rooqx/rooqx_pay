import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { assertUuidV7 } from "../../infra/database/uuid";
import type { RepairDb, RepairTx } from "../reconciliation/leases";
import type { SubjectScope } from "./rights";
import { lockPrivacyScope, privacyTransaction } from "./storage";
import { claimRequest, pinApproval, pinScope, requestOutcome, type ApprovedErasure, type InstallationScope } from "./requests";

/** Independent append-only journal. Approval metadata permits attribution even after an older app snapshot is restored. */
export interface SuppressionJournal {
  record(approval:ApprovedErasure):Promise<void>;
  contains(subject:SubjectScope):Promise<boolean>;
  page(scope:InstallationScope,after:string|null,limit:number):Promise<ApprovedErasure[]>;
}

interface JournalRow {
  installation_id:string; project_id:string; environment:string; customer_id:string; request_id:string;
  approval:unknown;
}

/** Validate persisted approval against the relational identity before it can authorize a mutation. */
function readApproval(row:JournalRow):ApprovedErasure {
  if(typeof row.approval!=="object" || row.approval===null || Array.isArray(row.approval))
    throw new RooqxError("VALIDATION_ERROR");
  const a=pinApproval(row.approval as ApprovedErasure);
  if(a.installationId!==row.installation_id || a.projectId!==row.project_id ||
    a.environment!==row.environment || a.customerId!==row.customer_id || a.requestId!==row.request_id)
    throw new RooqxError("VALIDATION_ERROR");
  // Paging must advance by the actual database key, never an unverified JSON request ID.
  return Object.freeze({...a,requestId:row.request_id});
}

/** PG adapter for a separately provisioned journal database/schema and restricted append/read role. */
export function postgresSuppressionJournal(db:RepairDb):SuppressionJournal {
  const matches=(s:InstallationScope)=>sql`installation_id=${s.installationId}
    AND project_id=${s.projectId} AND environment=${s.environment}`;
  const columns=sql`installation_id,project_id,environment,customer_id,request_id,approval`;
  async function check(tx:RepairTx,s:InstallationScope) {
    if((await sql`SELECT 1 FROM privacy_journal_scopes WHERE ${matches(s)}`.execute(tx.db)).rows.length!==1)
      throw new RooqxError("VALIDATION_ERROR");
  }
  return {
    async record(input) {
      const a=pinApproval(input), json=JSON.stringify(a);
      await privacyTransaction(db,async tx=>{
        await check(tx,a);
        await sql`INSERT INTO privacy_suppressions(installation_id,project_id,environment,customer_id,request_id,approval)
          VALUES(${a.installationId},${a.projectId},${a.environment},${a.customerId},${a.requestId},${json}::jsonb)
          ON CONFLICT DO NOTHING`.execute(tx.db);
        // A lost acknowledgment may hide a successful insert. Only exact immutable approval matches succeed.
        const row=await sql`SELECT 1 FROM privacy_suppressions WHERE ${matches(a)} AND customer_id=${a.customerId}
          AND request_id=${a.requestId} AND approval=${json}::jsonb`.execute(tx.db);
        if(row.rows.length!==1) throw new RooqxError("VALIDATION_ERROR");
      });
    },
    async contains(input) {
      const s={...pinScope(input),customerId:assertUuidV7(input.customerId)};
      return privacyTransaction(db,async tx=>{
        await check(tx,s);
        const rows=(await sql<JournalRow>`SELECT ${columns} FROM privacy_suppressions
          WHERE ${matches(s)} AND customer_id=${s.customerId}`.execute(tx.db)).rows;
        // A valid match must not hide conflicting evidence for the same subject during hold release.
        for(const row of rows) readApproval(row);
        return rows.length>0;
      });
    },
    async page(input,after,limit) {
      const s=pinScope(input);
      if(after!==null) assertUuidV7(after);
      if(!Number.isSafeInteger(limit)||limit<1||limit>100) throw new RooqxError("VALIDATION_ERROR");
      return privacyTransaction(db,async tx=>{
        await check(tx,s);
        // Validate the whole page before returning any approval to the restore callback.
        return (await sql<JournalRow>`SELECT ${columns} FROM privacy_suppressions
          WHERE ${matches(s)} AND (${after}::uuid IS NULL OR request_id>${after}::uuid)
          ORDER BY request_id LIMIT ${limit}`.execute(tx.db)).rows.map(readApproval);
      });
    }
  };
}

/** Scrub only detachable contact data. Caller holds the privacy scope mutex and imports current holds before restore. */
export async function scrubContact(tx:RepairTx,s:SubjectScope):Promise<"held"|"scrubbed"> {
  const row=await tx.db.selectFrom("customers").select(["id","scrubbed_at"])
    .where("project_id","=",s.projectId).where("environment","=",s.environment).where("id","=",s.customerId)
    .forUpdate().executeTakeFirst();
  if(!row) return "scrubbed";
  const held=await sql`SELECT 1 FROM privacy_holds WHERE project_id=${s.projectId} AND environment=${s.environment}
    AND record_kind='contact' AND record_id=${s.customerId} AND released_at IS NULL`.execute(tx.db);
  if(held.rows.length) return "held";
  await tx.db.updateTable("customers").set({contact_ciphertext:null,scrubbed_at:row.scrubbed_at??await tx.readClockTimestamp()})
    .where("project_id","=",s.projectId).where("environment","=",s.environment).where("id","=",s.customerId).execute();
  return "scrubbed";
}

/** Page immutable approved records in request order. No mutable caller, journal or callback alias can change scope. */
export async function restoreSuppressions(journal:SuppressionJournal,input:InstallationScope,
  apply:(a:ApprovedErasure)=>Promise<void>,signal:AbortSignal):Promise<void> {
  const scope=pinScope(input);
  try {
    let after:string|null=null;
    while(!signal.aborted) {
      const page=await journal.page({...scope},after,100);
      if(signal.aborted) break;
      if(!page.length) return;
      if(page.length>100) break;
      // Validate and copy the entire page before any callback can mutate a subject or a returned object.
      const approvals=page.map(pinApproval);
      let previous:string|null=after;
      for(const a of approvals) {
        if(a.installationId!==scope.installationId || a.projectId!==scope.projectId ||
          a.environment!==scope.environment || (previous!==null && a.requestId<=previous)) throw new RooqxError("OUTCOME_UNKNOWN");
        previous=a.requestId;
      }
      for(const a of approvals) {
        if(signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
        await apply({...a,copyRefs:[...a.copyRefs],recipientRefs:[...a.recipientRefs],exceptionRefs:[...a.exceptionRefs]});
        after=a.requestId;
      }
    }
  } catch { /* No raw failure or partial readiness result can escape this gate. */ }
  throw new RooqxError("OUTCOME_UNKNOWN");
}

/** Restore attributed contact scrubs. Caller fences all writers and imports current holds first.
 * Empty journals still require an application binding. Unpublished approvals block readiness until retried.
 */
export async function restoreContactSuppressions(db:RepairDb,journal:SuppressionJournal,
  input:InstallationScope,signal:AbortSignal,fence?:(tx:RepairTx)=>Promise<void>):Promise<void> {
  const scope=pinScope(input);
  const lock=async(tx:RepairTx)=>{
    if(signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
    if(fence) await fence(tx);
    else await lockPrivacyScope(tx,scope,scope.installationId);
  };
  await privacyTransaction(db,lock);
  let held=false;
  await restoreSuppressions(journal,scope,async a=>{
    const value=await privacyTransaction(db,async tx=>{
      await lock(tx);
      const customer=await tx.db.selectFrom("customers").select("id").where("project_id","=",a.projectId)
        .where("environment","=",a.environment).where("id","=",a.customerId).executeTakeFirst();
      // If the snapshot predates the subject, independent journal evidence remains authoritative.
      if(!customer) return "scrubbed";
      await claimRequest(tx,a,"erase",true);
      const outcome=await scrubContact(tx,a);
      await requestOutcome(tx,a,a.requestId,outcome);
      if(signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
      return outcome;
    });
    if(value==="held") held=true;
  },signal);
  await privacyTransaction(db,async tx=>{
    await lock(tx);
    const pending=await sql`SELECT 1 FROM privacy_requests WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      AND action='erase' AND outcome IN ('pending','held') LIMIT 1`.execute(tx.db);
    if(signal.aborted || held || pending.rows.length) throw new RooqxError("OUTCOME_UNKNOWN");
  });
}
