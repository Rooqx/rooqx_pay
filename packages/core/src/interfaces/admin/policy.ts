import { z } from "zod";
import type { AdminAction,AdminRole } from "../../types";
import { parse,opaque,uuid,currency } from "../sdk/validation";

/** Single allowlist: unrecognized paths are not administration capabilities. */
export const actions={
  session:{path:"session",method:"GET",role:"viewer"},
  login:{path:"login",method:"POST",role:"viewer"},
  reauthenticate:{path:"reauthenticate",method:"POST",role:"viewer"},
  logout:{path:"logout",method:"POST",role:"viewer"},
  revokeSessions:{path:"sessions/revoke",method:"POST",role:"owner",recent:true},
  customers:{path:"customers",method:"GET",role:"viewer"},
  payments:{path:"payments",method:"GET",role:"viewer"},
  subscriptions:{path:"subscriptions",method:"GET",role:"viewer"},
  balances:{path:"balances",method:"GET",role:"viewer"},
  entitlements:{path:"entitlements",method:"GET",role:"viewer"},
  timeline:{path:"timeline",method:"GET",role:"viewer"},
  backlog:{path:"backlog",method:"GET",role:"viewer"},
  health:{path:"health",method:"GET",role:"viewer"},
  credentials:{path:"credentials",method:"GET",role:"viewer"},
  refund:{path:"refunds",method:"POST",role:"operator",recent:true},
  cancelSubscription:{path:"subscriptions/cancel",method:"POST",role:"operator"},
  extendTrial:{path:"subscriptions/extend-trial",method:"POST",role:"operator"},
  replayHook:{path:"hooks/replay",method:"POST",role:"operator"},
  adjustCredits:{path:"credits/adjust",method:"POST",role:"owner",recent:true},
  exceptionalRefund:{path:"refunds/exceptional",method:"POST",role:"owner",recent:true},
  retryBankDetails:{path:"refunds/retry-bank",method:"POST",role:"owner",recent:true},
  resolveCase:{path:"cases/resolve",method:"POST",role:"owner",recent:true},
  exportData:{path:"exports",method:"POST",role:"owner",recent:true},
  validateCredential:{path:"credentials/validate",method:"POST",role:"owner",recent:true},
  replaceCredential:{path:"credentials/replace",method:"POST",role:"owner",recent:true},
  rotateCredential:{path:"credentials/rotate",method:"POST",role:"owner",recent:true},
  revokeCredential:{path:"credentials/revoke",method:"POST",role:"owner",recent:true},
} as const satisfies Record<AdminAction,{path:string;method:"GET"|"POST";role:AdminRole;recent?:true}>;
export const routeFor=(path:string)=> (Object.keys(actions) as AdminAction[]).find(a=>path==="/api/pay/admin/"+actions[a].path);
export const positiveMinor=z.string().regex(/^[1-9][0-9]{0,18}$/).refine(x=>BigInt(x)<=9223372036854775807n);
const actionNames=Object.keys(actions) as [AdminAction,...AdminAction[]];
const authority=z.strictObject({authorized:z.literal(true),actorId:opaque.optional(),role:z.enum(["viewer","operator","owner"]).optional(),
  permissions:z.array(z.enum(actionNames)).max(actionNames.length).refine(a=>new Set(a).size===a.length).optional(),
  limits:z.strictObject({refundMinor:z.record(currency,positiveMinor).optional(),trialEndBefore:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()}).optional(),
  reauthenticatedAt:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()});
