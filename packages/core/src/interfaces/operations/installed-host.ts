import { sql } from "kysely";
import { createHash } from "node:crypto";
import { createDatabaseClient,type DatabaseClient } from "../../infra/database/client";
import { validateOperation } from "./target";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { OperationsAuthorityStore,type AuthorityStorePaths,type OperatorGrant } from "../../infra/database/operations-authority";
import { startOperationsTransport,type OperationsEndpoint } from "./local-transport";
import { createAuthenticatedHandler } from "./authenticated-handler";
import { checkNames,type CheckName,type CheckState,type WireCheck,type Payload,type Request as WireRequest,record } from "../../infra/database/operations-protocol";
import { resolveCredential } from "../../infra/vault/credentials";
import { sameBinding,type CredentialEvidence } from "../../infra/vault/eligibility";
import { doctorInstallation,type DoctorInstallationInput } from "./installation";
import { createInstalledSweepDiagnostics,inspectInstalledSweep,type InstalledSweepAuthority,type QualifiedSweepTransport } from "./sweep";
import { compareInstalledPlan } from "./plan-comparison";
import { installedComparison,grantScope,type QualifiedPlanReader } from "./installed-plan-resolver";
import { applyInstalledPlan,recoverInstalledPlan,type QualifiedPlanApply } from "./installed-plan-apply";
import { rotateWithJournal,type InstalledWorkerSource } from "./installed-vault-worker";
import { webhookHandler,type WebhookEndpoint } from "../http/webhooks";
import { persistDelivery } from "../../orchestration/webhooks/inbox";

