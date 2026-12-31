import assert from "node:assert/strict";
import { readFileSync,writeFileSync,appendFileSync,existsSync,mkdirSync,chmodSync,chownSync,readdirSync,lstatSync,rmSync } from "node:fs";
import { join } from "node:path";
import { createServer,request as httpRequest } from "node:http";
import { spawn,spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash,createHmac,randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";
import { provision,id,capacity,installedCapacityBudget } from "./database.mjs";
import { certificates,fixtureStore } from "./operations-support-fixture.mjs";
import { requireIsolation } from "./stripe-offline-authority.mjs";
import { deployedRemote } from "./stripe-deployed-remote.mjs";
import { checkoutEvidence } from "./payment-evidence.mjs";
import { assertDeployedFinancialEvidence } from "./deployed-financial-oracle.mjs";

const [kind,runtime,scenario,parentNamespace]=process.argv.slice(2);
assert(["node","hono","next"].includes(kind));assert(["hosted_page","custom","redirect","lost","cancelled","mixed-ownership","known-only","response-loss","missing-expiry","expired-expiry","witness-after-response","historical-volume","rate-limit","browser-ack-loss","before-claim-crash","journal-partial-crash","before-send-crash","cancel-after-dispatch","identity-conflict","stale-lease"].includes(scenario));
assert.equal(process.getuid(),0,"root fixture provisioner required");
const isolated=requireIsolation(parentNamespace),ownerUid=21001,runtimeUid=21002,groupId=21002;
const ownerDir="/tmp/rqxp043-owner",runtimeDir="/tmp/rqxp043-runtime",providerDir="/tmp/rqxp043-provider",controlDir=join(ownerDir,"authority");
const install="fixture",origin="https://compatibility.example.invalid";
const logicalHost=new URL(origin).hostname,port=kind==="next"?443:39001;
if(kind==="next"){
  // In a network-none disposable container, root maps one fixed approved
  // merchant DNS name to loopback. Next's own server URL is built from its
  // configured external host and default HTTPS port, never a caller-selected
  // Host header or rewritten product Request. Nonroot process still required.
  appendFileSync("/etc/hosts","\n127.0.0.1 "+logicalHost+"\n");
  assert(Number(readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start","utf8"))<=port,"isolated Next default TLS port not available to unprivileged runtime");
}
const access={ownerUid,runtimeUid,groupId};
const secret=()=>randomBytes(32).toString("hex"),digest=s=>createHash("sha256").update(s).digest("hex");
const privateValues=[process.env.POSTGRES_PASSWORD].filter(Boolean);
const diagnostic=(label,text)=>{
  let safe=String(text??"");
  for(const value of privateValues.filter(v=>typeof v==="string"&&v.length>5))safe=safe.split(value).join("[redacted]");
  safe=safe.replace(/postgres(?:ql)?:\/\/[^\s"']+/g,"postgresql://[redacted]").replace(/(?:sk_test_|whsec_)[A-Za-z0-9_]+/g,"[redacted]")
    .replace(/\/api\/pay\/checkout\/[A-Za-z0-9_-]{43}/g,"/api/pay/checkout/[redacted]");
  for(const line of safe.split("\n").filter(l=>/Error|failed|denied|invalid|TS[0-9]|installed checkout (?:client|transport|owner|unavailable)/i.test(l)).slice(0,8))console.error(label+": "+line.slice(0,1000));
};
const privateFile=(path,data,uid=0,gid=0)=>{writeFileSync(path,data,{mode:0o600});chownSync(path,uid,gid);};
function ownTree(path,uid,gid){const s=lstatSync(path);if(s.isSymbolicLink())return;chownSync(path,uid,gid);if(s.isDirectory())for(const name of readdirSync(path))ownTree(join(path,name),uid,gid);}
function run(exe,args,env,uid){
  const r=spawnSync(exe,args,{env,uid,gid:groupId,encoding:"utf8",timeout:240000,maxBuffer:8*1024*1024});
  if(r.error||r.status!==0)diagnostic("fixture child",r.stderr);
  assert(!r.error&&r.status===0,"fixture process failed: "+args[0]+" exit "+r.status);
  return r.stdout;
}
function child(exe,args,env,uid,cwd=process.cwd()){
  const p=spawn(exe,args,{env,uid,gid:groupId,cwd,stdio:["ignore","pipe","pipe"]});let out="",err="";
  p.stdout.on("data",d=>{out=(out+d).slice(-200000);});p.stderr.on("data",d=>{err=(err+d).slice(-200000);});
  return {p,out:()=>out,err:()=>err,async close(){
    if(p.exitCode!==null||p.signalCode!==null)return;const exited=once(p,"exit");p.kill("SIGTERM");
    const timer=setTimeout(()=>p.kill("SIGKILL"),35000);try{const [status,signal]=await exited;assert(status===0||signal==="SIGTERM","child closure failed");}finally{clearTimeout(timer);}
  }};
}
const deadline=async(fn,label,ms=45000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await wait(250);}throw Error(label+" deadline");};
let httpSequence=0;
const response=async(path,opts={})=>{
  // A restart intentionally destroys the old server's sockets. Do not reuse
  // those undici pool connections or retry a potentially applied POST. Each
  // explicit observation has one fresh HTTP exchange and consumes its body.
  const {phase, ...request}=opts;
  const route=path==="/api/pay/cron/reconcile"?"cron":path==="/api/pay/webhooks/stripe"?"webhook":path.endsWith("/start")?"checkout-post":"checkout-get";
  const seq=++httpSequence,step=phase??route;
  console.log(JSON.stringify({fixture:"http-phase",seq,step,method:request.method??"GET",state:"request"}));
  try{
    const observed=await fetch("http://127.0.0.1:"+port+path,{...request,redirect:"manual",headers:{host:new URL(origin).host,"x-forwarded-proto":"https",...request.headers,Connection:"close"},signal:AbortSignal.timeout(35000)});
    const body=Buffer.from(await observed.arrayBuffer());assert(body.length<=65536,"unexpected fixture response size");
    console.log(JSON.stringify({fixture:"http-phase",seq,step,method:request.method??"GET",state:"response",status:observed.status}));
    return new Response(body.length?body:null,{status:observed.status,headers:observed.headers});
  }catch(error){
    const code=error?.cause?.code??error?.code??error?.name??"unknown";
    console.log(JSON.stringify({fixture:"http-phase",seq,step,method:request.method??"GET",state:"error",code:/^[A-Z_a-z0-9-]{1,64}$/.test(code)?code:"unknown"}));
    throw error;
  }
};
// Read the actual HTTP response concurrently with a bounded request body.
// A declared over-limit request may be rejected before body admission: never
// keep writing after a real response or retry a POST. Chunked control separately
// sends the entire oversize body without a Content-Length shortcut.
const oversizedWebhook=(signature,declared)=>new Promise((resolve,reject)=>{
  const step=declared?"oversize-declared":"oversize-streamed",seq=++httpSequence;
  const headers={Host:logicalHost,"X-Forwarded-Proto":"https","Connection":"close",
    "Stripe-Signature":signature,"Content-Type":"application/json",
    ...(declared?{"Content-Length":"1048577","Expect":"100-continue"}:{"Transfer-Encoding":"chunked"})};
  console.log(JSON.stringify({fixture:"http-phase",seq,step,method:"POST",state:"request"}));
  let observed=false,done=false,sent=0;const total=1048577;
  const req=httpRequest({hostname:"127.0.0.1",port,path:"/api/pay/webhooks/stripe",method:"POST",headers,agent:false},res=>{
    observed=true;let size=0;
    res.on("data",chunk=>{size+=chunk.length;if(size>65536)fail(Error("oversize response too large"));});
    res.once("error",fail);res.once("end",()=>{
      if(done)return;done=true;clearTimeout(timer);
      const status=res.statusCode;
      console.log(JSON.stringify({fixture:"http-phase",seq,step,method:"POST",state:"response",status,sent}));
      req.destroy();resolve({status,sent});
    });
  });
  const fail=error=>{if(done)return;done=true;clearTimeout(timer);req.destroy();reject(error);};
  const timer=setTimeout(()=>fail(Error("bounded oversize response deadline")),35000);
  req.once("error",error=>{if(!observed)fail(error);});
  if(declared){req.flushHeaders();return;}
  const pump=()=>{
    if(done||observed)return;
    while(sent<total){const size=Math.min(16384,total-sent);sent+=size;
      if(!req.write(Buffer.alloc(size,120))){req.once("drain",pump);return;}}
    req.end();
  };
  pump();
});
const admin=new Client({connectionString:"postgresql://postgres:"+encodeURIComponent(process.env.POSTGRES_PASSWORD)+"@127.0.0.1:5432/rqxp043"});
let remote,owner,web,connected=false,sampler,peak=0,samplerError,activeSample,budget;
try{
  for(const dir of [ownerDir,runtimeDir,providerDir])mkdirSync(dir,{mode:0o700});
  chownSync(ownerDir,ownerUid,groupId);chownSync(runtimeDir,runtimeUid,groupId);
  mkdirSync(controlDir,{mode:0o700});chownSync(controlDir,ownerUid,groupId);
  await admin.connect();connected=true;const postgresVersion=(await admin.query("SHOW server_version_num")).rows[0].server_version_num;assert.match(postgresVersion,/^16\d{4}$/);
  const base=new URL("postgresql://postgres@127.0.0.1:5432/rqxp043");base.password=process.env.POSTGRES_PASSWORD;
  const cfg=await provision(admin,base,"rqxp043",{deployedOwner:true});
  assert.equal(cfg.installationId,install);await capacity(admin,cfg);
  budget=installedCapacityBudget(Number((await admin.query("SHOW max_connections")).rows[0].max_connections),Number((await admin.query("SHOW superuser_reserved_connections")).rows[0].superuser_reserved_connections));
  assert.throws(()=>installedCapacityBudget(32,3),"deliberately over-budget topology must deny");
  const sample=async()=>{
    if(activeSample)return;
    activeSample=(async()=>{try{const row=(await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename LIKE 'compat_%'")).rows[0];peak=Math.max(peak,row.n);}catch(e){samplerError=e;}})();
    try{await activeSample;}finally{activeSample=undefined;}
  };
  sampler=setInterval(()=>void sample(),100);

  const account={provider:"stripe",accountId:cfg.accountId,merchantRef:cfg.merchantRef},key="sk_test_"+secret(),signing=secret(),cron=secret()+secret();
  privateValues.push(key,signing,cron,cfg.runtimeUrl,cfg.merchantUrl,cfg.checkoutKey,cfg.tempKey,cfg.statusKey,
    cfg.owner.privacy.workerConnectionUrl,cfg.owner.privacy.operatorConnectionUrl,cfg.owner.privacy.journalConnectionUrl);
  for(const u of privateValues.filter(x=>typeof x==="string"&&x.startsWith("postgres")))privateValues.push(new URL(u).password);
  remote=await deployedRemote(join(providerDir,"remote.sqlite"),key,cfg.remoteCustomer,origin,cfg.merchantRef);
  const input={customerId:cfg.customerId,order:{reference:id(),revision:1},mode:"payment",amountMinor:100,currency:"USD",
    successUrl:origin+"/ok",cancelUrl:origin+"/cancel",idempotencyKey:id(),presentation:["lost","cancelled","mixed-ownership","known-only","response-loss","missing-expiry","expired-expiry","witness-after-response","historical-volume","rate-limit","browser-ack-loss","before-claim-crash","journal-partial-crash","before-send-crash","cancel-after-dispatch","identity-conflict","stale-lease"].includes(scenario)?"hosted_page":scenario,features:["download"]};
  const terms={quoteVersion:1,features:["download"]};
  const approved={...input,approvedAmountMinor:"100",approvedCurrency:"USD",terms,approvedProvider:account,commandKey:input.idempotencyKey};
  await admin.query("INSERT INTO compat_merchant.approvals VALUES($1,$2)",[input.order.reference,JSON.stringify(approved)]);
  const qual={projectId:cfg.projectId,installationId:install,readinessNonce:cfg.readinessNonce,accountId:cfg.accountId,merchantRef:cfg.merchantRef,
    environment:"test",provider:"stripe",apiVersion:"2025-03-31.basil",method:"card",region:"US",currency:"USD",credentialVersion:1,signingVersion:1,
    credentialSource:"environment",apiDigest:digest(key),signingDigest:digest(signing),checkoutKeyDigest:digest(Buffer.from(cfg.checkoutKey,"hex").toString("base64")),
    tempKeyDigest:digest(Buffer.from(cfg.tempKey,"hex").toString("base64")),binding:"fixture-binding",restoreEpoch:1,validUntil:new Date(Date.now()+3600000).toISOString(),
    minMinor:"1",maxMinor:"10000",appOrigin:origin,qualificationRef:"offline-fixture",offlineOnly:true};
  const approval={projectId:cfg.projectId,environment:"test",customerId:cfg.customerId,orderReference:input.order.reference,orderRevision:1,
    actorId:"compat-merchant",commandKey:input.idempotencyKey,mode:"payment",amountMinor:"100",currency:"USD",terms,reservationExpiresAt:null,account,
    successUrl:input.successUrl,cancelUrl:input.cancelUrl,presentation:input.presentation,remoteCustomerId:cfg.remoteCustomer,productName:"Synthetic order",
    validUntil:qual.validUntil,qualificationRef:qual.qualificationRef};
  const tls=certificates(providerDir);
  const paths=fixtureStore(controlDir,tls.peer,["checkout:ready","checkout:present","checkout:start","checkout:reconcile","checkout:webhook"],{projectId:cfg.projectId,accountId:cfg.accountId,merchantRef:cfg.merchantRef,
    approvals:[{kind:"checkout.installation",ref:install,payload:qual},{kind:"checkout.order",ref:input.order.reference,payload:approval}]});
  ownTree(controlDir,ownerUid,groupId);
  const certDir=join(ownerDir,"tls");mkdirSync(certDir,{mode:0o700});chownSync(certDir,ownerUid,groupId);
  for(const name of ["ca.pem","server.pem","server.key"])privateFile(join(certDir,name),readFileSync(join(tls.dir,name)),ownerUid,groupId);
  mkdirSync("/etc/rooqx-pay/checkout",{recursive:true,mode:0o755});mkdirSync("/run/rooqx-pay/"+install,{recursive:true,mode:0o750});
  chmodSync("/run/rooqx-pay",0o755);chownSync("/run/rooqx-pay/"+install,ownerUid,groupId);chmodSync("/run/rooqx-pay/"+install,0o750);
  const socket="/run/rooqx-pay/"+install+"/checkout.sock",ca="/etc/rooqx-pay/checkout/ca.pem",cert="/etc/rooqx-pay/checkout/client.pem",clientKey=join(runtimeDir,"client.key");
  privateFile(ca,readFileSync(join(tls.dir,"ca.pem")));chmodSync(ca,0o644);
  privateFile(cert,readFileSync(join(tls.dir,"client.pem")));chmodSync(cert,0o644);
  privateFile(clientKey,readFileSync(join(tls.dir,"client.key")),runtimeUid,groupId);
  const manifest="/etc/rooqx-pay/checkout/"+install+".json";
  privateFile(manifest,JSON.stringify({ca,cert,key:clientKey,ownerUid,runtimeUid,groupId,projectId:cfg.projectId,readinessNonce:cfg.readinessNonce,serverPin:tls.serverPin,socket}));chmodSync(manifest,0o644);
  const apiFile=join(ownerDir,"api"),signFile=join(ownerDir,"sign"),restoreWitness=join(ownerDir,"restore.json"),recipient=join(ownerDir,"recipient.sqlite");
  privateFile(apiFile,key,ownerUid,groupId);privateFile(signFile,signing,ownerUid,groupId);
  privateFile(restoreWitness,JSON.stringify({binding:"fixture-binding",restoreEpoch:1,databaseName:"rqxp043",schema:cfg.schema,runtimeRole:cfg.owner.catalog.target.roles.runtime}),ownerUid,groupId);
  const staleReadMarker=join(ownerDir,"stale-read");
  const journalCrashMarker=join(ownerDir,"journal-crash"),preSendCrashMarker=join(ownerDir,"send-crash"),cancelAfterDispatchMarker=join(ownerDir,"cancel-after-dispatch");
  const responseLossMarker=join(ownerDir,"received-response"),witnessResponseMarker=join(ownerDir,"advanced-witness"),ownerFile=join(ownerDir,"owner.json"),runtimeFile=join(runtimeDir,"runtime.json"),orderFile=join(runtimeDir,"order.json");
  const version=JSON.parse(readFileSync("node_modules/@rooqx-pay/core/package.json","utf8")).version;
  privateFile(ownerFile,JSON.stringify({...cfg,origin,version,access,paths,socket,certDir,apiFile,signFile,restoreWitness,recipient,parentNamespace,
    catalog:cfg.owner.catalog,privacy:cfg.owner.privacy,remoteOrigin:remote.origin,...(scenario==="stale-lease"?{staleReadMarker}:{}),...(scenario==="journal-partial-crash"?{journalCrashMarker}:{}),...(scenario==="before-send-crash"?{preSendCrashMarker}:{}),...(scenario==="cancel-after-dispatch"?{cancelAfterDispatchMarker}:{}),...(scenario==="response-loss"?{responseLossMarker}:{}),...(scenario==="witness-after-response"?{witnessResponseMarker}:{})}),ownerUid,groupId);
  // Runtime receives no provider key, signing secret, control path, or owner material.
  privateFile(runtimeFile,JSON.stringify({projectId:cfg.projectId,installationId:install,readinessNonce:cfg.readinessNonce,accountId:cfg.accountId,merchantRef:cfg.merchantRef,
    customerId:cfg.customerId,origin,schema:cfg.schema,runtimeUrl:cfg.runtimeUrl,merchantUrl:cfg.merchantUrl}),runtimeUid,groupId);
  privateFile(orderFile,JSON.stringify(input),runtimeUid,groupId);
  const env={PATH:process.env.PATH,HOME:runtimeDir,NEXT_TELEMETRY_DISABLED:"1",RQXP043_INSTALLED_CONFIG:runtimeFile,RQXP_CRON_SECRET:cron};
  const ownerStart=async()=>{
    owner=child("/rqxp-node24",["stripe-deployed-owner.mjs",ownerFile],{PATH:process.env.PATH,HOME:ownerDir},ownerUid,"/owner-work");
    try{await deadline(async()=>owner.out().includes('"fixture":"checkout-owner-ready"'),"owner startup");}catch(e){diagnostic("owner",owner.err());throw e;}
  };
  await ownerStart();
  if(kind==="next"){
    writeFileSync("rqxp.server.ts",'export { getPay } from "./stripe-deployed-client.mjs";\n');
    writeFileSync("stripe-deployed-client.d.mts",'import type {Pay} from "@rooqx-pay/core"; export declare function getPay():Pay;\n');
    writeFileSync("app/layout.tsx",'import type {ReactNode} from "react"; export default function Root({children}:{children:ReactNode}){return <html><body>{children}</body></html>;}\n');
    writeFileSync("app/page.tsx",'export default function Page(){return <main>Offline deployed checkout fixture</main>;}\n');
    // Independent test-only sibling route, added before the real Next build.
    // The generated /api/pay route is untouched; this reads only Request.url.
    mkdirSync("app/api/compat-origin",{recursive:true});
    writeFileSync("app/api/compat-origin/route.ts",'export const runtime = "nodejs"; export function GET(request: Request) { return Response.json({origin: new URL(request.url).origin}); }');
    writeFileSync("next.config.mjs",'export default {serverExternalPackages:["@rooqx-pay/core","pg"],experimental:{cpus:1},outputFileTracingRoot:process.cwd()};\n');
  }
  ownTree(process.cwd(),runtimeUid,groupId);
  const childResult=async(mode,file)=>{
    // The separately owned synthetic provider is an HTTP server in this
    // supervisor. A synchronous subprocess would starve its event loop on
    // redirect creation/recovery and manufacture an ambiguous provider result.
    const proc=child(runtime,["stripe-deployed-client.mjs",mode,file],env,runtimeUid);
    const timer=setTimeout(()=>proc.p.kill("SIGKILL"),120000);
    try {
      const [status]=await once(proc.p,"close");
      if(status!==0)diagnostic("fixture child",proc.err());
      assert.equal(status,0,"fixture process failed: "+mode);
      return JSON.parse(proc.out().trim().split("\n").find(line=>line.includes('"fixture":"'+(mode==="prepare"?"prepared":mode)+'"'))).result;
    }finally{clearTimeout(timer);}
  };
  if(kind==="next"){
    run(runtime,["node_modules/next/dist/bin/next","build"],env,runtimeUid);
    const routes=JSON.parse(readFileSync(".next/server/app-paths-manifest.json","utf8"));
    assert(Object.hasOwn(routes,"/api/compat-origin/route"),"independent origin route absent from actual build");
    assert(Object.keys(routes).some(k=>k.startsWith("/api/pay/")&&k.endsWith("/route")),"generated pay route absent from actual build");
    console.log(JSON.stringify({fixture:"next-origin-route-build",originRoute:true,payRoute:true}));
  }
  const webStart=async()=>{
    web=child(runtime,kind==="next"?["node_modules/next/dist/bin/next","start","--hostname",logicalHost,"--port",String(port)]:["stripe-deployed-server.mjs",kind,String(port),origin],env,runtimeUid);
    try{await deadline(async()=>{try{return (await response("/api/pay/webhooks/stripe")).status===405;}catch{return false;}},"framework startup");}catch(e){diagnostic("framework",web.err());throw e;}
    const marker=web.out().split("\n").flatMap(l=>{try{return [JSON.parse(l)];}catch{return [];}}).find(x=>x.fixture==="installed-runtime");
    assert(marker&&marker.uid===runtimeUid);
    if(kind==="next"){
      assert.equal(marker.nodeEnv,"production");
      const observed=await response("/api/compat-origin",{phase:"next-trusted-origin"});
      assert.equal(observed.status,200);
      const value=await observed.json();
      console.log(JSON.stringify({fixture:"next-origin",expected:origin,actual:typeof value.origin==="string"&&/^https?:\/\/[a-z0-9.:-]+$/i.test(value.origin)?value.origin:"invalid"}));
      assert.equal(value.origin,origin,"actual Next Request.url must match fixed independent app origin");
    }
    return marker;
  };
  const marker=await webStart();
  let foreignSnapshot,foreignBefore,foreignAccountId;
  if(scenario==="mixed-ownership"){
    const foreignAccount=id(),foreignOrder=id(),foreignRevision=id(),foreignSession=id(),foreignAttempt=id(),foreignPayment=id();
    const s=cfg.schema,project=cfg.projectId,customer=cfg.customerId;
    await admin.query(`INSERT INTO ${s}.merchant_provider_accounts(id,project_id,environment,provider,merchant_ref,verified_at) VALUES($1,$2,'test','stripe','acct_foreign_fixture',clock_timestamp())`,[foreignAccount,project]);
    await admin.query(`INSERT INTO ${s}.orders(id,project_id,environment,customer_id,external_ref) VALUES($1,$2,'test',$3,'foreign-order')`,[foreignOrder,project,customer]);
    await admin.query(`INSERT INTO ${s}.order_revisions(id,project_id,environment,customer_id,order_id,amount_minor,currency,revision,mode,terms,terms_hash) VALUES($1,$2,'test',$3,$4,100,'USD',1,'payment','{}',$5)`,[foreignRevision,project,customer,foreignOrder,"a".repeat(64)]);
    await admin.query(`INSERT INTO ${s}.checkout_sessions(id,project_id,environment,customer_id,order_id,revision_id,expires_at,state) VALUES($1,$2,'test',$3,$4,$5,clock_timestamp()+interval '1 hour','open')`,[foreignSession,project,customer,foreignOrder,foreignRevision]);
    await admin.query(`INSERT INTO ${s}.provider_transactions(id,project_id,environment,customer_id,order_id,revision_id,account_id,session_id,reference,request_hash,state,next_reconcile_at) VALUES($1,$2,'test',$3,$4,$5,$6,$7,$8,$9,'uncertain',clock_timestamp()-interval '1 minute')`,[foreignAttempt,project,customer,foreignOrder,foreignRevision,foreignAccount,foreignSession,"rqx-pay-"+secret().slice(0,32),"a".repeat(64)]);
    await admin.query(`INSERT INTO ${s}.payments(id,project_id,environment,customer_id,order_id,revision_id,account_id,attempt_id,amount_minor,currency,status,refund_status,dispute_status) VALUES($1,$2,'test',$3,$4,$5,$6,$7,100,'USD','pending','none','none')`,[foreignPayment,project,customer,foreignOrder,foreignRevision,foreignAccount,foreignAttempt]);
    for(const destination of ["other-destination","sdk"])await admin.query(`INSERT INTO ${s}.hook_deliveries(id,project_id,environment,event_key,destination,delivery_key,state,envelope,next_reconcile_at) VALUES($1,$2,'test',$3,$4,$5,'pending','{}',clock_timestamp()-interval '1 minute')`,[id(),project,"foreign-"+destination,destination,id()]);
    foreignAccountId=foreignAccount;
    foreignSnapshot=async()=>JSON.stringify([
      (await admin.query(`SELECT * FROM ${s}.provider_transactions WHERE account_id=$1 ORDER BY id`,[foreignAccount])).rows,
      (await admin.query(`SELECT * FROM ${s}.payments WHERE account_id=$1 ORDER BY id`,[foreignAccount])).rows,
      (await admin.query(`SELECT * FROM ${s}.adjustment_cases WHERE account_id=$1 ORDER BY id`,[foreignAccount])).rows,
      (await admin.query(`SELECT * FROM ${s}.hook_deliveries WHERE event_key IN ('foreign-other-destination','foreign-sdk') ORDER BY id`)).rows
    ]);
    foreignBefore=await foreignSnapshot();
    const r=await response("/api/pay/cron/reconcile",{method:"POST",headers:{authorization:"Bearer "+cron}});
    assert.equal(r.status,200);assert.equal(await foreignSnapshot(),foreignBefore);
    assert.deepEqual({...remote.totals()},{sessions:0,mutations:0,captured:0});
  }
  let historicalOrders=new Set(),historicalPayments=new Set(),historicalAttempts=new Set(),historicalBefore;
  const historicalSlice=e=>({orders:e.orders.filter(x=>historicalOrders.has(x.order_id)),attempts:e.attempts.filter(x=>historicalAttempts.has(x.id)),
    payments:e.payments.filter(x=>historicalPayments.has(x.id)),facts:e.facts.filter(x=>historicalPayments.has(x.payment_id))});
  if(scenario==="historical-volume"){
    const s=cfg.schema,p=cfg.projectId,c=cfg.customerId,a=cfg.accountId,wire="a".repeat(64);
    // Physical historical rows with no capture or delivery. The independent
    // journal may legitimately lack old migrated/partial evidence; never let
    // that uncertainty admit a second send or block an unrelated new order.
    await admin.query("BEGIN");
    try{
      for(let i=0;i<1001;i++){
        const order=id(),revision=id(),session=id(),attempt=id(),payment=id(),ref="rqx-pay-"+i.toString(16).padStart(32,"0");
        historicalOrders.add(order);historicalPayments.add(payment);historicalAttempts.add(attempt);
        await admin.query(`INSERT INTO ${s}.orders(id,project_id,environment,customer_id,external_ref) VALUES($1,$2,'test',$3,$4)`,[order,p,c,"historical-"+i]);
        await admin.query(`INSERT INTO ${s}.order_revisions(id,project_id,environment,customer_id,order_id,amount_minor,currency,revision,mode,terms,terms_hash) VALUES($1,$2,'test',$3,$4,100,'USD',1,'payment','{}',$5)`,[revision,p,c,order,wire]);
        await admin.query(`INSERT INTO ${s}.checkout_sessions(id,project_id,environment,customer_id,order_id,revision_id,expires_at,state) VALUES($1,$2,'test',$3,$4,$5,clock_timestamp()-interval '1 hour','expired')`,[session,p,c,order,revision]);
        await admin.query(`INSERT INTO ${s}.provider_transactions(id,project_id,environment,customer_id,order_id,revision_id,account_id,session_id,reference,request_hash,request_key,credential_version,state) VALUES($1,$2,'test',$3,$4,$5,$6,$7,$8,$9,$8,1,'unpayable')`,[attempt,p,c,order,revision,a,session,ref,wire]);
        await admin.query(`INSERT INTO ${s}.payments(id,project_id,environment,customer_id,order_id,revision_id,account_id,attempt_id,amount_minor,currency,status,refund_status,dispute_status) VALUES($1,$2,'test',$3,$4,$5,$6,$7,100,'USD','failed','none','none')`,[payment,p,c,order,revision,a,attempt]);
        await admin.query(`INSERT INTO ${s}.payment_events(id,project_id,environment,customer_id,account_id,payment_id,fact_key,kind,source,correlation_id,observed_at,facts) VALUES($1,$2,'test',$3,$4,$5,$6,'checkout_dispatch','checkout',$7,clock_timestamp(),$8)`,[id(),p,c,a,payment,JSON.stringify(["checkout_dispatch",1,attempt]),id(),JSON.stringify({version:1,digest:wire,operationId:attempt,requestKey:ref,credentialVersion:1})]);
        if(i>=998){
          await admin.query("COMMIT");
          const before=await checkoutEvidence(admin,s);
          assert.equal(before.attempts.length,i+1);assert.equal(before.facts.length,i+1);
          const r=await response("/api/pay/cron/reconcile",{method:"POST",headers:{authorization:"Bearer "+cron}});
          console.log(JSON.stringify({fixture:"historical-threshold",scenario,history:i+1,status:r.status}));
          assert.equal(r.status,200,"historical count must not prevent actual installed recovery admission");
          assert.deepEqual(await checkoutEvidence(admin,s),before);
          if(i<1000)await admin.query("BEGIN");
        }
      }
    }catch(e){await admin.query("ROLLBACK");throw e;}
    const all=await checkoutEvidence(admin,s);
    historicalBefore=JSON.stringify(historicalSlice(all));
    assert.equal(all.attempts.length,1001);assert.equal(all.payments.length,1001);assert.equal(all.facts.length,1001);
    assert.equal(all.effects.captures,0);assert.equal(all.effects.receipts,0);
    const ready=await response("/api/pay/cron/reconcile",{method:"POST",headers:{authorization:"Bearer "+cron}});
    assert.equal(ready.status,200);assert.equal(JSON.stringify(historicalSlice(await checkoutEvidence(admin,s))),historicalBefore);
  }
  const observedEvidence=async()=>{
    const e=await checkoutEvidence(admin,cfg.schema);
    if(historicalBefore){
      assert.equal(JSON.stringify(historicalSlice(e)),historicalBefore,"historical evidence changed");
      return {...e,orders:e.orders.filter(x=>!historicalOrders.has(x.order_id)),attempts:e.attempts.filter(x=>!historicalAttempts.has(x.id)),
        payments:e.payments.filter(x=>!historicalPayments.has(x.id)),facts:e.facts.filter(x=>!historicalPayments.has(x.payment_id))};
    }
    if(!foreignAccountId)return e;
    // Scope the own-order financial oracle only after proving the full
    // foreign rows, retries and reviews remain byte-for-byte unchanged.
    assert.equal(await foreignSnapshot(),foreignBefore);
    const foreign=e.attempts.filter(a=>a.account_id===foreignAccountId);assert.equal(foreign.length,1);
    const f=foreign[0];
    return {...e,attempts:e.attempts.filter(x=>x.account_id!==foreignAccountId),payments:e.payments.filter(x=>x.account_id!==foreignAccountId),
      orders:e.orders.filter(x=>x.order_id!==f.order_id),facts:e.facts.filter(x=>x.account_id!==foreignAccountId),
      outbox:e.outbox.filter(x=>!["foreign-other-destination","foreign-sdk"].includes(x.event_key)),
      effects:{...e.effects,hooks:e.effects.hooks-2}};
  };
  if(scenario==="lost")remote.dropAck();
  if(scenario==="missing-expiry"||scenario==="expired-expiry")remote.invalidateExpiry(scenario.split("-")[0]);
  if(scenario==="hosted_page"){
    const changePermissions=permissions=>{const c=new DatabaseSync(paths.control);try{c.exec("BEGIN IMMEDIATE");
      assert.equal(c.prepare("UPDATE operators SET permissions=? WHERE fingerprint=?").run(JSON.stringify(permissions),tls.peer).changes,1);
      c.exec("UPDATE control SET authority_version=authority_version+1");c.exec("COMMIT");
    }finally{c.close();}};
    const complete=["checkout:ready","checkout:present","checkout:start","checkout:reconcile","checkout:webhook"];
    changePermissions(complete.filter(p=>p!=="checkout:reconcile"));
    try{
      const p=child(runtime,["stripe-deployed-client.mjs","prepare",orderFile],env,runtimeUid);
      const timer=setTimeout(()=>p.p.kill("SIGKILL"),45000);
      try{const [status,signal]=await once(p.p,"close");assert.equal(signal,null);assert(typeof status==="number"&&status!==0);}
      finally{clearTimeout(timer);}
      const none=await observedEvidence();assert.deepEqual(none.orders,[]);assert.deepEqual(none.attempts,[]);assert.deepEqual(none.payments,[]);
      assert.deepEqual(none.effects,{captures:0,capturedMinor:"0",receipts:0,grants:0,purchaseCreditBuckets:0,refunds:0,hooks:0});
      assert.deepEqual({...remote.totals()},{sessions:0,mutations:0,captured:0});
      console.log(JSON.stringify({fixture:"installed-negative",scenario,control:"missing-recovery-grant",noProviderMutation:true,noMoney:true}));
    }finally{changePermissions(complete);}
  }
  const prepared=await childResult("prepare",orderFile);
  assert(prepared.sessionId);
  // Inspect unfiltered database and independent remote journal, never rely on
  // an HTTP denial alone. Preparation is not money or provider admission.
  const noSend=async()=>{
    const e=await observedEvidence();
    assert.deepEqual(e.attempts,[]);assert.deepEqual(e.payments,[]);assert.deepEqual(e.facts,[]);
    assert.deepEqual(e.effects,{captures:0,capturedMinor:"0",receipts:0,grants:0,purchaseCreditBuckets:0,refunds:0,hooks:0});
    assert.equal(e.orders.length,1);assert.equal(e.orders[0].amount_minor,"100");assert.equal(e.orders[0].currency,"USD");
    assert.deepEqual({...remote.totals()},{sessions:0,mutations:0,captured:0});
  };

  if(scenario==="hosted_page"){
    const candidate=join(runtimeDir,"negative-order.json");
    for(const [label,v] of [
      ["alternate-presentation",{...input,presentation:"redirect"}],
      ["wrong-customer",{...input,customerId:id()}],
      ["wrong-provider",{...input,provider:"paystack"}],
      ["different-currency",{...input,currency:"EUR"}],
      ["wrong-mode",{...input,mode:"credits",creditAmount:1,features:undefined}]
    ]){
      privateFile(candidate,JSON.stringify(v),runtimeUid,groupId);
      const p=child(runtime,["stripe-deployed-client.mjs","prepare",candidate],env,runtimeUid);
      const timer=setTimeout(()=>p.p.kill("SIGKILL"),45000);
      try{const [status,signal]=await once(p.p,"close");assert.equal(signal,null);assert(typeof status==="number"&&status!==0);await noSend();}
      finally{clearTimeout(timer);}
      console.log(JSON.stringify({fixture:"installed-negative",scenario,control:label,noProviderMutation:true,noMoney:true}));
    }
  }
  if(scenario==="redirect"){
    assert.equal(prepared.start?.state,"redirect");assert.match(prepared.checkoutUrl,/^https:\/\/checkout\.stripe\.com\//);
  }else{
    const path=new URL(prepared.checkoutUrl).pathname;
    const page=await response(path);assert.equal(page.status,200);assert(page.headers.get("content-security-policy").includes("script-src 'none'"));
    const html=await page.text();let proof=html.match(/name="proof" value="([^"]+)"/)?.[1];assert(proof);
    if(scenario==="custom"){
      const tokenFile=join(runtimeDir,"token");privateFile(tokenFile,path.split("/").at(-1),runtimeUid,groupId);
      const view=await childResult("custom",tokenFile);assert.equal(view.state,"ready");assert.equal(view.form.action,path+"/start");proof=view.form.proof;
    }
    const post=(proof,phase)=>response(path+"/start",{method:"POST",phase,headers:{origin,"content-type":"application/x-www-form-urlencoded"},body:"proof="+proof});
    assert.equal((await post("not-authorized","invalid-proof")).status,403);
    const versionGrant=enabled=>{const c=new DatabaseSync(paths.control);try{c.exec("BEGIN IMMEDIATE");c.prepare("UPDATE operators SET enabled=? WHERE fingerprint=?").run(enabled,tls.peer);c.exec("UPDATE control SET authority_version=authority_version+1");c.exec("COMMIT");}finally{c.close();}};
    versionGrant(0);
    try{const denied=await post(proof,"operator-revoked");assert.notEqual(denied.status,303);assert.equal((await observedEvidence()).attempts.length,0);}
    finally{versionGrant(1);}
    // A caller selecting a fake trust anchor cannot authenticate. Root fixture
    // temporarily changes the provisioned pin for a separate fresh runtime only.
    const original=readFileSync(manifest,"utf8"),wrong=JSON.parse(original);wrong.serverPin="AA:".repeat(31)+"AA";
    const tokenFile=join(runtimeDir,"wrong-pin-token");privateFile(tokenFile,path.split("/").at(-1),runtimeUid,groupId);
    writeFileSync(manifest,JSON.stringify(wrong));
    try{
      const attempt=spawnSync(runtime,["stripe-deployed-client.mjs","custom",tokenFile],{env,uid:runtimeUid,gid:groupId,encoding:"utf8",timeout:40000});
      assert(!attempt.error&&attempt.status!==0,"wrong issuer pin was accepted");
      assert.equal((await observedEvidence()).attempts.length,0);
    }finally{writeFileSync(manifest,original);}

    if(scenario==="hosted_page"){
      const reject=async(label)=>{const r=await post(proof,label);assert.notEqual(r.status,303);assert.equal(r.headers.get("location"),null);await noSend();console.log(JSON.stringify({fixture:"installed-negative",scenario,control:label,noProviderMutation:true,noMoney:true}));};
      // Revocation is made in the disposable owner-controlled DB before
      // admission. The explicit test-only reset does not model production
      // reactivation; each negative has a fresh zero-effect check.
      for(const purpose of ["api","signing"]){
        const r=await admin.query(`UPDATE ${cfg.schema}.credential_versions SET revoked_at=clock_timestamp() WHERE account_id=$1 AND purpose=$2 AND version=1 AND revoked_at IS NULL`,[cfg.accountId,purpose]);assert.equal(r.rowCount,1);
        try{await reject("revoked-"+purpose+"-version");}
        finally{assert.equal((await admin.query(`UPDATE ${cfg.schema}.credential_versions SET revoked_at=NULL WHERE account_id=$1 AND purpose=$2 AND version=1`,[cfg.accountId,purpose])).rowCount,1);}
      }
      const witness=readFileSync(restoreWitness,"utf8");
      writeFileSync(restoreWitness,JSON.stringify({...JSON.parse(witness),restoreEpoch:2}));
      try{await reject("stale-restore-epoch");}finally{writeFileSync(restoreWitness,witness);}
      const qualify=value=>{const c=new DatabaseSync(paths.control);try{
        c.exec("BEGIN IMMEDIATE");assert.equal(c.prepare("UPDATE approvals SET payload=? WHERE peer=? AND kind='checkout.installation' AND ref=?").run(JSON.stringify(value),tls.peer,install).changes,1);
        c.exec("UPDATE control SET authority_version=authority_version+1");c.exec("COMMIT");
      }finally{c.close();}};
      qualify({...qual,validUntil:new Date(Date.now()-60000).toISOString()});
      try{await reject("expired-independent-qualification");}finally{qualify(qual);}
    }
    if(["before-claim-crash","journal-partial-crash","before-send-crash"].includes(scenario)){
      const restartKilled=async()=>{
        if(existsSync(socket)){const stale=lstatSync(socket);assert(stale.isSocket());assert.equal(stale.uid,ownerUid);rmSync(socket);}
        await web.close();web=undefined;assert(owner.p.exitCode!==null||owner.p.signalCode!==null);owner=undefined;await ownerStart();await webStart();
      };
      if(scenario==="before-claim-crash"){
        const lock=new Client({connectionString:base.href});await lock.connect();
        try{
          await lock.query("BEGIN");await lock.query(`SELECT id FROM ${cfg.schema}.orders WHERE external_ref=$1 FOR UPDATE`,[input.order.reference]);
          const pending=post(proof,"before-claim-process-interruption");void pending.catch(()=>undefined);
          await deadline(async()=>{const r=await admin.query("SELECT count(*)::int n FROM pg_stat_activity WHERE usename LIKE 'compat_%' AND wait_event_type='Lock' AND query ILIKE '%orders%'");return r.rows[0].n>0;},"actual claim order lock",10000);
          await noSend();const exited=once(owner.p,"exit");owner.p.kill("SIGKILL");assert.equal((await exited)[1],"SIGKILL");
          const r=await pending;assert.notEqual(r.status,303);assert.equal(r.headers.get("location"),null);
        }finally{await lock.query("ROLLBACK");await lock.end();}
        await noSend();await restartKilled();assert.equal((await post(proof,"retry-proved-absent-claim")).status,303);
        assert.equal(remote.totals().mutations,1);
        console.log(JSON.stringify({fixture:"claim-boundary",scenario,actualLockWait:true,rolledBackClaim:true,retryAfterProvedAbsence:true,providerMutations:1}));
      }else{
        const faultMarker=scenario==="journal-partial-crash"?journalCrashMarker:preSendCrashMarker;
        const expectedExit=scenario==="journal-partial-crash"?73:74;
        const r=await post(proof,"interrupted-after-claim");assert.notEqual(r.status,303);assert.equal(r.headers.get("location"),null);
        await deadline(async()=>owner.p.exitCode===expectedExit,"actual owner process crash",10000);assert(existsSync(faultMarker));
        const evidence=await observedEvidence();assert.equal(evidence.attempts.length,1);assert.equal(evidence.payments.length,1);assert.equal(evidence.effects.captures,0);
        assert.equal(evidence.attempts[0].remote_session_id,null);assert.deepEqual({...remote.totals()},{sessions:0,mutations:0,captured:0});
        const a=evidence.attempts[0],j=new DatabaseSync(paths.journal,{readOnly:true});let orderRecord,attemptRecord;
        try{orderRecord=j.prepare("SELECT value FROM events WHERE kind='checkout.order-send.v2' AND identity=?").get(digest(JSON.stringify([cfg.projectId,"test",input.order.reference])));
          attemptRecord=j.prepare("SELECT value FROM events WHERE kind='checkout.send' AND identity=?").get(digest(JSON.stringify([cfg.projectId,cfg.accountId,a.id])));
        }finally{j.close();}
        assert(orderRecord);assert.equal(Boolean(attemptRecord),scenario==="before-send-crash");
        await restartKilled();
        for(let i=0;i<2;i++){const retry=await post(proof,"ambiguous-claim-no-repeat");assert.notEqual(retry.status,303);assert.equal(retry.headers.get("location"),null);}
        const after=await observedEvidence();assert.equal(after.attempts.length,1);assert.equal(after.attempts[0].id,a.id);assert.equal(after.effects.captures,0);assert.equal(after.effects.receipts,0);assert.equal(after.effects.grants,0);
        assert.deepEqual({...remote.totals()},{sessions:0,mutations:0,captured:0});
        console.log(JSON.stringify({fixture:"actual-deployed-claim-boundary-oracle",scenario,framework:kind,runtime:marker.runtime,nodeEnv:marker.nodeEnv,postgresVersion,isolated,ownerUid,runtimeUid,syntheticOnly:true,officialSandbox:false,committedClaim:true,businessJournal:true,attemptJournal:Boolean(attemptRecord),captures:0,receipts:0,grants:0,providerMutations:0,actualOwnerExit:expectedExit}));
      }
    }else if(scenario==="cancel-after-dispatch"){
      const pending=post(proof,"cancel-after-actual-dispatch");void pending.catch(()=>undefined);
      await deadline(async()=>existsSync(cancelAfterDispatchMarker),"accepted provider response held",10000);
      assert.equal(remote.totals().mutations,1);
      const durable=await observedEvidence();assert.equal(durable.attempts.length,1);assert.equal(durable.attempts[0].remote_session_id,null);assert.equal(durable.effects.captures,0);
      const updated=await admin.query(`UPDATE ${cfg.schema}.orders SET cancelled_at=clock_timestamp() WHERE external_ref=$1 AND cancelled_at IS NULL RETURNING cancelled_at`,[input.order.reference]);assert.equal(updated.rowCount,1);
      privateFile(cancelAfterDispatchMarker+".release","committed-cancellation",ownerUid,groupId);
      const r=await pending;assert.notEqual(r.status,303);assert.equal(r.headers.get("location"),null);
      const retry=await post(proof,"late-cancelled-retry");assert.notEqual(retry.status,303);assert.equal(retry.headers.get("location"),null);
    }else if(scenario==="cancelled"){
      // Separate fresh order and database. The committed cancellation is
      // never cleared; a successful lane cannot mask this control.
      const r=await admin.query(`UPDATE ${cfg.schema}.orders SET cancelled_at=clock_timestamp() WHERE external_ref=$1 AND cancelled_at IS NULL RETURNING cancelled_at`,[input.order.reference]);
      assert.equal(r.rowCount,1);assert(r.rows[0].cancelled_at instanceof Date);
      for(let i=0;i<2;i++){const denied=await post(proof,"committed-cancellation");assert.notEqual(denied.status,303);assert.equal(denied.headers.get("location"),null);await noSend();}
      const cancelled=await response(path);assert.equal(cancelled.status,200);assert.match(await cancelled.text(),/cancelled/i);
      console.log(JSON.stringify({fixture:"actual-deployed-cancellation-oracle",scenario,framework:kind,runtime:marker.runtime,nodeEnv:marker.nodeEnv,postgresVersion,isolated,ownerUid,runtimeUid,syntheticOnly:true,officialSandbox:false,providerMutations:0,captures:0,receipts:0,grants:0}));
    }else if(["lost","response-loss","missing-expiry","expired-expiry","witness-after-response"].includes(scenario)){
      const pending=post(proof,scenario==="lost"?"lost-acknowledgement":scenario==="response-loss"?"lost-after-provider-response":scenario);void pending.catch(()=>undefined);
      if(scenario==="witness-after-response"){
        await deadline(async()=>existsSync(witnessResponseMarker),"accepted provider response held",10000);
        assert.equal(readFileSync(witnessResponseMarker,"utf8"),"accepted-response-held");
        const before=JSON.parse(readFileSync(restoreWitness,"utf8"));assert.equal(before.restoreEpoch,1);
        writeFileSync(restoreWitness,JSON.stringify({...before,restoreEpoch:2}));
      }
      const r=await pending;assert.equal(r.status,200);assert.equal(r.headers.get("location"),null);
    }
    else if(scenario==="browser-ack-loss"){
      // Independent synthetic browser proxy drops the completed HTTP response
      // only after actual framework POST and durable local provider identity.
      // No production fault switch and no browser-observed redirect.
      let complete,fail;const accepted=new Promise((resolve,reject)=>{complete=resolve;fail=reject;});void accepted.catch(()=>undefined);
      const proxy=createServer(async(req,res)=>{
        try{
          assert.equal(req.method,"POST");for await(const _ of req){/* Consume browser request. */}
          const r=await post(proof,"browser-ack-loss-upstream");
          assert.equal(r.status,303);assert.match(r.headers.get("location"),/^https:\/\/checkout\.stripe\.com\//);
          const saved=await observedEvidence();assert.equal(saved.attempts.length,1);assert.equal(saved.attempts[0].state,"usable");assert(saved.attempts[0].remote_session_id);
          assert.equal(saved.effects.captures,0);assert.equal(remote.totals().mutations,1);
          req.socket.destroy();complete(true);
        }catch(e){req.socket.destroy();fail(e);}
      });
      proxy.listen(0,"127.0.0.1");await once(proxy,"listening");
      try{
        await assert.rejects(fetch("http://127.0.0.1:"+proxy.address().port,{method:"POST",body:"start",signal:AbortSignal.timeout(40000)}));
        assert.equal(await accepted,true);
      }finally{proxy.closeAllConnections();await new Promise((resolve,reject)=>proxy.close(e=>e?reject(e):resolve()));}
      await web.close();web=undefined;await owner.close();owner=undefined;await ownerStart();await webStart();
      assert.equal((await post(proof,"browser-retry-after-restart")).status,303);
      assert.equal(remote.totals().mutations,1);
      console.log(JSON.stringify({fixture:"browser-ack-loss",scenario,actualHttpResponseDropped:true,savedIdentity:true,restart:true,oneMutation:true}));
    }
    else {const rr=await Promise.all([post(proof,"concurrent-start-a"),post(proof,"concurrent-start-b")]);assert(rr.some(r=>r.status===303));assert.equal((await post(proof,"saved-redirect-reuse")).status,303);}
  }
  if(!["cancelled","journal-partial-crash","before-send-crash"].includes(scenario)){
  let evidence=await observedEvidence();assert.equal(evidence.attempts.length,1);assert.equal(evidence.effects.captures,0);assert.equal(evidence.effects.receipts,0);
  const ref=evidence.attempts[0].reference;let provider=remote.lookup(ref);assert.equal(provider.mutations,1);assert.equal(provider.captured,0);
  if(["lost","response-loss","missing-expiry","expired-expiry","witness-after-response"].includes(scenario))assert.equal(evidence.attempts[0].remote_session_id,null);
  if(scenario==="missing-expiry"||scenario==="expired-expiry"){
    assert.equal(evidence.attempts[0].remote_session_id,null);
    assert.equal(provider.mutations,1);
    console.log(JSON.stringify({fixture:"invalid-provider-expiry",scenario,providerMutation:1,noUrlRelease:true,noLocalSession:true}));
  }
  if(scenario==="witness-after-response"){
    assert.equal(readFileSync(witnessResponseMarker,"utf8"),"accepted-response-held");
    assert.equal(JSON.parse(readFileSync(restoreWitness,"utf8")).restoreEpoch,2);
    const a=evidence.attempts[0];assert.equal(a.remote_session_id,null);
    const j=new DatabaseSync(paths.journal,{readOnly:true});try{
      const identity=digest(JSON.stringify([cfg.projectId,cfg.accountId,a.id]));
      const responseFact=JSON.parse(j.prepare("SELECT value FROM events WHERE kind='checkout.response' AND identity=?").get(identity).value);
      assert.equal(responseFact[0],provider.wireDigest);assert.equal(responseFact[1],provider.session);
      assert.equal(responseFact[2],null);
    }finally{j.close();}
    const staleCron=await response("/api/pay/cron/reconcile",{method:"POST",headers:{authorization:"Bearer "+cron}});
    assert.equal(staleCron.status,503);assert.equal(remote.lookup(ref).mutations,1);assert.equal((await observedEvidence()).effects.captures,0);
    // Independently authorized fixture control advances monotonically to
    // match the actual independent witness. Never roll back the witness.
    const c=new DatabaseSync(paths.control);try{c.exec("BEGIN IMMEDIATE");
      assert.equal(c.prepare("UPDATE approvals SET payload=? WHERE peer=? AND kind='checkout.installation' AND ref=?").run(JSON.stringify({...qual,restoreEpoch:2}),tls.peer,install).changes,1);
      c.exec("UPDATE control SET authority_version=authority_version+1,restore_epoch=2");c.exec("COMMIT");
    }finally{c.close();}
    console.log(JSON.stringify({fixture:"witness-after-response",scenario,externalEpoch:2,acceptedIdentityRetained:true,noLocalUrl:true,staleRecoveryDenied:true,providerMutations:1}));
  }
  if(scenario==="response-loss"){
    await deadline(async()=>owner.p.exitCode===72,"owner exited after actual response");
    assert.equal(readFileSync(responseLossMarker,"utf8"),"provider-response-received");
    // Independent fixture provisioner removes ONLY the known stale socket
    // after exact owner process exit. Production never unlinks blindly.
    if(existsSync(socket)){const stale=lstatSync(socket);assert(stale.isSocket());assert.equal(stale.uid,ownerUid);rmSync(socket);}
    assert(!existsSync(socket));
    assert.equal(provider.mutations,1);
    console.log(JSON.stringify({fixture:"post-response-crash",scenario,actualOwnerExit:72,providerResponseReceived:true,localSessionIdAbsent:true,providerMutations:1}));
  }
  // Restart both app and owner before read; neither remote mutation nor browser
  // return is proof. No identified Session means no reference-only provider GET.
  await web.close();web=undefined;await owner.close();owner=undefined;await ownerStart();await webStart();
  const cronCall=()=>response("/api/pay/cron/reconcile",{method:"POST",headers:{authorization:"Bearer "+cron}});
  let reviewHooks=0;
  if(["lost","response-loss","missing-expiry","expired-expiry","witness-after-response"].includes(scenario)){
    const before=remote.lookup(ref).reads;
    await deadline(async()=>{const row=(await admin.query(`SELECT next_reconcile_at<=clock_timestamp() AS due FROM ${cfg.schema}.provider_transactions WHERE reference=$1`,[ref])).rows[0];return row?.due===true;},"unknown attempt due",120000);
    await cronCall();
    assert.equal(remote.lookup(ref).reads,before);const unknown=await observedEvidence();assert.equal(unknown.effects.captures,0);
    assert.equal(unknown.effects.receipts,0);assert.equal(unknown.attempts.length,1);
    assert.equal((await admin.query(`SELECT count(*)::int n FROM ${cfg.schema}.adjustment_cases WHERE kind='payment_read_review'`)).rows[0].n,1);
    reviewHooks=unknown.effects.hooks;
    assert.equal(reviewHooks,1);
  }
  if(scenario==="stale-lease"){
    const a=evidence.attempts[0];assert(a.remote_session_id);
    const before=remote.lookup(ref).reads;
    // Existing scheduler holds these exact scoped leases while transport is
    // outside PG locks. No other resource or account is touched in the test.
    const keys=["repair:checkout:"+digest(JSON.stringify([cfg.accountId,install])),
      "resource:"+digest(JSON.stringify([cfg.accountId,"account",""])),
      "resource:"+digest(JSON.stringify([cfg.accountId,"payment",a.id]))];
    const leaseRows=async()=>(await admin.query(`SELECT id,job_key,generation::text,lease_owner,lease_until,started_at FROM ${cfg.schema}.job_leases WHERE project_id=$1 AND environment='test' AND job_key=ANY($2::text[]) ORDER BY job_key`,[cfg.projectId,keys])).rows;
    let oldCall;
    await deadline(async()=>{
      oldCall=cronCall();void oldCall.catch(()=>undefined);
      // Do not start another scheduler while an admitted read is held.
      const result=await Promise.race([oldCall.then(()=>false),deadline(async()=>existsSync(staleReadMarker),"first actual pending read marker",6000).then(()=>true)]);
      if(!result){await oldCall;return false;}return true;
    },"old owner actual pending read",90000);
    assert(existsSync(staleReadMarker));assert.equal(remote.lookup(ref).reads,before+1);
    const old=await leaseRows();assert.equal(old.length,3);assert(old.every(x=>x.lease_owner&&x.lease_until instanceof Date));
    assert.equal((await observedEvidence()).effects.captures,0);
    // Simulate elapsed lease / admission gap in disposable PG. Actual lease
    // generation is acquired only by the genuine shared scheduler below.
    for(const row of old){const x=await admin.query(`UPDATE ${cfg.schema}.job_leases SET lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '5 seconds' WHERE id=$1 AND lease_owner=$2 AND generation=$3 RETURNING id`,[row.id,row.lease_owner,row.generation]);assert.equal(x.rowCount,1);}
    remote.capture(ref);
    const newer=await cronCall();assert([200,503].includes(newer.status));
    const committed=await observedEvidence();assert.equal(committed.effects.captures,1);assert.equal(committed.effects.receipts,1);assert.equal(committed.effects.grants,1);assert.equal(remote.lookup(ref).mutations,1);
    const fresh=await leaseRows();assert.equal(fresh.length,3);
    for(const row of fresh){const previous=old.find(x=>x.job_key===row.job_key);assert(previous);assert.equal(row.id,previous.id);assert(BigInt(row.generation)>BigInt(previous.generation));}
    privateFile(staleReadMarker+".release","new-generation-committed",ownerUid,groupId);
    const stale=await oldCall;assert([200,503].includes(stale.status));
    await deadline(async()=>existsSync(staleReadMarker+".released"),"actual stale reply returned before deadline",3000);
    const retained=await observedEvidence();assert.deepEqual(retained.payments,committed.payments);assert.deepEqual(retained.attempts,committed.attempts);assert.deepEqual(retained.receipts,committed.receipts);assert.deepEqual(retained.grants,committed.grants);
    assert.deepEqual(await leaseRows(),fresh);assert.equal(remote.lookup(ref).mutations,1);
    console.log(JSON.stringify({fixture:"installed-stale-lease",scenario,actualPendingProviderRead:true,simulatedElapsedLease:true,actualNewGeneration:true,staleReplyReturned:true,newerFinancialEvidenceUnchanged:true,providerMutations:1,receipts:1,grants:1}));
  }else remote.capture(ref);
  if(scenario==="rate-limit"){
    assert(evidence.attempts[0].remote_session_id,"known Session required");
    remote.rateLimitRead();
    await deadline(async()=>{await cronCall();return remote.rateHits()===1;},"actual provider 429",90000);
    const delayed=await admin.query(`SELECT greatest(a.next_reconcile_at,p.next_reconcile_at) AS due,clock_timestamp() AS now FROM ${cfg.schema}.provider_transactions a JOIN ${cfg.schema}.payments p ON p.attempt_id=a.id WHERE a.reference=$1`,[ref]);
    assert.equal(delayed.rows.length,1);assert(delayed.rows[0].due.getTime()-delayed.rows[0].now.getTime()>45000,"persisted retry must respect provider cooldown");
    const before=remote.lookup(ref).reads;
    assert.equal((await observedEvidence()).effects.receipts,0);
    assert.equal((await observedEvidence()).effects.captures,0);
    for(let i=0;i<3;i++){await cronCall();assert.equal(remote.lookup(ref).reads,before);assert.equal(remote.lookup(ref).mutations,1);}
    // Wait for the actual persisted scheduler due time, not a test-only SQL
    // rewrite or a shorter production retry policy.
    await deadline(async()=>{const r=await admin.query(`SELECT greatest(a.next_reconcile_at,p.next_reconcile_at)<=clock_timestamp() AS due FROM ${cfg.schema}.provider_transactions a JOIN ${cfg.schema}.payments p ON p.attempt_id=a.id WHERE a.reference=$1`,[ref]);return r.rows[0]?.due===true;},"real persisted 429 cooldown",360000);
    await deadline(async()=>{await cronCall();return (await observedEvidence()).effects.receipts===1;},"qualified recovery after 429",90000);
    const recovered=await observedEvidence();
    assert.equal(recovered.effects.captures,1);assert.equal(recovered.effects.receipts,1);assert.equal(recovered.effects.grants,1);
    assert.equal(remote.rateHits(),1);assert.equal(remote.lookup(ref).mutations,1);assert(remote.lookup(ref).reads>before);
    console.log(JSON.stringify({fixture:"installed-rate-limit",scenario,rateLimits:1,noEarlyReads:true,noDuplicateMutation:true,qualifiedCapture:true,receipt:1,grant:1}));
  }
  if(scenario==="identity-conflict"){
    remote.wrongIdentity(true);
    const before=remote.lookup(ref).reads;
    await deadline(async()=>{await cronCall();return remote.lookup(ref).reads>before;}, "actual mismatched remote identity read",90000);
    const bad=await observedEvidence();assert.equal(bad.effects.captures,0);assert.equal(bad.effects.receipts,0);assert.equal(bad.effects.grants,0);
    const cases=await admin.query(`SELECT count(*)::int n FROM ${cfg.schema}.adjustment_cases WHERE kind='payment_read_review' AND resolution IS NULL`);
    assert.equal(cases.rows[0].n,1);reviewHooks=bad.effects.hooks;assert.equal(reviewHooks,1);
    assert.equal(remote.totals().mutations,1);remote.wrongIdentity(false);
    console.log(JSON.stringify({fixture:"wrong-remote-identity",scenario,independentRead:true,review:true,noFalseCapture:true,noReceipt:true,noGrant:true}));
  }
  if(scenario==="known-only"){
    assert(evidence.attempts[0].remote_session_id,"known provider Session is required");
    assert.equal((await admin.query(`SELECT count(*)::int n FROM ${cfg.schema}.webhook_events`)).rows[0].n,0);
    await deadline(async()=>{await cronCall();return (await observedEvidence()).effects.receipts===1;},"known-ID cron-only qualified recovery",90000);
    const known=await observedEvidence();assert.equal(known.effects.captures,1);assert.equal(known.effects.receipts,1);assert.equal(known.effects.grants,1);
    assert.equal((await admin.query(`SELECT count(*)::int n FROM ${cfg.schema}.webhook_events`)).rows[0].n,0);
    assert(remote.lookup(ref).reads>=1);
    console.log(JSON.stringify({fixture:"known-id-cron-only",scenario,webhookRows:0,providerRead:true,oneCapture:true,oneReceipt:true,oneGrant:true}));
  }
  const event=JSON.stringify(remote.event(ref,"evt_"+id().replaceAll("-",""))),stamp=Math.floor(Date.now()/1000);
  const signature="t="+stamp+",v1="+createHmac("sha256",signing).update(stamp+"."+event).digest("hex");
  const deliver=(raw,phase)=>response("/api/pay/webhooks/stripe",{method:"POST",phase,headers:{"stripe-signature":signature,"content-type":"application/json"},body:raw});
  assert.equal((await deliver(event+" ","tampered-webhook")).status,401);const declared=await oversizedWebhook(signature,true);assert.equal(declared.status,413);assert.equal(declared.sent,0);
  const streamed=await oversizedWebhook(signature,false);assert.equal(streamed.status,413);assert.equal(streamed.sent,1_048_577);
  assert.equal((await deliver(event,"signed-webhook")).status,200);assert.equal((await deliver(event,"duplicate-webhook")).status,200);
  assert.equal((await observedEvidence()).effects.captures,["known-only","rate-limit","stale-lease"].includes(scenario)?1:0);
  if(scenario==="cancel-after-dispatch"){
    await deadline(async()=>{await cronCall();const r=await observedEvidence();return r.effects.captures===1;},"late capture accounting",90000);
    const late=await observedEvidence();assert.equal(late.effects.captures,1);assert.equal(late.effects.capturedMinor,"100");
    assert.equal(late.effects.receipts,0);assert.equal(late.effects.grants,0);assert.equal(late.payments.filter(x=>x.capture_id===remote.lookup(ref).charge).length,1);
    const cases=await admin.query(`SELECT count(*)::int n FROM ${cfg.schema}.adjustment_cases WHERE resolution IS NULL`);assert(cases.rows[0].n>=1);
    assert.equal((await deliver(event,"late-capture-replay")).status,200);await cronCall();const after=await observedEvidence();
    assert.equal(after.effects.captures,1);assert.equal(after.effects.receipts,0);assert.equal(after.effects.grants,0);assert.equal(remote.totals().mutations,1);
    console.log(JSON.stringify({fixture:"actual-deployed-late-capture-oracle",scenario,framework:kind,runtime:marker.runtime,nodeEnv:marker.nodeEnv,postgresVersion,isolated,ownerUid,runtimeUid,syntheticOnly:true,officialSandbox:false,captures:1,capturedMinor:"100",receipts:0,grants:0,review:true,providerMutations:1,noUrl:true}));
  }else{
  await deadline(async()=>{
    const r=await cronCall();assert([200,503].includes(r.status));
    evidence=await observedEvidence();return evidence.effects.receipts===1&&evidence.effects.hooks===1+reviewHooks;
  },"qualified recovery",90000);
  const sessionFile=join(runtimeDir,"read.json");privateFile(sessionFile,JSON.stringify({customerId:cfg.customerId,sessionId:prepared.sessionId,orderReference:input.order.reference,orderRevision:1}),runtimeUid,groupId);
  const read=await childResult("read",sessionFile);assert(read.receipt);
  const readRecipient=()=>{const d=new DatabaseSync(recipient,{readOnly:true});try{return d.prepare("SELECT request FROM deliveries").all().map(x=>JSON.parse(x.request)).filter(x=>x.receiptId!==null);}finally{d.close();}};
  await deadline(async()=>{await cronCall();return readRecipient().length===1;},"recipient delivery",90000);
  evidence=await observedEvidence();provider=remote.lookup(ref);
  const authority=()=>{
    const d=new DatabaseSync(paths.journal,{readOnly:true});
    try{
      const a=evidence.attempts[0],orderIdentity=digest(JSON.stringify([cfg.projectId,"test",input.order.reference])),attemptIdentity=digest(JSON.stringify([cfg.projectId,cfg.accountId,a.id]));
      return {order:d.prepare("SELECT value FROM events WHERE kind='checkout.order-send.v2' AND identity=?").get(orderIdentity)?.value,
        attempt:d.prepare("SELECT value FROM events WHERE kind='checkout.send' AND identity=?").get(attemptIdentity)?.value,totals:remote.totals()};
    }finally{d.close();}
  };
  const result=assertDeployedFinancialEvidence(evidence,provider,readRecipient(),{projectId:cfg.projectId,customerId:cfg.customerId,accountId:cfg.accountId,
    orderReference:input.order.reference,sessionId:prepared.sessionId,receiptId:read.receipt.id,reviewHooks,authority:authority()});
  if(historicalBefore)console.log(JSON.stringify({fixture:"historical-volume",scenario,history:1001,unchanged:true,providerMutations:remote.totals().mutations}));
  const second=JSON.stringify(remote.event(ref,"evt_"+id().replaceAll("-",""))),secondStamp=Math.floor(Date.now()/1000);
  const secondSignature="t="+secondStamp+",v1="+createHmac("sha256",signing).update(secondStamp+"."+second).digest("hex");
  assert.equal((await response("/api/pay/webhooks/stripe",{method:"POST",phase:"distinct-event-replay",headers:{"stripe-signature":secondSignature,"content-type":"application/json"},body:second})).status,200);
  await cronCall();assertDeployedFinancialEvidence(await observedEvidence(),remote.lookup(ref),readRecipient(),{projectId:cfg.projectId,customerId:cfg.customerId,accountId:cfg.accountId,
    orderReference:input.order.reference,sessionId:prepared.sessionId,receiptId:read.receipt.id,reviewHooks,authority:authority()});
  if(foreignAccountId){
    assert.equal(await foreignSnapshot(),foreignBefore);
    console.log(JSON.stringify({fixture:"actual-deployed-mixed-ownership-oracle",scenario,framework:kind,runtime:marker.runtime,postgresVersion,foreignPaymentUnchanged:true,foreignHooksUnchanged:true,recipientEffects:1,providerMutations:1,captures:1,syntheticOnly:true}));
  }else console.log(JSON.stringify({fixture:"actual-deployed-financial-oracle",framework:kind,runtime:marker.runtime,nodeEnv:marker.nodeEnv,scenario,isolated,
    ownerUid,runtimeUid,postgresVersion,...result,syntheticOnly:true,officialSandbox:false}));
  if(scenario==="identity-conflict"){
    const original=await observedEvidence(),originalCharge=remote.lookup(ref).charge,secondCharge=remote.competingCapture(ref);
    assert.notEqual(secondCharge,originalCharge);
    const signed=async()=>{const raw=JSON.stringify(remote.event(ref,"evt_"+id().replaceAll("-",""))),at=Math.floor(Date.now()/1000);
      return response("/api/pay/webhooks/stripe",{method:"POST",headers:{"stripe-signature":"t="+at+",v1="+createHmac("sha256",signing).update(at+"."+raw).digest("hex")},body:raw});};
    const before=remote.lookup(ref).reads;assert.equal((await signed()).status,200);
    await deadline(async()=>{await cronCall();const e=await observedEvidence();return remote.lookup(ref).reads>before&&e.facts.some(x=>x.facts?.capture?.captureId===secondCharge);},"retain independently observed conflicting capture",90000);
    const after=await observedEvidence();
    assert.equal(after.effects.receipts,1);assert.equal(after.effects.grants,1);assert.equal(readRecipient().length,1);
    assert.equal(after.payments.filter(x=>x.capture_id===originalCharge).length,1);
    const retained=after.facts.find(x=>x.facts?.capture?.captureId===secondCharge);
    assert(retained);assert.equal(retained.project_id,cfg.projectId);assert.equal(retained.environment,"test");assert.equal(retained.customer_id,cfg.customerId);assert.equal(retained.account_id,cfg.accountId);
    assert.equal(retained.facts.observed.reference,ref);assert.equal(retained.facts.observed.amountMinor,"100");assert.equal(retained.facts.observed.currency,"USD");
    assert(["surplus","quarantined"].includes(retained.facts.result.disposition));assert(retained.facts.result.caseId);
    const cases=await admin.query(`SELECT id,payment_id FROM ${cfg.schema}.adjustment_cases WHERE id=$1 AND resolution IS NULL`,[retained.facts.result.caseId]);assert.equal(cases.rowCount,1);assert.equal(cases.rows[0].payment_id,retained.payment_id);
    assert.equal((await signed()).status,200);await cronCall();const replay=await observedEvidence();
    assert.equal(replay.effects.receipts,1);assert.equal(replay.effects.grants,1);assert.equal(readRecipient().length,1);assert.equal(remote.totals().mutations,1);
    assert.equal(replay.payments.filter(x=>x.capture_id===originalCharge).length,1);assert(replay.effects.captures>=original.effects.captures);
    assert(replay.payments.filter(x=>x.capture_id===secondCharge).length<=1);assert.equal(replay.effects.captures,after.effects.captures);
    assert.equal(replay.effects.capturedMinor,after.effects.capturedMinor);
    assert(replay.facts.some(x=>x.facts?.capture?.captureId===secondCharge&&x.facts?.result?.caseId===retained.facts.result.caseId));
    console.log(JSON.stringify({fixture:"conflicting-genuine-capture",scenario,independentRead:true,evidenceRetained:true,review:true,oneReceipt:1,oneGrant:1,oneRecipient:1,providerMutations:1}));
  }

  }
  }
}catch(error){diagnostic("owner",owner?.err());diagnostic("framework",web?.err());throw error;}finally{
  try{await web?.close();}finally{try{await owner?.close();}finally{try{await remote?.close();}finally{
    try{
      if(connected){
        const sessions=async()=>Number((await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename LIKE 'compat_%'")).rows[0].n);
        clearInterval(sampler);await activeSample;
        if(samplerError)throw samplerError;
        if(budget){assert(peak>0&&peak<=budget.budget,"actual installed flow exceeds accounted topology");
        console.log(JSON.stringify({fixture:"installed-capacity",...budget,actualPeak:peak,observations:"100ms bounded observer during actual owner/runtime/merchant operation",negativeOverBudgetRejected:true}));}
        await deadline(async()=>await sessions()===0,"owned installed PG session cleanup",10000);
        console.log(JSON.stringify({cleanup:"installed-owner-runtime-postgres",remainingSessions:await sessions()}));
      }
    }finally{await admin.end();}
  }}}
  for(const dir of [ownerDir,runtimeDir,providerDir])rmSync(dir,{recursive:true,force:true});
}
