const prefix="/api/pay/admin/";
export const revisionHeader="X-RQXP-Session-Revision";
export const validRevision=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
export const validProof=(v:unknown):v is string=>typeof v==="string"&&/^\d{1,16}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(v);

interface Binding {revision:string;controller:AbortController;invalidate:()=>void}
let active:Binding|undefined;

/** The dedicated standalone bundle has a single active session boundary.
 * Never attach it to the embedded package or use this header as authority. */
export function bindDashboard(revision:string,invalidate:()=>void){
  if(!validRevision(revision))throw new Error("Invalid session revision");
  active?.controller.abort();
  const binding:Binding={revision,controller:new AbortController(),invalidate};
  active=binding;
  return ()=>{binding.controller.abort();if(active===binding)active=undefined;};
}

/** Scoped transport for the reused dashboard component, injected only into
 * the standalone bundle. The server compares the revision to the actual
 * cookie before dispatch; a replaced cookie can never service an old view. */
export async function fetch(input:RequestInfo|URL,init?:RequestInit):Promise<Response>{
  const binding=active;
  const url=new URL(input instanceof Request?input.url:String(input),globalThis.location.origin);
  if(!binding||binding.controller.signal.aborted||url.origin!==globalThis.location.origin||!url.pathname.startsWith(prefix))
    throw new Error("Inactive session");
  const headers=new Headers(init?.headers);headers.set(revisionHeader,binding.revision);
  const signal=AbortSignal.any([binding.controller.signal,...(init?.signal?[init.signal]:[])]);
  const response=await globalThis.fetch(input,{...init,headers,signal});
  if(signal.aborted||active!==binding)throw new Error("Inactive session");
  if(response.status===403||response.headers.get(revisionHeader)!==binding.revision){
    binding.invalidate();throw new Error("Session changed");
  }
  return response;
}

/** Same-origin standalone session protocol. Only the actual login and
 * reauth POST contain the transient secret; no browser storage or logging. */
export async function sessionRequest(action:"session"|"login"|"reauthenticate"|"logout"|"sessions/revoke",signal:AbortSignal,options?:{
  body?:Record<string,unknown>;proof?:string;revision?:string;
}){
  const headers=new Headers({"Accept":"application/json","X-RQXP-Admin":"1"});
  if(options?.revision)headers.set(revisionHeader,options.revision);
  if(options?.body){headers.set("Content-Type","application/json");headers.set("X-RQXP-CSRF",options.proof??"");}
  const url=globalThis.location.origin+prefix+action;
  const response=await globalThis.fetch(url,{method:options?.body?"POST":"GET",headers,signal,credentials:"same-origin",mode:"same-origin",
    redirect:"error",cache:"no-store",referrerPolicy:options?.body?"strict-origin":"no-referrer",
    ...(options?.body?{body:JSON.stringify(options.body)}:{})});
  if(signal.aborted||response.redirected||response.url!==url)throw new Error("Unavailable");
  if(response.status!==200)return {status:response.status,value:null,revision:null};
  if(!/^application\/json(?:;|$)/i.test(response.headers.get("content-type")??""))throw new Error("Unavailable");
  const text=await response.text();if(text.length>8192)throw new Error("Unavailable");
  const value:unknown=JSON.parse(text);
  return {status:200,value,revision:response.headers.get(revisionHeader)};
}
