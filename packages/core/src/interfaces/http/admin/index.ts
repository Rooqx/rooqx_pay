import { z } from "zod";
import type { DatabaseClient } from "../../../infra/database/client";
import type { DatabaseSchema } from "../../../infra/database/schema";
import type { AdminAction,AdminAuthorizationContext,AdminCredentialEvidence } from "../../../types";
import { RooqxError } from "../../../foundation/errors";
import { parse,snapshot } from "../../sdk/validation";
import type { InstalledAdmin } from "../../admin/config";
import { actions,routeFor,inputs,embeddedPrincipal,permits,type Principal } from "../../admin/policy";
import { socketFor,normalizedIp,loopback } from "../../admin/network";
import { standaloneSessions,embeddedCsrfKey,csrfProof,validProof,adminAudit,type AdminScope,type AdminTx } from "../../admin/sessions";
import * as reads from "../../admin/reads";
import * as commands from "../../admin/commands";
import { credentialQuery,validateCredential } from "../../admin/credential-read";
import { list as entitlementList } from "../../../domain/entitlements";
import { claimCommand,completeLocalCommand } from "../../../orchestration/idempotency/commands";

const headers={"Cache-Control":"private, no-store","Vary":"Cookie, Authorization","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff",
  "Content-Type":"application/json; charset=utf-8","Content-Security-Policy":"default-src 'none'; frame-ancestors 'none'","X-Frame-Options":"DENY"};
function respond(status:number,body:unknown=null,extra:Record<string,string>={}){
  return new Response(JSON.stringify(body),{status,headers:{...headers,...extra}});
}
const deny=()=>respond(403,{error:"ADMIN_DENIED"});
const bad=()=>respond(400,{error:"INVALID_REQUEST"});
const closed=()=>respond(503,{error:"UNAVAILABLE"});
const tooMany=()=>respond(429,{error:"RATE_LIMITED"},{"Retry-After":"900"});
function safeCode(code:string){
  if(code==="IDEMPOTENCY_CONFLICT")return respond(409,{error:code});
  if(code==="IDEMPOTENCY_IN_PROGRESS"||code==="OUTCOME_UNKNOWN")return respond(409,{error:code});
  if(code==="VALIDATION_ERROR"||code==="IDEMPOTENCY_KEY_REQUIRED")return bad();
  if(code==="SESSION_EXPIRED"||code==="ADMIN_DENIED")return deny();
  return closed();
}
function result(value:unknown){
  if(value&&typeof value==="object"&&"blocked" in value)return safeCode(String(value.blocked));
  return respond(200,value);
}
const bodyLimit=8192;
async function jsonBody(request:Request):Promise<unknown>{
  if(!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get("content-type")??"")||request.headers.has("content-encoding")||!request.body)throw new RooqxError("VALIDATION_ERROR");
  const len=request.headers.get("content-length");
  if(len!==null&&(!/^\d{1,5}$/.test(len)||Number(len)>bodyLimit))throw new RooqxError("VALIDATION_ERROR");
  const reader=request.body.getReader(),signal=AbortSignal.any([request.signal,AbortSignal.timeout(5000)]);
  const cancel=()=>{void reader.cancel().catch(()=>undefined);};
  signal.addEventListener("abort",cancel,{once:true});if(signal.aborted)cancel();
  const bytes:Uint8Array[]=[];let size=0;
  try{
    while(true){
      const next=await reader.read();if(next.done)break;
      size+=next.value.byteLength;
      if(size>bodyLimit){cancel();throw new RooqxError("VALIDATION_ERROR");}
      bytes.push(next.value);
    }
    if(signal.aborted||len!==null&&size!==Number(len))throw new RooqxError("VALIDATION_ERROR");
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(bytes)));
  }catch{throw new RooqxError("VALIDATION_ERROR");}
  finally{signal.removeEventListener("abort",cancel);reader.releaseLock();}
}
function query(url:URL){
  if(url.search.length>2048)throw new RooqxError("VALIDATION_ERROR");
  const data:Record<string,unknown>=Object.create(null);
  for(const [k,v] of url.searchParams){
    if(["__proto__","constructor","prototype"].includes(k)||Object.hasOwn(data,k))throw new RooqxError("VALIDATION_ERROR");
    if(k==="limit"&&!/^[1-9][0-9]{0,2}$/.test(v))throw new RooqxError("VALIDATION_ERROR");
    data[k]=k==="limit"?Number(v):v;
  }
  return {...data};
}
async function bounded<T>(work:()=>Promise<T>|T):Promise<T>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([Promise.resolve().then(work),new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(new commands.AdminDenied()),5000);
  })]);}finally{clearTimeout(timer);}
}
type ReadyTx=<T>(work:(t:AdminTx)=>Promise<T>)=>Promise<T>;
type AInput<A extends AdminAction>=z.infer<(typeof inputs)[A]>;
/** Mount exactly the same administrator service from createPay on Node, Fetch
 * and Hono. No request field chooses installation, actor, permissions or provider proof. */