declare const CORE_OPERATIONS_VERSION:string;
const catalogNames=["connectivity","runtime_identity","schema_owner","runtime_permissions","migration_history"] as const;
type AdditionalCheck="admin_posture"|"scheduler_authentication"|"keyring"|"guidance";
export interface InstalledHostSources {
  /** Fixed independently provisioned database; no request-selected credential, schema or target. */
  readonly database:DatabaseClient<DatabaseSchema>;
  readonly catalog:DoctorInstallationInput;
  /** Actual physical binding and restore witness from the installation owner. */
  attest(grant:OperatorGrant):Promise<unknown>;
  readonly planReader?:QualifiedPlanReader;
  readonly planApply?:QualifiedPlanApply;
  readonly worker?:InstalledWorkerSource;
  readonly sweep?:{resolve(grant:OperatorGrant):{authority:InstalledSweepAuthority;transport:QualifiedSweepTransport}|null};
  /** Responsible installed subsystem probes. No default/Boolean/environment proof. */
  readonly checks?:Partial<Record<AdditionalCheck,(grant:OperatorGrant,signal:AbortSignal)=>Promise<CheckState>>>;
  /** Explicit test-only local destination. Actual raw parser and durable inbox
   * below; the source cannot supply a caller URL or send network traffic. */
  readonly webhook?:{resolve(grant:OperatorGrant,signal:AbortSignal):Promise<{destination:string;endpoint:Omit<WebhookEndpoint,"persist">;request:Request}|null>};
}
const denied=():Payload=>({status:"denied"});
const unavailable=():Payload=>({status:"unavailable"});
export async function bound(s:InstalledHostSources,store:OperationsAuthorityStore,g:OperatorGrant,permission:string,signal:AbortSignal):Promise<boolean>{
  if(signal.aborted||!store.same(g,permission))return false;
  try{
    const w=record(await s.attest(g)),target=s.catalog.target;
    if(!w||Object.keys(w).length!==5||w.binding!==g.binding||w.restoreEpoch!==g.restoreEpoch||w.databaseName!==target.databaseName||
      w.schema!==target.schema||w.runtimeRole!==target.roles.runtime||s.database.schema!==target.schema||
      signal.aborted||!store.same(g,permission))return false;
    const identity=await runTransaction(s.database,{maxRetries:0},async tx=>{
      await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.execute(tx.db);
      await sql`SET LOCAL statement_timeout = '5s'`.execute(tx.db);
      const r=await sql<{db:string;session_role:string;current_role:string;safe:boolean}>`
        SELECT current_database() AS db,SESSION_USER::text AS session_role,CURRENT_USER::text AS current_role,
        NOT(rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)) AS safe
        FROM pg_catalog.pg_roles r WHERE r.rolname=CURRENT_USER`.execute(tx.db);
      return r.rows.length===1&&r.rows[0]?.db===target.databaseName&&r.rows[0].session_role===target.roles.runtime&&r.rows[0].current_role===target.roles.runtime&&r.rows[0].safe===true;
    });
    return identity.status==="committed"&&!identity.cleanupFailed&&identity.value&&!signal.aborted&&store.same(g,permission);
  }catch{return false;}
}
async function accountCheck(s:InstalledHostSources,store:OperationsAuthorityStore,g:OperatorGrant,name:"account"|"mode"|"signing"):Promise<CheckState>{
  const permission="doctor:"+name,scope=grantScope(g);
  const approval=record(store.approval(g,permission,"diagnostics",name));
  if(!approval||approval.accountId!==g.accountId||approval.projectId!==g.projectId||approval.environment!==g.environment||
    approval.provider!==g.provider||approval.merchantRef!==g.merchantRef||approval.binding!==g.binding||approval.restoreEpoch!==g.restoreEpoch)return "unavailable";
  try{
    const result=await runTransaction(s.database,{maxRetries:0},async tx=>{
      await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.execute(tx.db);
      await sql`SET LOCAL statement_timeout = '5s'`.execute(tx.db);
      const account=await tx.db.selectFrom("merchant_provider_accounts").select("id").where("project_id","=",g.projectId)
        .where("environment","=",g.environment).where("id","=",g.accountId).where("provider","=",g.provider)
        .where("merchant_ref","=",g.merchantRef).where("disabled_at","is",null).where("verified_at","<=",sql<Date>`clock_timestamp()`)
        .where(sql<boolean>`pg_catalog.isfinite(verified_at)`).executeTakeFirst();
      if(!account||!store.same(g,permission))return false;
      if(name==="signing"){
        if((approval.source!=="vault"&&approval.source!=="environment")||typeof approval.version!=="number"||!Number.isSafeInteger(approval.version))return false;
        const evidence:CredentialEvidence={binding:scope,purpose:"signing",version:approval.version,source:approval.source,status:"verified"};
        await resolveCredential(tx,scope,"signing",[evidence],approval.version);
      }
      return store.same(g,permission);
    });
    return result.status==="committed"&&!result.cleanupFailed&&result.value?"pass":"fail";
  }catch{return "unavailable";}
}
async function diagnostic(s:InstalledHostSources,store:OperationsAuthorityStore,g:OperatorGrant,signal:AbortSignal):Promise<Payload>{
  const result=new Map<CheckName,CheckState>();
  const detail=new Map<CheckName,WireCheck["detail"]>();
  const allowed=(n:CheckName)=>!signal.aborted&&store.same(g,"doctor:"+n);
  const set=(n:CheckName,value:CheckState)=>result.set(n,allowed(n)?value:"denied");
  set("runtime",Number(process.versions.node.split(".")[0])>=24?"pass":"fail");
  const qualified=await bound(s,store,g,"doctor",signal);
  if(qualified&&catalogNames.every(allowed)){
    try{const catalog=await doctorInstallation(s.catalog);for(const n of catalogNames){const item=catalog.checks.find(c=>c.check===n);set(n,item?.status??"unavailable");if(item)detail.set(n,item.reason as WireCheck["detail"]);}}
    catch{for(const n of catalogNames)set(n,"unavailable");}
  }else for(const n of catalogNames)set(n,"unavailable");
  for(const n of ["account","mode","signing"] as const){
    if(!allowed(n))set(n,"denied");
    else set(n,qualified?await accountCheck(s,store,g,n):"unavailable");
  }
  if(qualified&&allowed("plan_drift")&&store.same(g,"plan:compare")){
    const d=record(store.approval(g,"doctor:plan_drift","diagnostics","plan_drift"));
    const comparison=await compareInstalledPlan({planKey:d?.planKey,revisionId:d?.revisionId},installedComparison(store,g,s.database,s.planReader,signal));
    set("plan_drift",comparison.status==="in_sync"?"pass":comparison.status==="drift"||comparison.status==="missing"?"fail":comparison.status==="denied"?"denied":"unavailable");
  }else set("plan_drift","unavailable");
  if(qualified&&allowed("last_successful_run")&&s.sweep){
    const installed=s.sweep.resolve(g);
    if(installed){
      // Bind the independent diagnostic authority to the already authenticated
      // operation. External clock and lineage are not synthesized here.
      const authority:InstalledSweepAuthority={current:()=>{
        if(!allowed("last_successful_run"))return null;
        const a=record(installed.authority.current()),scope=record(a?.scope);
        if(!a||!scope||scope.installationId!==g.installationId||scope.projectId!==g.projectId||scope.environment!==g.environment||
          scope.databaseBinding!==g.binding||scope.databaseName!==s.catalog.target.databaseName||scope.schema!==s.catalog.target.schema||
          scope.runtimeRole!==s.catalog.target.roles.runtime||a.actor!==g.actor||a.authorityVersion!==g.authorityVersion||
          a.policyVersion!==g.policyVersion||a.restoreEpoch!==g.restoreEpoch)return null;
        return a;
      },lineage:()=>installed.authority.lineage(),clock:()=>installed.authority.clock()};
      const sweep=await inspectInstalledSweep(createInstalledSweepDiagnostics(authority,installed.transport));
      set("last_successful_run",sweep.status);
    }else set("last_successful_run","unavailable");
  }else set("last_successful_run","unavailable");
  for(const n of ["admin_posture","scheduler_authentication","keyring","guidance"] as const){
    const source=s.checks?.[n]??(n==="keyring"&&s.worker?.checkKeyring?((g:OperatorGrant,signal:AbortSignal)=>s.worker!.checkKeyring!(g,signal)):undefined);
    if(!allowed(n)||!source||!qualified){set(n,"unavailable");continue;}
    try{const observed=await source(g,signal);set(n,["pass","fail","unavailable","denied"].includes(observed)?observed:"unavailable");}catch{set(n,"unavailable");}
  }
  const checks=checkNames.map(check=>({check,status:allowed(check)?result.get(check)??"unavailable":"denied" as const,...(allowed(check)&&detail.get(check)?{detail:detail.get(check)!}:{})}));
  return {status:checks.every(c=>c.status==="pass")?"ok":checks.some(c=>c.status==="fail")?"failed":"partial",checks};
}
async function testWebhook(s:InstalledHostSources,store:OperationsAuthorityStore,g:OperatorGrant,provider:string,signal:AbortSignal):Promise<Payload>{
  if(!s.webhook||provider!==g.provider||g.environment!=="test")return denied();
  return await store.fence<Payload>(g,"webhook:test",async()=>{
    const approved=record(store.approval(g,"webhook:test","webhook","destination"));
    if(!approved||approved.enabled!==true||approved.environment!=="test"||approved.provider!==g.provider||approved.accountId!==g.accountId||
       approved.binding!==g.binding||typeof approved.destination!=="string")return denied();
    const candidate=await s.webhook!.resolve(g,signal);
    if(!candidate||candidate.destination!==approved.destination||candidate.request.url!=="https://rqxp-operations.local/test-webhook"||
      !sameBinding(candidate.endpoint.binding,g)||!store.same(g,"webhook:test")||signal.aborted)return denied();
    let admitted=false,persisted=false;
    const handler=webhookHandler({...candidate.endpoint,async admit(request){
      return !signal.aborted&&store.same(g,"webhook:test")&&await candidate.endpoint.admit(request)&&store.same(g,"webhook:test");
    },async persist(binding,digest,envelope){
      if(!sameBinding(binding,g)||signal.aborted||!store.same(g,"webhook:test"))throw Error("denied");
      const identity=createHash("sha256").update(JSON.stringify([g.installationId,g.projectId,g.accountId,g.provider,digest])).digest("hex");
      if(!store.append(g,"webhook:test","webhook.fixture",identity,"admitted"))throw Error("replay");
      admitted=true;
      await persistDelivery(s.database,binding,digest,envelope);
      // Fresh exact scoped durable observation, not merely an adapter response.
      const verified=await runTransaction(s.database,{maxRetries:0},async tx=>{
        const row=await tx.db.selectFrom("webhook_events").select("id").where("project_id","=",g.projectId)
          .where("environment","=",g.environment).where("account_id","=",g.accountId).where("payload_digest","=",digest).executeTakeFirst();
        return !!row;
      });
      if(verified.status!=="committed"||verified.cleanupFailed||!verified.value||!store.same(g,"webhook:test"))throw Error("unconfirmed inbox");
      persisted=store.append(g,"webhook:test","webhook.receipt",identity,"confirmed");
      if(!persisted)throw Error("unconfirmed journal");
    }});
    const response=await handler(candidate.request);
    return response.status===200&&persisted?{status:"ok"}:admitted?{status:"outcome_unknown"}:denied();
  }).catch(()=>null)??{status:"outcome_unknown"};
}

