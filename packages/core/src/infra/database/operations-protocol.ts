import { types } from "node:util";
export const protocol="rqxp-installed/1";
export const actions=["doctor","plan.compare","plan.apply","plan.recover","vault.rotate","webhook.test","checkout.ready","checkout.present","checkout.start","checkout.reconcile","checkout.webhook"] as const;
export type Action=typeof actions[number];
export type LegacyIntent=
  | {action:"doctor"}
  | {action:"plan.compare";planKey:string;revisionId:string}
  | {action:"plan.apply";planKey:string;approvalRef:string}
  | {action:"plan.recover";commandId:string}
  | {action:"vault.rotate";approvalRef:string;limit:number}
  | {action:"webhook.test";provider:"stripe"|"paystack"|"flutterwave"};
export type Intent=LegacyIntent
  | ({projectId:string;installationId:string;readinessNonce:string}&(
      {action:"checkout.present";token:string}|
      {action:"checkout.start";token:string;presentation:"browser"|"redirect";proof?:string}|
      {action:"checkout.reconcile"}|{action:"checkout.ready"}|{action:"checkout.webhook";body:string;signature:string}));
export type Request=Readonly<{protocol:typeof protocol;version:string;id:string;intent:Intent}>;
export const checkNames=["runtime","connectivity","runtime_identity","schema_owner","runtime_permissions","migration_history","account","mode","signing","plan_drift","admin_posture","scheduler_authentication","last_successful_run","keyring","guidance"] as const;
export type CheckName=typeof checkNames[number];
export type CheckState="pass"|"fail"|"unavailable"|"denied";
const details=["not_checked","invalid_configuration","connected","connection_failed","identity_verified","identity_mismatch","schema_verified","schema_mismatch","permissions_verified","permissions_mismatch","history_verified","history_mismatch","history_unreadable","probe_failed","cleanup_failed","schema_missing","objects_missing","history_missing"] as const;
export type WireCheck=Readonly<{check:CheckName;status:CheckState;detail?:typeof details[number]}>;
export const differenceNames=["amountMinor","currency","interval","intervalCount","active","productRevision","features"] as const;
export type Difference=typeof differenceNames[number];
export type Status="ok"|"denied"|"unavailable"|"failed"|"review_required"|"outcome_unknown"|"partial"|"pending";
import type { CheckoutPresentation,CheckoutStartResult,RecoverySummary } from "../../types";
export type LegacyPayload=Readonly<{status:Status;checks?:readonly WireCheck[];differences?:readonly Difference[];commandId?:string;revisionId?:string;
  rewrapped?:number;alreadyCurrent?:number;reviewRequired?:number;unknown?:number;unprocessed?:number;remaining?:number|null;complete?:boolean;
  approvedRows?:number;verifiedRows?:number;coverage?:"complete"|"partial";versionCounts?:readonly Readonly<{version:number;count:number}>[]}>;
