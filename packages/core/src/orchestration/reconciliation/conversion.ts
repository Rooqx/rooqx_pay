import { sql } from "kysely";
import { correlateConversionGraph,correlateConversionFailure,settleMarkedConversionFailure,conversionCredentialCurrent,loadConversionAuthority,settleMarkedConversion,
  type ObservationTarget,type SettlementPolicy } from "../../domain/settlement";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import type { ConversionNoncaptureFailure,ConversionReadProof,ConversionReadCredential,ConversionReadRequest,SyntheticConversionReader } from "../../infra/providers/contract";
import { committed,type InboxDatabase,type InboxTx,type Completion } from "../webhooks/inbox";
import type { LookupHint } from "../webhooks/evidence";
import { RooqxError } from "../../foundation/errors";

export interface ConversionReadTerms {
  mode:"conversion";target:ObservationTarget;binding:MerchantBinding;generation:string;readable:boolean;
  request?:ConversionReadRequest;followUpMs?:number;
}
export type ResolveConversionReader=(request:Readonly<ConversionReadRequest>,budget:{deadline:number;signal:AbortSignal})=>Promise<SyntheticConversionReader>;
export type ConversionAction={kind:"conversion";target:ObservationTarget;graph:ConversionReadProof;credential:ConversionReadCredential;
  generation:string;policy:SettlementPolicy};

/** Marked rows remain visible even if consent/gate is absent, or credentials unavailable. */
export async function conversionTerms(tx:InboxTx,target:ObservationTarget):Promise<ConversionReadTerms|undefined> {
  const a=await tx.db.selectFrom("provider_transactions").selectAll().where("project_id","=",target.projectId)
    .where("environment","=",target.environment).where("customer_id","=",target.customerId).where("order_id","=",target.orderId)
    .where("session_id","=",target.sessionId).where("id","=",target.attemptId).executeTakeFirst();
  if(a?.conversion_trial_claim_id==null) return;
  const m=await tx.db.selectFrom("merchant_provider_accounts").selectAll().where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("id","=",a.account_id).executeTakeFirst();
  if(!m) return;
  const binding={projectId:a.project_id,environment:a.environment,accountId:a.account_id,provider:m.provider,merchantRef:m.merchant_ref};
  let auth;
  try { auth=await loadConversionAuthority(tx,target); }
  catch(e){if(!(e instanceof RooqxError)||e.code!=="VALIDATION_ERROR") throw e;}
  return {mode:"conversion",target,binding,generation:a.generation,readable:!!auth,...(auth?{request:auth.request}:{})};
}

export function graphMatchesHint(g:ConversionReadProof,hint:LookupHint) {
  if(g.kind==="verified_noncapture_failure") return failureMatchesHint(g,hint);
  const ids:Record<string,string>={session:g.session.id,subscription:g.subscription.id,item:g.item.id,invoice:g.invoice.id,
    intent:g.intent.id,charge:g.charge.id,payment:g.charge.id,customer:g.session.customerId,plan:g.item.providerPlanId};
  const known=Object.entries(hint.ids).filter(([key])=>key in ids);
  return hint.provider===g.scope.provider&&hint.environment===g.scope.environment&&hint.merchantRef===g.scope.merchantRef&&
    hint.apiVersion===g.scope.apiVersion&&known.every(([k,v])=>ids[k]===v)&&
    (hint.reference===g.session.reference||known.some(([k,v])=>["session","subscription","invoice","intent","charge","payment"].includes(k)&&ids[k]===v));
}

/** Delivery information is a lookup hint only. A hint naming a charge or
 * other incompatible resource cannot establish that no money was captured. */
