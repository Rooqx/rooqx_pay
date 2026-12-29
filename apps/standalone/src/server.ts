import {createServer as httpServer} from "node:http";
import type {IncomingMessage,ServerResponse} from "node:http";
import {createServer as httpsServer} from "node:https";
import {readFileSync} from "node:fs";
import {createHmac,randomBytes} from "node:crypto";
import {createPay} from "@rooqx-pay/core";
import type {Settings} from "./config";
const revisionHeader="x-rqxp-session-revision";
const prefix="/api/pay/admin/";
const common={"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY",
  "Referrer-Policy":"strict-origin","Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"};
const html='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Rooqx Pay — Administration</title><link rel="stylesheet" href="/assets/client.css"></head><body><main id="root"></main><script type="module" src="/assets/client.js"></script></body></html>';
function reply(res:ServerResponse,status:number,value:unknown) {
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8"});res.end(JSON.stringify(value));
}

/** Serve only the built SPA and exact shared admin mount. No checkout, cron,
 * provider worker, arbitrary filesystem path, or privileged database query. */
export function createStandaloneServer(config:Settings,assetDir:URL) {
  const assets=new Map([["/assets/client.js",{type:"text/javascript; charset=utf-8",body:readFileSync(new URL("client.js",assetDir))}],
    ["/assets/client.css",{type:"text/css; charset=utf-8",body:readFileSync(new URL("client.css",assetDir))}]]);
  const tls=config.tls?{key:readFileSync(config.tls.keyFile),cert:readFileSync(config.tls.certFile)}:undefined;
  const pay=config.pay?createPay(config.pay):undefined,admin=pay?.nodeHandler();
  // A non-bearer, process-local revision binds the isolated SPA's requests to
  // the exact cookie used for that request. Core still authenticates every call.
  // Restarting or switching instances safely invalidates a mounted SPA.
  const revisionKey=randomBytes(32);
  const cookieName=config.tls?"__Host-rqxp_admin_session":"rqxp_admin_loopback";
  const digest=(cookie:string)=>createHmac("sha256",revisionKey).update(cookie).digest("hex");
  function revision(req:IncomingMessage) {
    if(config.mode==="local_preview")return createHmac("sha256",revisionKey).update("preview").digest("hex");
    const tokens=(req.headers.cookie??"").split(";").map(x=>x.trim()).filter(x=>x.startsWith(cookieName+"="));
    if(tokens.length!==1)return null;
    return digest(tokens[0]!);
  }
  const listener=(req:IncomingMessage,res:ServerResponse)=>{
    for(const [name,value] of Object.entries(common))res.setHeader(name,value);
    if(tls)res.setHeader("Strict-Transport-Security","max-age=31536000");
    const path=req.url??"";
    if(path.startsWith(prefix)){
      if(!admin){reply(res,403,{error:"ADMIN_DENIED"});return;}
      const current=revision(req),expected=req.headers[revisionHeader];
      if(expected!==undefined&&(!current||expected!==current)){reply(res,403,{error:"ADMIN_DENIED"});return;}
      if(current)res.setHeader(revisionHeader,current);
      // The native adapter appends its actual issued cookie. Return only its
      // non-bearer revision so a subsequent verification cannot silently
      // adopt a different login that raced in another browser tab.
      const setHeader=res.setHeader.bind(res);
      res.setHeader=(name,value)=>{
        if(name.toLowerCase()==="set-cookie"){
          const cookies=Array.isArray(value)?value:[String(value)];
          const issued=cookies.find(x=>x.startsWith(cookieName+"="))?.split(";")[0];
          if(issued&&issued!==cookieName+"=")setHeader(revisionHeader,digest(issued));
          else if(issued)res.removeHeader(revisionHeader);
        }
        return setHeader(name,value);
      };
      admin(req,res);return;
    }
    if(req.method!=="GET"&&req.method!=="HEAD"){reply(res,405,{error:"METHOD_NOT_ALLOWED"});return;}
    if(path==="/healthz"){reply(res,200,{status:"ok"});return;}
    if(path==="/config.json"){reply(res,200,{mode:config.mode,environment:config.pay?.environment??null});return;}
    const asset=assets.get(path);
    if(path==="/"||asset){
      res.writeHead(200,{"Content-Type":asset?.type??"text/html; charset=utf-8"});
      res.end(req.method==="HEAD"?undefined:asset?.body??html);return;
    }
    reply(res,404,{error:"NOT_FOUND"});
  };
  const server=tls?httpsServer(tls,listener):httpServer(listener);
  server.requestTimeout=15000;server.headersTimeout=10000;server.keepAliveTimeout=5000;
  let closing:Promise<void>|undefined;
  return {server,close:()=>closing??=(async()=>{
    // Stop admission and allow bounded completions before cancelling the SDK.
    const stopped=new Promise<void>(resolve=>server.close(()=>resolve()));
    server.closeIdleConnections();
    const timeout=setTimeout(()=>server.closeAllConnections(),10000);
    try{await stopped;await pay?.close();}finally{clearTimeout(timeout);}
  })()};
}
