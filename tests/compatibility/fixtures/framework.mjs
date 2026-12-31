import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createHmac,createHash,randomBytes } from "node:crypto";
import { rmSync,writeFileSync,existsSync,readFileSync,mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { disposable,provision,capacity,id } from "./database.mjs";
import { makePay,fixturePosture } from "./host.mjs";
import { assertUnsettledCheckout, assertPreparedCheckout, checkoutEvidence,databaseFingerprint } from "./payment-evidence.mjs";
import { launchReadyNext, sanitizeNextOutput } from "./next-process.mjs";
const kind=process.argv[2];
assert(["node","hono","next-local","next-deployed","next-denial"].includes(kind));
const isNext=kind.startsWith("next-"),deployed=kind==="next-deployed",denial=kind==="next-denial";
async function listen(server) {server.listen(0,"127.0.0.1");await once(server,"listening");return "http://127.0.0.1:"+server.address().port;}
async function close(server){if(!server?.listening)return;server.closeAllConnections();await new Promise((res,rej)=>server.close(e=>e?rej(e):res()));}
async function port(){
  const s=createServer();const origin=await listen(s);await close(s);return origin;
}
function nodeExec(label,args,env,timeout=150000,privateValues=[]){
  const r=spawnSync(process.execPath,args,{env,encoding:"utf8",timeout,maxBuffer:8*1024*1024});
  // Avoid emitting arbitrary framework stack traces containing fixture credentials.
  console.log(JSON.stringify({label,exit:r.status??r.signal,durationLimitMs:timeout,stdoutLines:r.stdout?.split("\n").length??0,stderrLines:r.stderr?.split("\n").length??0}));
  if(r.status!==0) {
    const msg=(r.stderr??"").split("\n").filter(l=>/Error:|Module not found|Type error:|Failed to compile/i.test(l)).map(l=>sanitizeNextOutput(l,privateValues)).slice(0,8);
    console.error(label,msg.join("\n"));throw Error(label+" failed");
  }
  return r.stdout;
}
async function startFramework(cfg,observeProviderRequests,originProbe=false){
  if(isNext){
    // The CLI-generated route is retained exactly. Only disposable example installation wiring is supplied.
    writeFileSync("rqxp.server.ts",'export { getPay } from "./host.mjs";\n');
    writeFileSync("host.d.mts",'import type {Pay} from "@rooqx-pay/core"; export declare function getPay():Pay;\n');
    writeFileSync("app/layout.tsx",'import type {ReactNode} from "react"; export default function Root({children}:{children:ReactNode}){return <html><body>{children}</body></html>;}\n');
    writeFileSync("app/page.tsx",'export default function Page(){return <main>Synthetic compatibility fixture</main>;}\n');
    if(kind==="next-local"){
      // Test-only route alongside (never replacing) the untouched CLI pay route.
      // No capability, private config, or payment request goes through it.
      mkdirSync("app/api/compat-origin",{recursive:true});
      writeFileSync("app/api/compat-origin/route.ts",'export const runtime = "nodejs"; export function GET(request: Request) { return Response.json({origin: new URL(request.url).origin}); }\n');
    }
    writeFileSync("next.config.mjs",'export default {serverExternalPackages:["@rooqx-pay/core","pg"],experimental:{cpus:1},outputFileTracingRoot:process.cwd()};\n');
    const configFile=join(process.cwd(),".fixture-private.json");writeFileSync(configFile,JSON.stringify(cfg),{mode:0o600});
    const env={...process.env,RQXP043_HOST_CONFIG:configFile,NEXT_TELEMETRY_DISABLED:"1"};
    const next=join(process.cwd(),"node_modules/next/dist/bin/next");
    // Keep the original generated route and real Next production server. The
    // previous startup timeout discarded all evidence, obscuring whether the
    // process exited, the port was unavailable, or the route returned bad status.
    const privateValues=[cfg.runtimeUrl,cfg.merchantUrl,cfg.signing,cfg.checkoutKey,cfg.tempKey,cfg.statusKey,configFile];
    for(const u of [cfg.runtimeUrl,cfg.merchantUrl])privateValues.push(new URL(u).password);
    try {
      // Genuine Next development chooses NODE_ENV=development itself. Genuine
      // built Next production chooses production. Never override either.
      if(kind!=="next-local"&&!existsSync(".next/BUILD_ID"))nodeExec("next-production-build",[next,"build"],env,180000,privateValues);
      const processHandle=await launchReadyNext({executable:process.execPath,args:[next,kind==="next-local"?"dev":"start","--hostname","127.0.0.1","--port",new URL(cfg.transportOrigin).port],env,origin:cfg.transportOrigin,
        privateValues,mode:kind,runtime:process.version,originProbe,timeoutMs:kind==="next-local"?90000:30000});
      return {outcome:processHandle.outcome,observedOrigin:processHandle.observedOrigin,stop:async()=>{try{await processHandle.stop();}finally{rmSync(configFile,{force:true});}}};
    }catch(e){rmSync(configFile,{force:true});throw e;}
  }
  const installed=makePay(cfg),pay=installed.sdk;
  let handler;
  if(kind==="node") handler=pay.nodeHandler();
  else {
    const {Hono}=await import("hono"); const app=new Hono();app.route("/api/pay",pay.honoHandler(new Hono()));
    handler=(req,res)=>{
      // Host bridge sends the original streaming bytes; Hono owns routing, not JSON parsing.
      const rawHeaders=new Headers();for(let i=0;i<req.rawHeaders.length;i+=2)rawHeaders.append(req.rawHeaders[i],req.rawHeaders[i+1]);
      const init={method:req.method,headers:rawHeaders};
      if(req.method!=="GET"&&req.method!=="HEAD"){init.body=Readable.toWeb(req);init.duplex="half";}
      app.fetch(new Request(cfg.origin+req.url,init)).then(async response=>{
        res.statusCode=response.status;response.headers.forEach((v,k)=>res.setHeader(k,v));res.end(Buffer.from(await response.arrayBuffer()));
      },()=>{res.statusCode=503;res.end();});
    };
  }
  const server=createServer(handler);server.listen(Number(new URL(cfg.origin).port),"127.0.0.1");
  try{await once(server,"listening");}catch(e){await installed.close();throw e;}
  return {stop:async()=>{try{await close(server);}finally{await installed.close();}}};
}
await disposable(async(admin,u,db)=>{
  const cfg=await provision(admin,u,db);await capacity(admin,cfg);
  cfg.transportOrigin=await port();
  cfg.origin=deployed?"https://compatibility.example.invalid":cfg.transportOrigin;
  cfg.nextMode=kind;
  cfg.validUntil=new Date(Date.now()+3600000).toISOString();
  const calls=[];let providerRequests=0;
  const authority=createServer(async(req,res)=>{
    if(req.method!=="POST"){res.statusCode=405;res.end();return;}
    providerRequests++;
    let body="";for await(const chunk of req){body+=chunk;if(body.length>4096){res.statusCode=413;res.end();return;}}
    try{
      const request=JSON.parse(body);
      assert.equal(request.projectId,cfg.projectId);assert.equal(request.environment,"test");assert.equal(request.account.accountId,cfg.accountId);
      assert.equal(request.amountMinor,"100");assert.equal(request.currency,"USD");
      assert(!calls.some(x=>x.reference===request.reference),"duplicate provider dispatch");
      calls.push(request);
      const response={remoteSessionId:"cs_test_compat",remoteIntentId:"pi_compat",url:"https://checkout.synthetic.test/session",expiresAt:new Date(Date.now()+120000).toISOString()};
      res.setHeader("content-type","application/json");res.end(JSON.stringify(response));
    }catch{res.statusCode=409;res.end();}
  });
  cfg.syntheticProvider=await listen(authority);
  let installed,host;
  const count=async(table)=>Number((await admin.query(`SELECT count(*) n FROM ${cfg.schema}.${table} WHERE project_id=$1 AND environment='test'`,[cfg.projectId])).rows[0].n);
  // A logical reserved HTTPS origin is configuration data. In this isolated
  // rehearsal every actual request goes only to the assigned loopback socket;
  // do not resolve or contact the reserved host, or follow any redirect.
  function request(url,options={}){
    const logical=new URL(url,cfg.origin);
    assert.equal(logical.origin,cfg.origin);
    const physical=new URL(logical.pathname+logical.search,cfg.transportOrigin);
    const headers=new Headers(options.headers);
    if(deployed||kind==="next-local"){headers.set("host",logical.host);headers.set("x-forwarded-proto",deployed?"https":"http");}
    return fetch(physical,{...options,headers,redirect:"manual",signal:AbortSignal.timeout(15000)});
  }
  try {
    if(denial){
      const before=await databaseFingerprint(admin,cfg.schema);
      host=await startFramework(cfg,()=>providerRequests);
      assert.equal(host.outcome,"strict-denial");
      await host.stop();host=undefined;
      const after=await databaseFingerprint(admin,cfg.schema);
      assert.deepEqual(after,before,"original denied Next startup must not mutate any fixture table");
      assert.equal(providerRequests,0);
      console.log(JSON.stringify({framework:kind,runtime:process.version,posture:"production/local/test/synthetic",strictProductionDenial:true,
        observedSends:providerRequests,unchangedTables:Object.keys(before).length}));
      return;
    }
    if(kind==="next-local"){
      // Next dev can canonicalize its Request.url hostname differently from the
      // physical socket. Establish the SDK's exact trusted local app origin
      // before issuing checkout, and keep it immutable throughout the flow.
      const before=await databaseFingerprint(admin,cfg.schema);
      host=await startFramework(cfg,()=>providerRequests,true);
      assert.equal(host.outcome,"origin-probed");
      cfg.origin=host.observedOrigin;
      await host.stop();host=undefined;
      assert.deepEqual(await databaseFingerprint(admin,cfg.schema),before);
      assert.equal(providerRequests,0);
    }
    installed=makePay(cfg,fixturePosture(cfg));
    const order={reference:id(),revision:1},input={customerId:cfg.customerId,order,mode:"payment",amountMinor:100,currency:"USD",successUrl:cfg.origin+"/ok",cancelUrl:cfg.origin+"/cancel",idempotencyKey:id(),presentation:"hosted_page",features:["download"]};
    const approved={...input,approvedAmountMinor:"100",approvedCurrency:"USD",terms:{quoteVersion:1,features:["download"]},approvedProvider:{provider:"stripe",accountId:cfg.accountId,merchantRef:cfg.merchantRef},commandKey:input.idempotencyKey};
    await installed.host.query("INSERT INTO compat_merchant.approvals VALUES($1,$2)",[order.reference,JSON.stringify(approved)]);
    await assert.rejects(installed.sdk.checkout.create({...input,amountMinor:101}));
    const a=await installed.sdk.checkout.create(input),b=await installed.sdk.checkout.create(input);
    assert.equal(a.sessionId,b.sessionId);assert.equal(await count("checkout_sessions"),1);
    assert.equal(await count("payments"),0,"no dispatch candidate before protected checkout start");
    const restoreInput={customerId:cfg.customerId,units:7,reason:"bonus",idempotencyKey:id()};
    await installed.host.query("INSERT INTO compat_merchant.approvals VALUES($1,$2)",["credit:"+restoreInput.idempotencyKey,JSON.stringify(restoreInput)]);
    const granted=await installed.sdk.credits.grant(restoreInput);
    // Simulate loss of the post-commit application task. No result is given to a merchant recipient.
    await installed.close();installed=undefined;
    const preFramework=await databaseFingerprint(admin,cfg.schema);
    host=await startFramework(cfg,()=>providerRequests);
    if(isNext)assert.equal(host.outcome,"ready");
    if(kind==="next-local"){
      const response=await request(cfg.origin+"/api/compat-origin");
      assert.equal(response.status,200);const receipt=await response.json();
      assert.equal(receipt.origin,cfg.origin,"actual Next Request.url must match fixed SDK origin");
      console.log(JSON.stringify({fixture:"next-origin-verified",originMatchesConfigured:true,logicalOrigin:cfg.origin,transportOrigin:cfg.transportOrigin}));
    }
    if(deployed)assert.deepEqual(await databaseFingerprint(admin,cfg.schema),preFramework,"deployed binding denial and readiness must not mutate fixture tables");
    const expected={...cfg,sessionId:a.sessionId,orderReference:order.reference,amountMinor:"100",currency:"USD"};
    let reference;
    if(deployed){
      const page=await request(a.checkoutUrl);
      assert.equal(page.status,503);assert.equal(await page.text(),"");assert.equal(page.headers.get("location"),null);
      assert.equal(page.headers.get("cache-control"),"private, no-store");
      const post=()=>request(a.checkoutUrl+"/start",{method:"POST",headers:{origin:cfg.origin,"content-type":"application/x-www-form-urlencoded"},body:"proof=not-authorized"});
      const firstPost=await post(),secondPost=await post();
      for(const response of [firstPost,secondPost]){
        assert.equal(response.status,503);assert.equal(await response.text(),"");assert.equal(response.headers.get("location"),null);
      }
      console.log(JSON.stringify({fixture:"deployed-positive-start-probe",framework:kind,runtime:process.version,
        posture:"deployed/test",presentationStatus:page.status,startStatus:firstPost.status,retryStatus:secondPost.status,
        providerSends:providerRequests}));
      assert.equal((await request(a.checkoutUrl,{method:"POST"})).status,405);
      assert.equal(providerRequests,0);assert.equal(await count("provider_transactions"),0);
      assert.deepEqual(await databaseFingerprint(admin,cfg.schema),preFramework,"unavailable presentation may not mutate");
      // A local uncorrelated, authenticated fixture delivery supplies lookup
      // evidence only. There was no provider dispatch and no attempt identity.
      reference="rqx-pay-"+randomBytes(16).toString("hex");
      console.log(JSON.stringify({framework:kind,runtime:process.version,posture:"deployed/test",logicalOrigin:"reserved HTTPS origin",transport:"isolated loopback HTTP to actual Next Node",presentation503:true,providerSends:providerRequests}));
    }else{
      const page=await request(a.checkoutUrl);assert.equal(page.status,200);assert(page.headers.get("content-security-policy").includes("script-src 'none'"));
      const html=await page.text(),form=html.match(/name="proof" value="([^"]+)"/);assert(form,"expected protected checkout form");
      const start=a.checkoutUrl+"/start",post=()=>request(start,{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded","origin":cfg.origin},body:"proof="+form[1]});
      const first=await post();assert.equal(first.status,303);assert.equal(first.headers.get("location"),"https://checkout.synthetic.test/session");
      const retry=await post();assert.equal(retry.status,303);assert.equal(retry.headers.get("location"),first.headers.get("location"));assert.equal(calls.length,1);assert.equal(providerRequests,1);
      assert.equal(await count("provider_transactions"),1);
      reference=calls[0].reference;
    }
    expected.reference=reference;
    const beforeHint=await checkoutEvidence(admin,cfg.schema);
    const oracle=deployed?assertPreparedCheckout:assertUnsettledCheckout;
    oracle(beforeHint,expected);
    const t=Math.floor(Date.now()/1000),body=JSON.stringify({id:"evt_compat_synthetic",object:"event",created:t,livemode:false,api_version:"2025-03-31.basil",type:"checkout.session.completed",data:{object:{id:"cs_test_compat",object:"checkout.session",created:t,livemode:false,mode:"payment",currency:"usd",amount_total:100,client_reference_id:reference,metadata:{reference,operation_id:"op_payment"},status:"complete",payment_status:"paid",payment_intent:null,subscription:null,invoice:null,customer:null,url:null}}});
    const sig="t="+t+",v1="+createHmac("sha256",cfg.signing).update(t+"."+body).digest("hex");
    const deliver=(raw)=>request(cfg.origin+"/api/pay/webhooks/stripe",{method:"POST",body:raw,headers:{"stripe-signature":sig,"content-type":"application/json"}});
    assert.equal((await deliver(body+" ")).status,401);
    assert.equal((await deliver("x".repeat(1048577))).status,413);
    assert.equal(await count("webhook_events"),0);
    assert.equal((await deliver(body)).status,200);assert.equal(await count("webhook_events"),1);
    const inbox=async()=>(await admin.query(`SELECT id,project_id,environment,account_id,event_id,resource_ref,kind,payload_digest,state,envelope FROM ${cfg.schema}.webhook_events`)).rows;
    const durable=await inbox();assert.equal(durable.length,1);
    const hint=durable[0];
    assert.equal(hint.project_id,cfg.projectId);assert.equal(hint.environment,"test");assert.equal(hint.account_id,cfg.accountId);
    assert.equal(hint.event_id,"evt_compat_synthetic");assert.equal(hint.resource_ref,reference);assert.equal(hint.kind,"payment");
    assert.equal(hint.payload_digest,createHash("sha256").update(body).digest("hex"));assert.equal(hint.state,"pending");
    assert.equal(hint.envelope.hints.length,1);assert.equal(hint.envelope.hints[0].source,"verified_webhook");
    assert.equal(hint.envelope.hints[0].reference,reference);
    // No post-response task ran. Stop the framework process and restart before replay.
    await host.stop();host=undefined;host=await startFramework(cfg,()=>providerRequests);
    assert.equal((await deliver(body)).status,200);assert.equal(await count("webhook_events"),1);
    assert.deepEqual(await inbox(),durable,"same durable inbox identity after host restart/replay");
    await host.stop();host=undefined;
    installed=makePay(cfg,fixturePosture(cfg));
    if(deployed){
      const before=await databaseFingerprint(admin,cfg.schema);
      await assert.rejects(installed.sdk.checkout.presentation(new URL(a.checkoutUrl).pathname.split("/").at(-1)),{code:"UNSUPPORTED_CAPABILITY"});
      await assert.rejects(installed.sdk.checkout.create({...input,presentation:"redirect"}),{code:"UNSUPPORTED_CAPABILITY"});
      assert.deepEqual(await databaseFingerprint(admin,cfg.schema),before,"SDK unavailable capability may not mutate");
    }
    assert.deepEqual(await installed.sdk.credits.grant(restoreInput),granted);
    assert.equal((await installed.sdk.credits.getBalance(cfg.customerId)).available,7);
    const history=await installed.sdk.credits.getHistory({customerId:cfg.customerId});assert.equal(history.items.filter(x=>x.groupId===granted.groupId).length,1);
    const lookup={customerId:cfg.customerId,sessionId:a.sessionId,orderReference:order.reference,orderRevision:1};
    const session=await installed.sdk.checkout.getSession(lookup);
    assert.equal(session.state,"pending");assert.equal(session.receipt,null);
    assert.equal(await count("purchase_receipts"),0);assert.equal(await count("entitlement_grants"),0);
    // claimCheckout creates a pending payment candidate before any provider send.
    // The signed hint/replay cannot turn that durable intent into recognized money.
    const afterHint=await checkoutEvidence(admin,cfg.schema);
    oracle(afterHint,expected);
    assert.deepEqual(afterHint,beforeHint,"the signed hint and restart must leave the exact payment/route/attempt unchanged");
    assert.equal(providerRequests,deployed?0:1);
    console.log(JSON.stringify({framework:kind,runtime:process.version,posture:deployed?"deployed/test":"local/test",
      checkoutSessions:1,providerSends:providerRequests,rawWebhookInbox:1,tamperedRejected:true,oversizedRejected:true,hostRestart:true,localCredits:7,localCreditEffects:1,
      paymentCandidates:deployed?0:1,paymentStatus:deployed?"not-created":"pending",approvedMinor:"100",currency:"USD",sameCandidateAfterHint:true,
      ...afterHint.effects,paymentSettlement:"unqualified; no RecoveryBinding",...(deployed?{supportedPreparation:true,unavailablePresentationDenied:true,productionPositiveStart:"unresolved"}:{})}));
  }finally{
    try{await host?.stop();}finally{try{await installed?.close();}finally{await close(authority);}}
    const deadline=Date.now()+6000;
    const count=async()=>(await admin.query("SELECT count(*)::int n FROM pg_stat_activity WHERE application_name LIKE 'rqxp043-%'")).rows[0].n;
    while(await count()&&Date.now()<deadline)await wait(40);
    assert.equal(await count(),0,"host pools remain after cleanup");
    console.log(JSON.stringify({cleanup:"host",remainingSessions:0}));
  }
});