export function adminHandlers(db:DatabaseClient<DatabaseSchema>,scope:AdminScope,admin:InstalledAdmin,origin:string|undefined,
  installationId:string,nonce:string,tx:ReadyTx,shutdown:AbortSignal){
  const session=admin.mode==="standalone"&&origin?standaloneSessions(scope,installationId,nonce,admin.secret,admin.secretBytes,admin.secretVersion,origin):undefined;
  const embeddedKey=admin.mode==="embedded"&&admin.csrfKey?embeddedCsrfKey(admin.csrfKey,scope,installationId,nonce):undefined;
  const directOrigin=origin?new URL(origin):undefined;
  function trustedNetwork(request:Request,preview=false){
    const socket=socketFor(request);let evidence:unknown=socket;
    if(!socket&&!preview&&admin.mode==="standalone"&&admin.network)evidence=admin.network(request);
    try{
      const n=parse(z.strictObject({clientIp:z.string().max(64),host:z.string().max(256),secure:z.boolean()}),evidence);
      const ip=normalizedIp(n.clientIp);
      if(!ip||!directOrigin||n.host!==directOrigin.host||n.secure!==(directOrigin.protocol==="https:"))return null;
      if((preview||!n.secure)&&(!socket||!loopback(ip)))return null;
      return ip;
    }catch{return null;}
  }
  function baseRequest(r:Request,u:URL){
    return !!origin&&u.origin===origin&&(!r.headers.has("host")||r.headers.get("host")===directOrigin?.host)&&!u.hash&&
      (!r.headers.has("origin")||r.headers.get("origin")===origin)&&
      (!r.headers.has("sec-fetch-site")||["same-origin","none"].includes(r.headers.get("sec-fetch-site")!))&&
      !r.signal.aborted&&!shutdown.aborted;
  }
  function browserWrite(r:Request){
    return r.headers.get("origin")===origin&&r.headers.get("sec-fetch-site")==="same-origin"&&r.headers.get("x-rqxp-admin")==="1";
  }
  async function embedded(request:Request,action:AdminAction,input:Record<string,unknown>){
    if(admin.mode!=="embedded")return null;
    const ctx:AdminAuthorizationContext={action,...scope,input:structuredClone(input)};
    try{return embeddedPrincipal(await bounded(()=>admin.authorize(new Request(request.url,{method:request.method,headers:new Headers(request.headers)}),ctx)));}catch{return null;}
  }
  // The callback has already returned a detached snapshot. Standalone session
  // and recent proof are rechecked under the DB scope/session lock on every
  // admitted transaction, including replay and after an external read.
  async function access<A extends AdminAction,T>(r:Request,a:A,v:AInput<A>,work:(t:AdminTx,p:Principal,now:Date,token?:string,expires?:Date)=>Promise<T>):Promise<T>{
    const p=await embedded(r,a,v as Record<string,unknown>);
    if(admin.mode==="embedded"&&!p)throw new commands.AdminDenied();
    if(admin.mode==="local_preview"&&(!trustedNetwork(r,true)||actions[a].method!=="GET"))throw new commands.AdminDenied();
    if(session&&!trustedNetwork(r))throw new commands.AdminDenied();
    // A trusted new configured version may revoke old sessions even when the
    // incoming old cookie cannot authenticate. Commit that fence independently.
    if(session&&!await tx(t=>session.current(t)))throw new commands.AdminDenied();
    return tx(async t=>{
      if(r.signal.aborted||shutdown.aborted)throw new commands.AdminDenied();
      const now=await t.readClockTimestamp();
      let principal=p;
      let token:string|undefined,expires:Date|undefined;
      if(session){
        if(!await session.current(t))throw new commands.AdminDenied();
        const auth=await session.authenticate(t,r,await t.readClockTimestamp());
        if(!auth)throw new commands.AdminDenied();
        principal=auth.principal;token=auth.token;expires=auth.expires;
      }else if(admin.mode==="local_preview")principal={role:"viewer",actor:null,mode:"local_preview"};
      if(!principal||!permits(principal,a,await t.readClockTimestamp()))throw new commands.AdminDenied();
      if(actions[a].method==="POST"){
        const key=session?.csrf??embeddedKey,subject=session&&token?session.subject(token):"actor:"+principal.actor;
        if(!key||!browserWrite(r)||!validProof(key,subject,origin!,r.headers.get("x-rqxp-csrf"),await t.readClockTimestamp()))throw new commands.AdminDenied();
      }
      const value=await work(t,principal,now,token,expires);
      // A database lock may outlast the proof or the session. Roll back an
      // atomic command if its authority expired before the commit decision.
      if(!["reauthenticate","logout","revokeSessions"].includes(a)){
        const decision=await t.readClockTimestamp();
        if(r.signal.aborted||shutdown.aborted||expires&&expires<=decision||!permits(principal,a,decision))throw new commands.AdminDenied();
        if(actions[a].method==="POST"){
          const key=session?.csrf??embeddedKey,subject=session&&token?session.subject(token):"actor:"+principal.actor;
          if(!key||!validProof(key,subject,origin!,r.headers.get("x-rqxp-csrf"),decision))throw new commands.AdminDenied();
        }
      }
      return value;
    });
  }
  async function login(r:Request,u:URL){
    if(!session||u.search)return deny();
    const ip=trustedNetwork(r);if(!ip)return deny();
    if(!await tx(t=>session.current(t)))return deny();
    if(r.method==="GET"){
      return tx(async t=>await session.current(t)?respond(200,{csrf:csrfProof(session.csrf,session.loginSubject(ip),origin!,await t.readClockTimestamp())}):deny());
    }
    if(r.method!=="POST")return respond(405,{error:"METHOD_NOT_ALLOWED"},{Allow:"GET, POST"});
    if(!browserWrite(r))return deny();
    const value=parse(inputs.login,await jsonBody(r));
    return tx(async t=>{
      if(!await session.current(t)||!validProof(session.csrf,session.loginSubject(ip),origin!,r.headers.get("x-rqxp-csrf"),await t.readClockTimestamp()))return deny();
      const checked=await session.checkSecret(t,ip,value.secret);
      if(checked.status!=="valid")return checked.status==="limited"?tooMany():deny();
      if(r.signal.aborted||shutdown.aborted||!validProof(session.csrf,session.loginSubject(ip),origin!,r.headers.get("x-rqxp-csrf"),checked.now))return deny();
      const issued=await session.issue(t,checked.now,new Date(checked.now.getTime()+session.sessionMs));
      return respond(200,{role:"owner",environment:scope.environment,expiresAt:issued.expires,
        csrf:csrfProof(session.csrf,session.subject(issued.token),origin!,checked.now)},{"Set-Cookie":issued.header});
    });
  }
  const bridgeActions=new Set<AdminAction>(["cancelSubscription","extendTrial","replayHook","resolveCase"]);
  return async(request:Request):Promise<Response>=>{
    try{
      const u=new URL(request.url),action=routeFor(u.pathname);
      if(!action)return respond(404,{error:"NOT_FOUND"});
      if(admin.mode==="disabled"||!baseRequest(request,u))return deny();
      if(action==="login")return await login(request,u);
      if(action==="reauthenticate"||action==="logout"||action==="revokeSessions"){
        if(!session)return deny();
      }
      if(request.method!==actions[action].method)return respond(405,{error:"METHOD_NOT_ALLOWED"},{Allow:actions[action].method});
      if(request.method==="POST"&&(!browserWrite(request)||u.search||admin.mode==="local_preview"))return deny();
      const v=parse(inputs[action] as z.ZodType<Record<string,unknown>>,request.method==="GET"?query(u):await jsonBody(request));
      // Embedded authorization never receives standalone secrets, and no
      // mutation is run from a browser-selected mode.
      if(action==="session")return await access(request,action,v as AInput<"session">,async(_t,p,now,token,expires)=>{
        const key=session?.csrf??embeddedKey;
        const csrf=key&&p.actor?csrfProof(key,session&&token?session.subject(token):"actor:"+p.actor,origin!,now):null;
        return respond(200,{role:p.role,environment:scope.environment,csrf,expiresAt:expires??null});
      });
      if(action==="reauthenticate")return await access(request,action,v as AInput<"reauthenticate">,async(t,p,_now,token,expires)=>{
        const ip=trustedNetwork(request);if(!ip||!session||!expires)return deny();
        const c=await session.checkSecret(t,ip,(v as AInput<"reauthenticate">).secret);
        if(c.status!=="valid")return c.status==="limited"?tooMany():deny();
        if(expires<=c.now||!token||request.signal.aborted||shutdown.aborted||!validProof(session.csrf,session.subject(token),origin!,request.headers.get("x-rqxp-csrf"),c.now))return deny();
        await session.revoke(t,p.sessionId!,c.now);
        const issued=await session.issue(t,c.now,expires);
        await adminAudit(t,scope,"admin.reauthenticate",p.actor!,p.sessionId!,null,null,"recorded");
        return respond(200,{role:"owner",environment:scope.environment,expiresAt:issued.expires,csrf:csrfProof(session.csrf,session.subject(issued.token),origin!,c.now)},{"Set-Cookie":issued.header});
      });
      if(action==="logout")return await access(request,action,v as AInput<"logout">,async(t,p,now)=>{
        await session!.revoke(t,p.sessionId!,now);await adminAudit(t,scope,"admin.logout",p.actor!,p.sessionId!,null,null,"recorded");
        return respond(200,{status:"revoked"},{"Set-Cookie":session!.clearCookie});
      });
      if(action==="revokeSessions")return await access(request,action,v as AInput<"revokeSessions">,async(t,p,now,_token,expires)=>{
        const x=v as AInput<"revokeSessions">,s={...scope,ownerScope:"administration",operationKind:"admin.revokeSessions"};
        const c=await claimCommand(t,{...s,keys:{explicit:x.commandId},intent:{terms:x}},{authorize:async()=>({scope:s,actorRef:p.actor!}),validateReplay:async()=> "available"});
        if(c.kind==="blocked")return safeCode(c.error.code);
        if(c.kind==="recover")return safeCode("OUTCOME_UNKNOWN");
        if(c.kind==="replay"){await adminAudit(t,scope,"admin.revokeSessions",p.actor!,null,x.commandId,x.reason,"replayed",c.commandId);return respond(200,{status:"replayed"});}
        if(c.kind==="execute")await completeLocalCommand(t,c.lease,async(_t,id)=>{
          const decision=await t.readClockTimestamp();
          if(!expires||expires<=decision||!permits(p,"revokeSessions",decision)||now.getTime()+300000<=decision.getTime())throw new commands.AdminDenied();
          await session!.revokeAll(t,decision);await adminAudit(t,scope,"admin.revokeSessions",p.actor!,null,x.commandId,x.reason,"recorded",id);return id;
        });
        return respond(200,{status:"revoked"},{"Set-Cookie":session!.clearCookie});
      });
      if(action==="entitlements"){
        if(admin.mode==="local_preview")return closed(); // shared resolver may schedule missing-date recovery
        const x=v as AInput<"entitlements">;
        const owner=await access(request,action,x,t=>reads.customer(t,scope,x.customerId));
        const list=await entitlementList(db,owner);
        return await access(request,action,x,async()=>respond(200,{features:list.features.slice(0,100),capped:list.features.length>100,spendableCredits:list.spendableCredits.toString()}));
      }
      if(action==="validateCredential"){
        const x=v as AInput<"validateCredential">;
        if(admin.mode!=="embedded"&&admin.mode!=="standalone")return deny();
        const reader=admin.credentialEvidence;
        const q=await access(request,action,x,async(t,p)=>{
          if(!reader)return commands.unavailable(t,scope,p,action,x);
          return credentialQuery(t,scope,x);
        });
        if("blocked" in q)return result(q);
        if(!reader)return closed();
        let evidence;
        try{evidence=snapshot(await bounded(()=>reader(structuredClone(q)))) as readonly AdminCredentialEvidence[];}
        catch{return await access(request,action,x,async(t,p)=>result(await commands.unavailable(t,scope,p,action,x)));}
        return await access(request,action,x,async(t,p)=>result(await validateCredential(t,scope,p,x,q,evidence)));
      }
      if(bridgeActions.has(action)){
        const a=action as commands.BridgeAction,x=v as commands.BridgeInput;
        const admitted=await access(request,a,x,async(t,p)=>({decision:await commands.admitBridge(t,scope,p,a,x),actor:p.actor!}));
        const d=admitted.decision;
        if("blocked" in d)return result(d);
        if(d.kind==="result")return result(d.value);
        let outcome:string|undefined;
        if(d.kind==="execute"&&!request.signal.aborted&&!shutdown.aborted){
          // No provider service is supplied. If the protected domain disagrees
          // or the outcome is ambiguous, observation-only recovery owns it.
          try{outcome=await commands.performBridge(db,scope,admitted.actor,a,x,d.lease,d.destination);}catch(e){
            if(e instanceof RooqxError&&e.code==="VALIDATION_ERROR")outcome="not_applied";
          }
        }
        return await access(request,a,x,async(t,p)=>result(await commands.finishBridge(t,scope,p,a,x,d.lease,d.id,outcome)));
      }
      if(action==="refund"||action==="exceptionalRefund"||action==="adjustCredits"){
        try{
          return await access(request,action,v as AInput<"refund"|"exceptionalRefund"|"adjustCredits">,async(t,p)=>result(action==="adjustCredits"?
            await commands.adjust(t,scope,p,v as AInput<"adjustCredits">):
            await commands.refund(t,scope,p,action,v as AInput<"exceptionalRefund">)));
        }catch(e){
          // A definite domain validation rejection has rolled back. Record
          // only that known outcome in a fresh authorized transaction;
          // never commit a partial financial transaction for audit.
          if(e instanceof RooqxError&&e.code==="VALIDATION_ERROR"&&!(e instanceof commands.AdminDenied)){
            const cmd=v as AInput<"adjustCredits">;
            return await access(request,action,v as AInput<"refund"|"exceptionalRefund"|"adjustCredits">,async(t,p)=>{
              await adminAudit(t,scope,"admin."+action,p.actor!,null,cmd.commandId,cmd.reason,"not_applied");
              return bad();
            });
          }
          throw e;
        }
      }
      return await access(request,action,v,async(t,p)=>{
        switch(action){
          case "customers":return result(await reads.customers(t,scope,v as AInput<"customers">));
          case "payments":return result(await reads.payments(t,scope,v as AInput<"payments">));
          case "subscriptions":return result(await reads.subscriptions(t,scope,v as AInput<"subscriptions">));
          case "balances":return result(await reads.balances(t,scope,(v as AInput<"balances">).customerId));
          case "timeline":return result(await reads.timeline(t,scope,v as AInput<"timeline">));
          case "backlog":return result(await reads.backlog(t,scope));
          case "health":return result(await reads.health(t,scope));
          case "credentials":return result(await reads.credentials(t,scope,v as AInput<"credentials">));
          case "retryBankDetails":case "exportData":case "replaceCredential":case "rotateCredential":case "revokeCredential":
            return result(await commands.unavailable(t,scope,p,action,v as AInput<"replaceCredential">));
          default:return deny();
        }
      });
    }catch(e){
      if(e instanceof commands.AdminDenied)return deny();
      if(e instanceof RooqxError)return safeCode(e.code);
      return closed();
    }
  };
}
