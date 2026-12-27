import type {
  AdminInputMap, AdminResultMap, AdminPage, AdminSessionView
} from "@rooqx-pay/core/types";

export const readPaths = {
  session: "session", customers: "customers", payments: "payments", subscriptions: "subscriptions",
  balances: "balances", entitlements: "entitlements", timeline: "timeline",
  backlog: "backlog", health: "health", credentials: "credentials"
} as const;
export const writePaths = {
  refund: "refunds", exceptionalRefund: "refunds/exceptional", cancelSubscription: "subscriptions/cancel",
  extendTrial: "subscriptions/extend-trial", replayHook: "hooks/replay", adjustCredits: "credits/adjust",
  resolveCase: "cases/resolve", validateCredential: "credentials/validate"
} as const;
export type ReadAction = keyof typeof readPaths;
export type WriteAction = keyof typeof writePaths;
export type Failure = "invalid" | "denied" | "conflict" | "unknown" | "limited" | "unavailable" | "network" | "malformed";
export class AdminFailure extends Error {
  constructor(readonly kind: Failure) { super(kind); this.name = "AdminFailure"; }
}
export function failureOf(error: unknown): Failure {
  return error instanceof AdminFailure ? error.kind : "network";
}
/** No response body, provider message, request header or proof enters user-facing errors. */
export const failureText: Record<Failure, string> = {
  invalid: "The server rejected the request. Check the identifiers and values.",
  denied: "Access denied or proof expired. Reauthenticate with your host app and verify access. Do not automatically resubmit.",
  conflict: "The server rejected this command because its intent differs. Review the original command before proceeding.",
  unknown: "Outcome unknown or still in progress. Review the server record; only explicitly replay the identical command.",
  limited: "Rate limit reached. Wait before checking again; no automatic retry.",
  unavailable: "This capability or dependency is unavailable. No success is claimed.",
  network: "Could not reach the administration API. Check your host connection.",
  malformed: "The administration API returned an unexpected response. No data was displayed."
};
const bad = (): never => { throw new AdminFailure("malformed"); };
const object = (x: unknown): Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : bad();
const match = (x: unknown, pattern: RegExp): string => typeof x === "string" && pattern.test(x) ? x : bad();
const oneOf = <T extends string>(x: unknown, choices: readonly T[]): T => typeof x === "string" && choices.includes(x as T) ? x as T : bad();
const bool = (x: unknown): boolean => typeof x === "boolean" ? x : bad();
const integer = (x: unknown, min: number, max: number): number => typeof x === "number" && Number.isSafeInteger(x) && x >= min && x <= max ? x : bad();
export const isUuid = (x: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const id = (x: unknown): string => typeof x === "string" && isUuid(x) ? x : bad();
export const isPositive = (x: string): boolean => /^[1-9][0-9]{0,18}$/.test(x) && BigInt(x) <= 9223372036854775807n;
const count = (x: unknown): string => match(x, /^(0|[1-9][0-9]{0,38})$/);
const amount = (x: unknown): string => typeof x === "string" && isPositive(x) ? x : bad();
const currency = (x: unknown): string => match(x, /^[A-Z]{3}$/);
export const isIso = (x: string): boolean => x.length <= 32 && Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x;
const date = (x: unknown): string => typeof x === "string" && isIso(x) ? x : bad();
const nullableDate = (x: unknown): string | null => x === null ? null : date(x);
const list = <T>(x: unknown, limit: number, decode: (x: unknown) => T): T[] => Array.isArray(x) && x.length <= limit ? x.map(decode) : bad();
const roles = ["viewer", "operator", "owner"] as const;
const paymentStates = ["pending", "processing", "uncertain", "failed", "cancelled", "quarantined", "succeeded"] as const;
const refundStates = ["none", "pending", "partial", "full"] as const;
const refundRecordStates = ["pending", "sending", "processing", "uncertain", "needs_attention", "succeeded", "failed", "reversed"] as const;
const eventKinds = ["capture","payment_captured","payment_succeeded","payment_failed","refund_reserved","refund_succeeded","refund_failed","refund_reversed",
  "trial_started","trial_extended","trial_conversion_vetoed","subscription_revoked_immediately","subscription_scheduled_stop","subscription_renewed",
  "case_resolution","credit_hold","credit_release","billing_observed","other"] as const;

/** Project only the server's documented masked DTO fields. Unknown fields are discarded;
 * malformed values fail closed rather than being reflected in the host document. */
export function decodeSession(value: unknown): AdminSessionView {
  const o = object(value);
  return { role: oneOf(o.role, roles), environment: oneOf(o.environment, ["test","live"] as const),
    csrf: o.csrf === null ? null : match(o.csrf, /^\d{1,16}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/), expiresAt: nullableDate(o.expiresAt) };
}
function page<T extends {id:string}>(v: unknown, row: (v: unknown) => T, q: {limit?:number;cursor?:string}): AdminPage<T> {
  const o = object(v), items = list(o.items, q.limit ?? 25, row);
  const nextCursor = o.nextCursor === null ? null : id(o.nextCursor);
  let last = q.cursor ?? "";
  for (const item of items) { if (item.id <= last) bad(); last = item.id; }
  if (nextCursor !== null && (items.length === 0 || nextCursor !== last)) bad();
  return {items,nextCursor};
}
const customerRow = (v: unknown) => { const o = object(v); return {id:id(o.id),createdAt:date(o.createdAt),scrubbed:bool(o.scrubbed)}; };
const paymentRow = (v: unknown) => { const o = object(v);return {id:id(o.id),customerId:id(o.customerId),amountMinor:amount(o.amountMinor),currency:currency(o.currency),
  status:oneOf(o.status,paymentStates),refundStatus:oneOf(o.refundStatus,refundStates),disputeStatus:oneOf(o.disputeStatus,["none","open","won","lost"] as const),
  createdAt:date(o.createdAt),capturedAt:nullableDate(o.capturedAt)}; };
const subscriptionRow = (v: unknown) => { const o = object(v);return {id:id(o.id),customerId:id(o.customerId),
  state:oneOf(o.state,["incomplete","trialing","active","past_due","paused","canceled","expired"] as const),trialEnd:nullableDate(o.trialEnd),paidThrough:nullableDate(o.paidThrough),
  cancelAt:nullableDate(o.cancelAt),autoRenew:bool(o.autoRenew),revokedAt:nullableDate(o.revokedAt)}; };
const credentialRow = (v: unknown) => { const o=object(v);return {id:id(o.id),accountId:id(o.accountId),provider:oneOf(o.provider,["stripe","paystack","flutterwave"] as const),
  purpose:oneOf(o.purpose,["api","signing","other"] as const),source:oneOf(o.source,["environment","vault"] as const),version:integer(o.version,1,2147483647),
  activatedAt:nullableDate(o.activatedAt),validUntil:nullableDate(o.validUntil),revokedAt:nullableDate(o.revokedAt),disabled:bool(o.disabled),hint:oneOf(o.hint,["••••"] as const)}; };
function rowsMatch<T>(p:AdminPage<T>, predicate:(x:T)=>boolean):AdminPage<T> { if (!p.items.every(predicate)) bad(); return p; }

export function decodeRead<A extends ReadAction>(action:A,value:unknown,input:AdminInputMap[A]):AdminResultMap[A] {
  const q = input as Record<string, string | number | undefined>;
  let res: unknown;
  switch(action) {
    case "session": res=decodeSession(value);break;
    case "customers":res=rowsMatch(page(value,customerRow,input as AdminInputMap["customers"]),r=>!q.id||r.id===q.id);break;
    case "payments":res=rowsMatch(page(value,paymentRow,input as AdminInputMap["payments"]),r=>(!q.id||r.id===q.id)&&(!q.customerId||r.customerId===q.customerId));break;
    case "subscriptions":res=rowsMatch(page(value,subscriptionRow,input as AdminInputMap["subscriptions"]),r=>(!q.id||r.id===q.id)&&(!q.customerId||r.customerId===q.customerId));break;
    case "credentials":res=rowsMatch(page(value,credentialRow,input as AdminInputMap["credentials"]),r=>!q.accountId||r.accountId===q.accountId);break;
    case "timeline":res=page(value,v=>{const o=object(v);return{id:id(o.id),kind:oneOf(o.kind,eventKinds),observedAt:date(o.observedAt)};},input as AdminInputMap["timeline"]);break;
    case "balances": {const o=object(value);res={available:count(o.available),expired:count(o.expired),held:count(o.held)};break;}
    case "entitlements":{const o=object(value);res={features:list(o.features,100,v=>match(v,/^[A-Za-z0-9_.:-]{1,128}$/)),capped:bool(o.capped),spendableCredits:count(o.spendableCredits)};break;}
    case "backlog":res=list(value,7,v=>{const o=object(v);const n=integer(o.count,0,1000),capped=bool(o.capped);if(capped!==(n===1000))bad();
      return {kind:oneOf(o.kind,["inbox","hooks","refunds","checkout_attempts","payments","subscriptions","cases"] as const),count:n,capped};});break;
    case "health": {const o=object(value);if(o.ready!==true)bad();res={ready:true,lastSuccessfulJobAt:nullableDate(o.lastSuccessfulJobAt)};break;}
  }
  return res as AdminResultMap[A];
}

export type WriteResult = {id:string;state:"reserved"|"refund_recorded"|"completed"|"not_applied"|"eligible";detail?:string};
/** A refund response records reservation/state only, never proves a provider payment. */
export function decodeWrite(action:WriteAction,value:unknown,input:AdminInputMap[WriteAction],expectedCurrency?:string):WriteResult {
  const o=object(value), q=input as unknown as Record<string,unknown>;
  if(action==="refund"||action==="exceptionalRefund"){
    const rid=id(o.id),state=oneOf(o.status,refundRecordStates),units=amount(o.amountMinor),code=currency(o.currency);
    if(id(o.paymentId)!==q.paymentId||units!==q.amountMinor||expectedCurrency!==code)bad();
    return {id:rid,state:state==="pending"?"reserved":"refund_recorded",detail:units+" "+code+" minor units; recorded refund status: "+state+". Not proof of provider settlement."};
  }
  if(action==="adjustCredits"){if(o.status!=="completed")bad();return {id:id(o.groupId),state:"completed"};}
  if(action==="validateCredential"){
    const account=id(o.accountId),version=integer(o.version,1,2147483647),purpose=oneOf(o.purpose,["api","signing"] as const);
    if(o.status!=="eligible"||account!==q.accountId||purpose!==q.purpose||(q.version!==undefined&&version!==q.version)||o.hint!=="••••")bad();
    const source=oneOf(o.source,["environment","vault"] as const);
    return {id:account,state:"eligible",detail:purpose+" v"+version+" ("+source+"), masked ••••"};
  }
  const rid=id(o.id), expected=action==="replayHook"?q.deliveryKey:action==="resolveCase"?q.caseId:q.subscriptionId;
  if(rid!==expected)bad();
  return {id:rid,state:oneOf(o.status,["completed","not_applied"] as const)};
}

/** Only the documented exact mounted admin path on the host origin is supported. */
export function validateBase(base:string,origin:string):string {
  if(typeof base!=="string"||!/^https?:\/\//.test(origin))throw new AdminFailure("invalid");
  const host=new URL(origin);
  if(host.protocol!=="https:"&&!["localhost","127.0.0.1","[::1]"].includes(host.hostname))throw new AdminFailure("invalid");
  const path="/api/pay/admin";
  if(![path,path+"/",origin+path,origin+path+"/"].includes(base))throw new AdminFailure("invalid");
  return origin+path;
}
function classify(status:number,v:unknown,write:boolean):Failure {
  if(status===400)return "invalid";
  if(status===401||status===403)return "denied";
  if(status===409){if(!write)return "denied";return v&&typeof v==="object"&&"error" in v&&v.error==="IDEMPOTENCY_CONFLICT"?"conflict":"unknown";}
  if(status===429)return "limited";
  if(status===503||status===404||status===405)return "unavailable";
  return "unknown";
}
export interface AdminClient {
  read<A extends ReadAction>(action:A,input:AdminInputMap[A],signal:AbortSignal):Promise<AdminResultMap[A]>;
  write(action:WriteAction,input:AdminInputMap[WriteAction],proof:string,signal:AbortSignal,expectedCurrency?:string):Promise<WriteResult>;
}
/** Browser transport: never use standalone credentials, follow redirects, or expose backend errors. */
export function makeClient(base:string,origin:string,transport:typeof fetch=fetch):AdminClient {
  const prefix=validateBase(base,origin);
  async function request(path:string,query:Record<string,unknown>|null,body:Record<string,unknown>|null,proof:string|undefined,signal:AbortSignal) {
    const destination=new URL(prefix+"/"+path);
    if(query)for(const [k,v] of Object.entries(query))if(v!==undefined)destination.searchParams.set(k,String(v));
    const headers:Record<string,string>={Accept:"application/json","X-RQXP-Admin":"1"};
    if(body){headers["Content-Type"]="application/json";headers["X-RQXP-CSRF"]=proof??"";}
    let response:Response;
    try {
      response=await transport(destination.href,{method:body?"POST":"GET",headers,credentials:"same-origin",mode:"same-origin",redirect:"error",
        // WebKit can send Origin:null for POST with no-referrer. Strict-origin
        // preserves the exact host origin required by the server without sending
        // the host page path/query; cross-origin redirects remain forbidden.
        cache:"no-store",referrerPolicy:body?"strict-origin":"no-referrer",signal,...(body?{body:JSON.stringify(body)}:{})});
    }catch{throw new AdminFailure(body?"unknown":"network");}
    if(signal.aborted||response.redirected||response.url!==destination.href)throw new AdminFailure(body?"unknown":"malformed");
    let v:unknown=null;
    try {
      if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")??""))throw new Error();
      const text=await response.text();if(text.length>262144)throw new Error();v=JSON.parse(text) as unknown;
    }catch{if(response.ok)throw new AdminFailure(body?"unknown":"malformed");}
    if(response.status!==200)throw new AdminFailure(classify(response.status,v,body!==null));
    return v;
  }
  return {
    async read(action,input,signal){return decodeRead(action,await request(readPaths[action],{...input},null,undefined,signal),input);},
    async write(action,input,proof,signal,expectedCurrency){
      const result=await request(writePaths[action],null,{...input},proof,signal);
      try{return decodeWrite(action,result,input,expectedCurrency);}catch{throw new AdminFailure("unknown");}
    }
  };
}