export type Payload=LegacyPayload&Readonly<{checkoutView?:CheckoutPresentation;checkoutStart?:CheckoutStartResult;checkoutRecovery?:RecoverySummary;checkoutWebhookStatus?:number}>;
export type Response=Readonly<{protocol:typeof protocol;version:string;id:string;result:Payload}>;
export const MAX_FRAME=32768;
export const MAX_CHECKOUT_FRAME=1_420_000;
const token=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9_.:-]{1,128}$/.test(v);
const uuid=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const nonce=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const one=<T extends string>(v:unknown,a:readonly T[]):v is T=>typeof v==="string"&&a.includes(v as T);
export function record(value:unknown):Record<string,unknown>|null{
  if(value===null||typeof value!=="object"||types.isProxy(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))return null;
  const out:Record<string,unknown>=Object.create(null);
  for(const key of Reflect.ownKeys(value)){
    if(typeof key!=="string"||["__proto__","constructor","prototype"].includes(key))return null;
    const d=Object.getOwnPropertyDescriptor(value,key);
    if(!d||!("value" in d)||!d.enumerable)return null;
    out[key]=d.value;
  }
  return out;
}
const keys=(r:Record<string,unknown>,k:readonly string[])=>Object.keys(r).length===k.length&&k.every(x=>Object.hasOwn(r,x));
export function parseIntent(raw:unknown):Intent|null{
  const r=record(raw);if(!r||!one(r.action,actions))return null;
  switch(r.action){
    case "checkout.ready":case "checkout.present":case "checkout.start":case "checkout.reconcile":case "checkout.webhook":{
      if(!uuid(r.projectId)||!token(r.installationId)||!uuid(r.readinessNonce))return null;
      const base={projectId:r.projectId,installationId:r.installationId,readinessNonce:r.readinessNonce};
      if(r.action==="checkout.webhook"){
        if(!keys(r,["action","projectId","installationId","readinessNonce","body","signature"])||
          typeof r.body!=="string"||r.body.length>1_398_104||! /^[A-Za-z0-9+/]*={0,2}$/.test(r.body)||
          typeof r.signature!=="string"||r.signature.length>4096||/[\r\n]/.test(r.signature))return null;
        const bytes=Buffer.from(r.body,"base64");if(bytes.length>1_048_576||bytes.toString("base64")!==r.body)return null;
        return {...base,action:r.action,body:r.body,signature:r.signature};
      }
      if(r.action==="checkout.reconcile"||r.action==="checkout.ready")return keys(r,["action","projectId","installationId","readinessNonce"])?{...base,action:r.action}:null;
      if(typeof r.token!=="string"||! /^[A-Za-z0-9_-]{43}$/.test(r.token))return null;
      if(r.action==="checkout.present")return keys(r,["action","projectId","installationId","readinessNonce","token"])?{...base,action:r.action,token:r.token}:null;
      if(r.presentation==="redirect"&&keys(r,["action","projectId","installationId","readinessNonce","token","presentation"]))return {...base,action:r.action,token:r.token,presentation:r.presentation};
      if(r.presentation==="browser"&&typeof r.proof==="string"&&/^[0-9]{1,16}\.[A-Za-z0-9_-]{43}$/.test(r.proof)&&keys(r,["action","projectId","installationId","readinessNonce","token","presentation","proof"]))return {...base,action:r.action,token:r.token,presentation:r.presentation,proof:r.proof};
      return null;
    }
    case "doctor":return keys(r,["action"])?{action:r.action}:null;
    case "plan.compare":return keys(r,["action","planKey","revisionId"])&&token(r.planKey)&&uuid(r.revisionId)?{action:r.action,planKey:r.planKey,revisionId:r.revisionId}:null;
    case "plan.apply":return keys(r,["action","planKey","approvalRef"])&&token(r.planKey)&&token(r.approvalRef)?{action:r.action,planKey:r.planKey,approvalRef:r.approvalRef}:null;
    case "plan.recover":return keys(r,["action","commandId"])&&uuid(r.commandId)?{action:r.action,commandId:r.commandId}:null;
    case "vault.rotate":return keys(r,["action","approvalRef","limit"])&&token(r.approvalRef)&&typeof r.limit==="number"&&Number.isInteger(r.limit)&&r.limit>=1&&r.limit<=25?
      {action:r.action,approvalRef:r.approvalRef,limit:r.limit}:null;
    case "webhook.test":return keys(r,["action","provider"])&&one(r.provider,["stripe","paystack","flutterwave"] as const)?{action:r.action,provider:r.provider}:null;
  }
}
export function parseRequest(raw:unknown,version:string):Request|null{
  const r=record(raw);if(!r||!keys(r,["protocol","version","id","intent"])||r.protocol!==protocol||r.version!==version||!nonce(r.id))return null;
  const intent=parseIntent(r.intent);return intent?Object.freeze({protocol,version,id:r.id,intent:Object.freeze(intent)}):null;
}
const statuses=["ok","denied","unavailable","failed","review_required","outcome_unknown","partial","pending"] as const;
const count=(x:unknown):x is number=>typeof x==="number"&&Number.isSafeInteger(x)&&x>=0&&x<=1_000_000;
function dense(raw:unknown,max:number):unknown[]|null{
  if(!Array.isArray(raw)||types.isProxy(raw)||Object.getPrototypeOf(raw)!==Array.prototype||raw.length>max||Reflect.ownKeys(raw).length!==raw.length+1)return null;
  const out:unknown[]=[];for(let i=0;i<raw.length;i++){const d=Object.getOwnPropertyDescriptor(raw,String(i));if(!d||!("value" in d)||!d.enumerable)return null;out.push(d.value);}return out;
}
/** Exact, bounded redacted result schema. Never send arbitrary service objects, error strings or secrets. */
export function parsePayload(raw:unknown,action:Action):Payload|null{
  const r=record(raw);if(!r||!one(r.status,statuses))return null;
  if(keys(r,["status"]))return ((action==="webhook.test"||action==="checkout.ready")&&r.status==="ok"||["denied","unavailable","failed","review_required","outcome_unknown","pending"].includes(r.status))?{status:r.status}:null;
  if(action==="checkout.start"&&keys(r,["status","checkoutStart"])&&r.status==="ok"){
    const start=record(r.checkoutStart);if(!start)return null;
    if(keys(start,["state"])&&start.state==="pending")return {status:"ok",checkoutStart:{state:"pending"}};
    if(!keys(start,["state","url"])||start.state!=="redirect"||typeof start.url!=="string"||start.url.length>2048)return null;
    try{const u=new URL(start.url);if(u.origin!=="https://checkout.stripe.com"||u.username||u.password||u.hash)return null;}catch{return null;}
    return {status:"ok",checkoutStart:{state:"redirect",url:start.url}};
  }
  if(action==="checkout.present"&&keys(r,["status","checkoutView"])&&r.status==="ok"){
    const view=record(r.checkoutView);if(!view||!one(view.state,["ready","pending","completed","expired","cancelled"] as const)||
      typeof view.amountMinor!=="string"||!/^[1-9][0-9]{0,18}$/.test(view.amountMinor)||view.currency!=="USD"||
      typeof view.brand!=="string"||!view.brand||view.brand.length>120)return null;
    // First lane permits one bounded principal, not arbitrary cart/credit DTOs.
    const result:CheckoutPresentation={state:view.state,amountMinor:view.amountMinor,currency:"USD",brand:view.brand};
    if(view.state==="ready"){
      const form=record(view.form);
      if(!keys(view,["state","amountMinor","currency","brand","form"])||!form||!keys(form,["action","proof"])||
        typeof form.action!=="string"||!/^\/api\/pay\/checkout\/[A-Za-z0-9_-]{43}\/start$/.test(form.action)||
        typeof form.proof!=="string"||! /^[0-9]{1,16}\.[A-Za-z0-9_-]{43}$/.test(form.proof))return null;
      result.form={action:form.action,proof:form.proof};
    }else if(!keys(view,["state","amountMinor","currency","brand"]))return null;
    return {status:"ok",checkoutView:result};
  }
  if(action==="checkout.webhook"&&keys(r,["status","checkoutWebhookStatus"])&&r.status==="ok"&&typeof r.checkoutWebhookStatus==="number"&&[200,400,401,413,429,503].includes(r.checkoutWebhookStatus))
    return {status:"ok",checkoutWebhookStatus:r.checkoutWebhookStatus};
  if(action==="checkout.reconcile"&&keys(r,["status","checkoutRecovery"])&&r.status==="ok"){
    const v=record(r.checkoutRecovery);
    if(!v||!keys(v,["processed","healed","skipped","remaining","durationMs","partialFailures"])||!count(v.processed)||!count(v.healed)||!count(v.skipped)||
      !(v.remaining===null||count(v.remaining))||!count(v.durationMs)||!count(v.partialFailures))return null;
    return {status:"ok",checkoutRecovery:{processed:v.processed,healed:v.healed,skipped:v.skipped,remaining:v.remaining,durationMs:v.durationMs,partialFailures:v.partialFailures}};
  }
  if(action==="doctor"&&keys(r,["status","checks"])&&["ok","partial","failed"].includes(r.status)){
    const rows=dense(r.checks,checkNames.length);if(!rows)return null;
    const checks:WireCheck[]=[];const seen=new Set<string>();
    for(const raw of rows){const c=record(raw);if(!c||!(keys(c,["check","status"])||keys(c,["check","status","detail"])&&one(c.detail,details))||!one(c.check,checkNames)||!one(c.status,["pass","fail","unavailable","denied"] as const)||seen.has(c.check))return null;
      seen.add(c.check);checks.push({check:c.check,status:c.status,...(one(c.detail,details)?{detail:c.detail}:{})});}
    if(checks.length!==checkNames.length||r.status==="ok"&&checks.some(c=>c.status!=="pass"))return null;
    return {status:r.status,checks};
  }
  if(action==="plan.compare"&&keys(r,["status","differences"])&&["ok","failed"].includes(r.status)){
    const list=dense(r.differences,differenceNames.length);if(!list||!list.every(v=>one(v,differenceNames))||new Set(list).size!==list.length||r.status==="ok"&&list.length!==0)return null;
    return {status:r.status,differences:list as Difference[]};
  }
  if((action==="plan.apply"||action==="plan.recover")&&keys(r,["status","commandId"])&&["pending","review_required","outcome_unknown"].includes(r.status)&&uuid(r.commandId))return {status:r.status,commandId:r.commandId};
  if((action==="plan.apply"||action==="plan.recover")&&keys(r,["status","revisionId"])&&r.status==="ok"&&uuid(r.revisionId))return {status:r.status,revisionId:r.revisionId};
  if(action==="vault.rotate"&&keys(r,["status","rewrapped","alreadyCurrent","reviewRequired","unknown","unprocessed","remaining","complete","approvedRows","verifiedRows","coverage","versionCounts"])&&
    ["partial","ok"].includes(r.status)&&count(r.rewrapped)&&count(r.alreadyCurrent)&&count(r.reviewRequired)&&count(r.unknown)&&count(r.unprocessed)&&
    (r.remaining===null||count(r.remaining))&&typeof r.complete==="boolean"&&count(r.approvedRows)&&r.approvedRows<=25&&
    count(r.verifiedRows)&&r.verifiedRows<=r.approvedRows&&one(r.coverage,["complete","partial"] as const)&&
    r.rewrapped+r.alreadyCurrent<=25&&r.rewrapped+r.alreadyCurrent<=r.verifiedRows&&r.reviewRequired<=r.approvedRows&&
    r.unprocessed<=r.approvedRows&&r.unknown<=25&&
    (r.status==="ok"?r.complete===true&&r.coverage==="complete"&&r.verifiedRows===r.approvedRows&&r.remaining===0&&r.unknown===0&&r.reviewRequired===0&&r.unprocessed===0:
      r.complete===false&&r.coverage==="partial"&&r.remaining===null)){
    const rows=dense(r.versionCounts,25);if(!rows)return null;
    const versionCounts:{version:number;count:number}[]=[];let total=0,last=0;
    for(const raw of rows){
      const c=record(raw);
      if(!c||!keys(c,["version","count"])||typeof c.version!=="number"||!Number.isSafeInteger(c.version)||c.version<=last||c.version>2147483647||
        !count(c.count)||c.count<1||c.count>r.approvedRows)return null;
      last=c.version;total+=c.count;versionCounts.push({version:c.version,count:c.count});
    }
    if(total!==r.verifiedRows||r.status==="ok"&&versionCounts.length>(r.approvedRows===0?0:1))return null;
    return {status:r.status,rewrapped:r.rewrapped,alreadyCurrent:r.alreadyCurrent,reviewRequired:r.reviewRequired,unknown:r.unknown,unprocessed:r.unprocessed,
      remaining:r.remaining,complete:r.complete,approvedRows:r.approvedRows,verifiedRows:r.verifiedRows,coverage:r.coverage,versionCounts};
  }
  if(action==="webhook.test"&&keys(r,["status"])&&r.status==="ok")return {status:"ok"};
  return null;
}
export function parseResponse(raw:unknown,request:Request):Payload|null{
  const r=record(raw);if(!r||!keys(r,["protocol","version","id","result"])||r.protocol!==protocol||r.version!==request.version||r.id!==request.id)return null;
  return parsePayload(r.result,request.intent.action);
}