/** Compose once at trusted host startup. The client can submit intent only. */
export function createInstalledOperationsHandler(store:OperationsAuthorityStore,s:InstalledHostSources){
  return createAuthenticatedHandler(store,async(g:OperatorGrant,request:WireRequest,signal:AbortSignal):Promise<Payload>=>{
    const intent=request.intent;
    if(intent.action==="doctor")return diagnostic(s,store,g,signal);
    if(intent.action==="checkout.ready"||intent.action==="checkout.present"||intent.action==="checkout.start"||intent.action==="checkout.reconcile"||intent.action==="checkout.webhook")return denied();
    const permission=({"plan.compare":"plan:compare","plan.apply":"plan:prepare","plan.recover":"plan:recover","vault.rotate":"vault:rotate","webhook.test":"webhook:test"})[intent.action];
    if(!await bound(s,store,g,permission,signal))return unavailable();
    // Mutations require positively verified installed migration history and
    // restricted role posture. Do not substitute owner credentials or a
    // timestamp for schema qualification.
    if(intent.action!=="plan.compare"){
      const installed=await doctorInstallation(s.catalog);
      if(installed.checks.some(check=>check.status!=="pass")||signal.aborted||!store.same(g,permission))return unavailable();
    }
    switch(intent.action){
      case "plan.compare":{
        const compared=await compareInstalledPlan({planKey:intent.planKey,revisionId:intent.revisionId},installedComparison(store,g,s.database,s.planReader,signal));
        if(compared.status==="in_sync")return {status:"ok",differences:[]};
        if(compared.status==="drift"||compared.status==="missing")return {status:"failed",differences:compared.differences};
        return compared.status==="denied"?denied():unavailable();
      }
      case "plan.apply":return applyInstalledPlan(store,g,s.database,{planKey:intent.planKey,approvalRef:intent.approvalRef},s.planApply,signal);
      case "plan.recover":return recoverInstalledPlan(store,g,s.database,intent.commandId,s.planApply,signal);
      case "vault.rotate":return rotateWithJournal(store,g,{approvalRef:intent.approvalRef,limit:intent.limit},s.worker,signal);
      case "webhook.test":return testWebhook(s,store,g,intent.provider,signal);
    }
  });
}
export async function startInstalledOperationsHost(endpoint:OperationsEndpoint,paths:AuthorityStorePaths,sources:Omit<InstalledHostSources,"database">):Promise<{close():Promise<void>}>{
  if(endpoint.version!==CORE_OPERATIONS_VERSION)throw Error("installed operations package version mismatch");
  const target=validateOperation(sources.catalog,"runtimeConnectionUrl");
  const database=createDatabaseClient<DatabaseSchema>({database:target.database,schema:target.target.schema,
    poolOptions:{maxConnections:2,connectionTimeoutMillis:5000,idleTimeoutMillis:5000,statementTimeoutMillis:5000,queryTimeoutMillis:7000}});
  let store:OperationsAuthorityStore|undefined;
  try{
    store=await OperationsAuthorityStore.open(paths);
    const host=await startOperationsTransport(endpoint,createInstalledOperationsHandler(store,{...sources,database}));
    const owned=store;
    return {async close(){await host.close();try{await database.close();}finally{owned.close();}}};
  }catch(e){try{await database.close();}finally{store?.close();}throw e;}
}