function failureMatchesHint(g:ConversionNoncaptureFailure,hint:LookupHint) {
  const ids:Record<string,string>={session:g.session.id,subscription:g.subscription.id,item:g.item.id,invoice:g.invoice.id,
    intent:g.intent.id,customer:g.session.customerId,plan:g.item.providerPlanId};
  const entries=Object.entries(hint.ids).filter(([key])=>key!=="event");
  return hint.provider===g.scope.provider&&hint.environment===g.scope.environment&&hint.merchantRef===g.scope.merchantRef&&
    hint.apiVersion===g.scope.apiVersion&&["payment","subscription"].includes(hint.resource)&&
    entries.every(([k,v])=>ids[k]===v)&&
    (hint.reference===g.session.reference||entries.some(([k,v])=>["session","subscription","invoice","intent"].includes(k)&&v===hint.reference));
}

/** Read-only synthetic verifier using a current independently qualified credential.
 * No real adapter, metadata authority, alternate rail, or mutation capability. */
export async function readConversion(db:InboxDatabase,terms:ConversionReadTerms,policy:SettlementPolicy,
  budget:{deadline:number;signal:AbortSignal},resolve:ResolveConversionReader|undefined,hint?:LookupHint):Promise<ConversionAction|{kind:"review"|"retry"}> {
  if(!terms.readable||!terms.request||!resolve||terms.binding.environment!=="test") return {kind:"review"};
  if(budget.signal.aborted||Date.now()>=budget.deadline) return {kind:"retry"};
  const request=structuredClone(terms.request);
  const reader=await resolve(structuredClone(request),budget);
  if(reader?.kind!=="synthetic-trial-conversion-read-v1"||reader.noFutureDebits!==true||
    reader.qualification?.method!==request.route.method||reader.qualification.region!==request.route.region||
    reader.qualification.apiVersion!==request.route.apiVersion||typeof reader.read!=="function") return {kind:"review"};
  const credential=structuredClone(reader.credential);
  if(!await committed(db,async tx=>{
    const fresh=await loadConversionAuthority(tx,terms.target);
    return !!fresh&&fresh.a.generation===terms.generation&&JSON.stringify(fresh.request)===JSON.stringify(request)&&
      await conversionCredentialCurrent(tx,request,credential);
  })) return {kind:"review"};
  if(budget.signal.aborted||Date.now()>=budget.deadline) return {kind:"retry"};
  const proof=await reader.read(structuredClone(request),hint?structuredClone(hint.ids) as Record<string,string>:undefined,budget);
  if(proof?.kind==="pending") return {kind:"retry"};
  const graph=proof?.kind==="verified_noncapture_failure"?correlateConversionFailure(request,proof):correlateConversionGraph(request,proof);
  if(!graph||(hint&&!graphMatchesHint(graph,hint))) return {kind:"review"};
  return {kind:"conversion",target:terms.target,graph,credential,generation:terms.generation,policy};
}

export async function applyConversionRead(tx:InboxTx,scope:{project_id:string;environment:string;account_id:string},action:ConversionAction):Promise<Completion> {
  if(action.target.projectId!==scope.project_id||action.target.environment!==scope.environment||action.graph.scope.accountId!==scope.account_id) return "review";
  await sql`SAVEPOINT conversion_read`.execute(tx.db);
  try {
    const result=action.graph.kind==="verified_noncapture_failure"
      ?await settleMarkedConversionFailure(tx,action.target,action.graph,action.credential,action.generation)
      :await settleMarkedConversion(tx,action.target,action.graph,action.credential,action.generation,action.policy);
    if(result.kind==="settled"||result.kind==="replay") {
      const fresh=await loadConversionAuthority(tx,action.target);
      if(!fresh||!await conversionCredentialCurrent(tx,fresh.request,action.credential)) throw new RooqxError("OUTCOME_UNKNOWN");
    }
    await sql`RELEASE SAVEPOINT conversion_read`.execute(tx.db);
    if(result.kind==="review"||result.kind==="retry") return result.kind;
    return result.result.disposition==="quarantined"?"review":"processed";
  }catch(error){
    if(!(error instanceof RooqxError)||!["VALIDATION_ERROR","IDEMPOTENCY_CONFLICT"].includes(error.code)) throw error;
    await sql`ROLLBACK TO SAVEPOINT conversion_read`.execute(tx.db);
    await sql`RELEASE SAVEPOINT conversion_read`.execute(tx.db);
    return "review";
  }
}
