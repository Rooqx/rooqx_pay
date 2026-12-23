import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { RepairDb, RepairScope, RepairTx } from "../reconciliation/leases";
import { installedCleanup } from "../reconciliation/cleanup-installed";
import { createRightsService, type ProtectedExport } from "./service";
import type { RightsVerifier } from "./rights";
import { postgresSuppressionJournal, restoreContactSuppressions } from "./suppression";
import { privacyTransaction } from "./storage";
import { pinScope } from "./requests";

/** Only trusted host wiring supplies these connections. Operator and journal authority
 * must not be available to the ordinary runtime or derived from request data. */
export interface InstalledPrivacyDependencies {
  installationId: string;
  worker: RepairDb;
  operator: RepairDb;
  journal: RepairDb;
  verify: RightsVerifier;
  deliver: ProtectedExport;
}

export function installedPrivacy(runtime: RepairDb, scope: RepairScope, deps: InstalledPrivacyDependencies) {
  const {installationId,worker,operator,journal,verify,deliver}=deps;
  const binding=pinScope({...scope,installationId});
  if(operator.schema!==runtime.schema||worker.schema!==runtime.schema||journal===operator||journal===runtime||
    journal===worker) throw new RooqxError("VALIDATION_ERROR");
  const suppressions=postgresSuppressionJournal(journal);
  const rights=createRightsService(operator,installationId,verify,suppressions,deliver,binding);
  // Local activation is published only after validation; every new attempt supersedes earlier local work.
  let restored:string|null=null;
  let attempt=0;
  const unavailable=()=>new RooqxError("OUTCOME_UNKNOWN");
  const current=(a:number,signal?:AbortSignal)=>{if(a!==attempt||signal?.aborted) throw unavailable();};
  // A copied schema may contain the same nonce. Check the actual database endpoint as well.
  const identity=async(db:RepairDb)=>privacyTransaction(db,async tx=>{
    const row=(await sql<{identity:string}>`SELECT jsonb_build_array(current_database(),
      inet_server_addr()::text,inet_server_port(),(SELECT oid FROM pg_database WHERE datname=current_database()))::text AS identity`.execute(tx.db)).rows[0];
    if(!row) throw unavailable();
    return row.identity;
  });
  const probe=async(db:RepairDb,nonce:string,isWorker:boolean,pending=false)=>
    privacyTransaction(db,async tx=>
      (await sql<{ready:boolean}>`SELECT ${sql.id(db.schema,"privacy_ready")}(
        ${binding.projectId}::uuid,${binding.environment},${installationId},${nonce}::uuid,${isWorker},${pending}) AS ready`.execute(tx.db)).rows[0]?.ready===true);
  const validate=async(nonce:string,pending:boolean)=>{
    const expected=await identity(operator);
    if(await identity(worker)!==expected||await identity(runtime)!==expected||
      !await probe(worker,nonce,true,pending)||!await probe(runtime,nonce,false,pending)) throw unavailable();
  };
  const ready=async()=>{
    const nonce=restored;
    if(!nonce) return false;
    try {return await probe(runtime,nonce,false)&&restored===nonce;} catch {return false;}
  };
  /** Check the operator's exact scope while locked, before reading or mutating protected facts. */
  async function lockEpoch(tx:RepairTx,nonce:string,pending:boolean) {
    const row=await sql`SELECT 1 FROM privacy_scopes WHERE project_id=${binding.projectId}
      AND environment=${binding.environment} AND installation_id=${installationId}
      AND readiness_nonce=${nonce}::uuid AND ready=${!pending} FOR UPDATE`.execute(tx.db);
    if(row.rows.length!==1) throw unavailable();
  }
  /** Host distributes this nonce only through its trusted restore coordinator. */
  async function activate(nonce:string) {
    const a=++attempt;
    restored=null;
    nonce=assertUuidV7(nonce);
    await validate(nonce,false);
    await privacyTransaction(operator,tx=>lockEpoch(tx,nonce,false));
    current(a);
    restored=nonce;
  }
  const protectedRights={...rights,async access(s:Parameters<typeof rights.access>[0],r:Parameters<typeof rights.access>[1]){
    const nonce=restored,a=attempt;
    if(!nonce) throw unavailable();
    // The service snapshots subject and metadata synchronously before invoking its verifier.
    const assertCurrent=()=>{current(a);if(restored!==nonce) throw unavailable();};
    const check=async()=>{
      assertCurrent();
      if(!await probe(runtime,nonce,false)) throw unavailable();
      assertCurrent();
    };
    return rights.access(s,r,{check,assertCurrent,lock:async tx=>{
      assertCurrent();await lockEpoch(tx,nonce,false);assertCurrent();
    }});
  }};
  return {ready,rights:protectedRights,activate,cleanup:installedCleanup(runtime,worker,binding,()=>restored),
    /** Host fences external writers and dispatch throughout restore and current-hold import.
     * A unique candidate nonce is visible to validation but cannot authorize ready work. */
    async restore(importCurrentHolds:()=>Promise<void>,signal:AbortSignal) {
      const a=++attempt;
      restored=null;
      const nonce=generateUuidV7();
      await privacyTransaction(operator,async tx=>{
        current(a);
        const row=await sql`UPDATE privacy_scopes SET ready=false,readiness_nonce=${nonce}::uuid
          WHERE project_id=${binding.projectId} AND environment=${binding.environment} AND installation_id=${installationId}
          RETURNING project_id`.execute(tx.db);
        current(a);
        if(row.rows.length!==1) throw unavailable();
      });
      try {
        current(a,signal);
        await validate(nonce,true);
        current(a,signal);
        await importCurrentHolds();
        const fence=async(tx:RepairTx)=>{current(a,signal);await lockEpoch(tx,nonce,true);current(a,signal);};
        await restoreContactSuppressions(operator,suppressions,binding,signal,fence);
        await validate(nonce,true);
        await privacyTransaction(operator,async tx=>{
          await fence(tx);
          await sql`UPDATE privacy_scopes SET ready=true
            WHERE project_id=${binding.projectId} AND environment=${binding.environment} AND installation_id=${installationId}
            AND readiness_nonce=${nonce}::uuid`.execute(tx.db);
          current(a,signal);
        });
        current(a,signal);
        restored=nonce;
        return nonce;
      } catch {
        // A late cancellation/failure may close only its own candidate, never a successor.
        await privacyTransaction(operator,async tx=>{
          await sql`UPDATE privacy_scopes SET ready=false,readiness_nonce=NULL
            WHERE project_id=${binding.projectId} AND environment=${binding.environment} AND installation_id=${installationId}
            AND readiness_nonce=${nonce}::uuid`.execute(tx.db);
        });
        throw unavailable();
      }
    }
  };
}
