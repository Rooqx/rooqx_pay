import { createHash, timingSafeEqual } from "node:crypto";
import type { StatusResult } from "../../orchestration/reconciliation/status";
import type { RecoveryCounts } from "../../orchestration/reconciliation/service";

function response(status:number,body?:unknown,headers:Record<string,string>={}) {
  return new Response(body===undefined?null:JSON.stringify(body),{status,headers:{
    "Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff",
    "Content-Type":"application/json",...headers}});
}
function digest(value:string) {return createHash("sha256").update(value).digest();}
function authorized(header:string|null,secret:string|undefined) {
  // Hash both complete values before comparison, including the case-sensitive scheme.
  return !!secret && /^[\x21-\x7e]+$/.test(secret) && !!header &&
    timingSafeEqual(digest(header),digest("Bearer "+secret));
}

/** Private server wiring. The host supplies the trusted socket/proxy IP, never a raw forwarded header. */
export interface RecoveryEndpoints {
  cronSecret?:string;
  vercelSecret?:string;
  reconcile(signal:AbortSignal):Promise<RecoveryCounts>;
  status(token:string,ip:string,signal:AbortSignal):Promise<StatusResult|{state:"denied"|"limited"}>;
  clientIp(request:Request):string;
}

/** Separate exact-method routes; neither endpoint redirects or forwards credentials. */
export function createRecoveryHandlers(options:RecoveryEndpoints) {
  const {cronSecret,vercelSecret}=options;
  const sweep=(method:"GET"|"POST",secret:string|undefined)=>async(request:Request)=>{
    if(request.method!==method) return response(405,undefined,{Allow:method});
    if((cronSecret && cronSecret===vercelSecret) || !authorized(request.headers.get("authorization"),secret)) return response(401);
    try {
      const {processed,healed,skipped,remaining,durationMs,partialFailures}=await options.reconcile(request.signal);
      return response(200,{processed,healed,skipped,remaining,durationMs,partialFailures});
    } catch {return response(503);}
  };
  const handlers={
    cron:sweep("POST",cronSecret),scheduled:sweep("GET",vercelSecret),
    /** Mount at /api/pay/sessions/:token/status; do not record the raw route in access logs. */
    async status(request:Request,token:string) {
      if(request.method!=="GET") return response(405,undefined,{Allow:"GET"});
      try {
        const result=await options.status(token,options.clientIp(request),request.signal);
        if(result.state==="denied") return response(404);
        if(result.state==="limited") return response(429,undefined,{"Retry-After":"60"});
        if(!("pollAfterMs" in result)) return response(503);
        return response(200,{state:result.state,pollAfterMs:result.pollAfterMs});
      } catch {return response(503);}
    }
  };
  return {...handlers,
    /** Exact paths for a host catch-all router. Unmatched paths return 404, never a redirect. */
    handle(request:Request) {
      const path=new URL(request.url).pathname;
      if(path==="/api/pay/cron/reconcile") return handlers.cron(request);
      if(path==="/api/pay/scheduled/reconcile") return handlers.scheduled(request);
      const match=/^\/api\/pay\/sessions\/([^/]+)\/status$/.exec(path);
      return match ? handlers.status(request,match[1]!) : Promise.resolve(response(404));
    }
  };
}