export type Principal={actor:string|null;role:AdminRole;permissions?:readonly AdminAction[];limits?:{refundMinor?:Partial<Record<string,string>>|undefined;trialEndBefore?:number|undefined};recentAt?:number;mode:"embedded"|"standalone"|"local_preview";sessionId?:string};
/** Reject malformed or getter/proxy authority, never coerce roles or fall through. */
export function embeddedPrincipal(raw:unknown):Principal|null {
  if(raw===true)return {actor:null,role:"viewer",mode:"embedded"};
  try{
    const v=parse(authority,raw);
    return {actor:v.actorId??null,role:v.role??"viewer",mode:"embedded",
      ...(v.permissions?{permissions:v.permissions}:{}),...(v.limits?{limits:v.limits}:{}),
      ...(v.reauthenticatedAt===undefined?{}:{recentAt:v.reauthenticatedAt})};
  }catch{return null;}
}
const rank={viewer:0,operator:1,owner:2};
/** Reauthentication is checked against database time, not request timestamps. */
export function permits(p:Principal,action:AdminAction,now:Date){
  const a=actions[action];
  if(rank[p.role]<rank[a.role])return false;
  if(a.method==="POST"&&(!p.actor||p.mode==="local_preview"||(p.mode==="embedded"&&p.role==="viewer")))return false;
  if(a.method==="POST"&&p.role==="operator"&&!p.permissions?.includes(action))return false;
  if("recent" in a&&(p.recentAt===undefined||p.recentAt>now.getTime()||now.getTime()-p.recentAt>=300_000))return false;
  return true;
}
const reason=z.enum(["customer_request","duplicate","correction","operator_review","compromise","rotation","privacy_request"]);
const cmd={commandId:uuid,reason};
const page={cursor:uuid.optional(),limit:z.number().int().min(1).max(100).optional()};
const owner={customerId:uuid};
const payment={...owner,paymentId:uuid};
const sub={...owner,subscriptionId:uuid};
const iso=z.string().max(32).refine(s=>{const d=new Date(s);return Number.isFinite(d.getTime())&&d.toISOString()===s;});
const cred={accountId:uuid,purpose:z.enum(["api","signing"]),version:z.number().int().min(1).max(2147483647)};
export const inputs={
  session:z.strictObject({}),login:z.strictObject({secret:z.string().min(1).max(512)}),
  reauthenticate:z.strictObject({secret:z.string().min(1).max(512)}),logout:z.strictObject({}),revokeSessions:z.strictObject(cmd),
  customers:z.strictObject({...page,id:uuid.optional()}),
  payments:z.strictObject({...page,id:uuid.optional(),customerId:uuid.optional()}),
  subscriptions:z.strictObject({...page,id:uuid.optional(),customerId:uuid.optional()}),
  balances:z.strictObject(owner),entitlements:z.strictObject(owner),
  timeline:z.strictObject({...page,...owner,kind:z.enum(["payment","subscription"]),resourceId:uuid}),
  backlog:z.strictObject({}),health:z.strictObject({}),credentials:z.strictObject({...page,accountId:uuid.optional()}),
  refund:z.strictObject({...cmd,...payment,amountMinor:positiveMinor}),
  exceptionalRefund:z.strictObject({...cmd,...payment,amountMinor:positiveMinor,reverseUnits:z.boolean().optional()}),
  cancelSubscription:z.strictObject({...cmd,...sub}),
  extendTrial:z.strictObject({...cmd,...sub,end:iso}),
  replayHook:z.strictObject({...cmd,deliveryKey:uuid}),
  adjustCredits:z.strictObject({...cmd,...owner,direction:z.enum(["up","down"]),units:positiveMinor,expiresAt:iso.optional()}).refine(x=>x.direction==="up"||x.expiresAt===undefined),
  retryBankDetails:z.strictObject({...cmd,...payment,refundId:uuid}),
  resolveCase:z.strictObject({...cmd,...payment,caseId:uuid,revision:z.string().regex(/^(0|[1-9][0-9]{0,18})$/),disposition:z.enum(["accepted_no_fulfillment","reviewed_no_change"]),evidenceRef:uuid}),
  exportData:z.strictObject({...cmd,...owner,requestId:uuid}),
  validateCredential:z.strictObject({...cmd,...cred,version:cred.version.optional(),customerId:uuid.optional(),paymentId:uuid.optional()})
    .refine(x=>(x.customerId===undefined)===(x.paymentId===undefined)),
  replaceCredential:z.strictObject({...cmd,...cred}),rotateCredential:z.strictObject({...cmd,...cred}),revokeCredential:z.strictObject({...cmd,...cred}),
} satisfies Record<AdminAction,z.ZodType>;
