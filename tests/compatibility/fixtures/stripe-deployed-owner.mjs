import assert from "node:assert/strict";
import { readFileSync,writeFileSync,existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { startInstalledOperationsHost } from "@rooqx-pay/core/operations";
import { bridgeLoopbackResponse,requireIsolation } from "./stripe-offline-authority.mjs";
const cfg=JSON.parse(readFileSync(process.argv[2],"utf8"));
requireIsolation(cfg.parentNamespace);
const native=globalThis.fetch;
// Test-only interception at the actual SQLite statement boundary. First
// business append has returned before the attempt append starts. Process
// death rolls back the second SQLite transaction; no product hook required.
if(cfg.journalCrashMarker&&!existsSync(cfg.journalCrashMarker)){
  const tmp=new DatabaseSync(":memory:");const proto=Object.getPrototypeOf(tmp.prepare("SELECT 1"));
  const run=proto.run;tmp.close();
  proto.run=function(...args){
    if(this.sourceSQL.startsWith("INSERT INTO events(")&&args[1]==="checkout.send"){
      writeFileSync(cfg.journalCrashMarker,"before-attempt-journal-write",{mode:0o600,flag:"wx"});
      process.exit(73);
    }
    return Reflect.apply(run,this,args);
  };
}

// The actual shared client constructs the pinned logical API request. This
// test-only bridge physically reaches only the independent isolated authority.
globalThis.fetch=async(input,init)=>{
  const u=new URL(input);
  if(u.origin!=="https://api.stripe.com"||!(u.pathname==="/v1/checkout/sessions"||u.pathname.startsWith("/v1/checkout/sessions/")||u.pathname.startsWith("/v1/payment_intents/"))||init.redirect!=="error")throw Error("outbound denied");
  const physical=new URL(u.pathname+u.search,cfg.remoteOrigin);
  if(cfg.preSendCrashMarker&&init.method==="POST"&&!existsSync(cfg.preSendCrashMarker)){
    writeFileSync(cfg.preSendCrashMarker,"before-provider-transport",{mode:0o600,flag:"wx"});
    process.exit(74);
  }

  const result=await bridgeLoopbackResponse(await native(physical,{...init,redirect:"error"}),physical);
  // Test-only crash AFTER actual provider HTTP response was independently
  // received and validated; before the adapter can save the local response.
  // Marker is durable across this isolated fixture owner's process restart.
  if(cfg.staleReadMarker&&init.method==="GET"&&!existsSync(cfg.staleReadMarker)){
    // Actual independent pending HTTP response, held before adapter returns.
    // Fixture root simulates elapsed leases in its disposable database, then
    // observes a newer qualified capture before releasing this stale result.
    const bytes=await result.arrayBuffer();assert.equal(result.status,200);
    const pending=JSON.parse(Buffer.from(bytes).toString());
    assert.equal(pending.payment_status,"unpaid");
    writeFileSync(cfg.staleReadMarker,"actual-pending-read-held",{mode:0o600,flag:"wx"});
    const end=Date.now()+14000;
    while(!existsSync(cfg.staleReadMarker+".release")&&Date.now()<end)await wait(10);
    assert(existsSync(cfg.staleReadMarker+".release"));assert(!init.signal?.aborted);
    writeFileSync(cfg.staleReadMarker+".released","stale-response-returned-before-deadline",{mode:0o600,flag:"wx"});
    return new Response(bytes,{status:result.status,statusText:result.statusText,headers:result.headers});
  }
  if(cfg.cancelAfterDispatchMarker&&init.method==="POST"&&!existsSync(cfg.cancelAfterDispatchMarker)){
    const bytes=await result.arrayBuffer();assert.equal(result.status,200);assert.match(JSON.parse(Buffer.from(bytes).toString()).id,/^cs_test_/);
    writeFileSync(cfg.cancelAfterDispatchMarker,"accepted-provider-response-held",{mode:0o600,flag:"wx"});
    const end=Date.now()+5000;
    while(!existsSync(cfg.cancelAfterDispatchMarker+".release")&&Date.now()<end)await wait(10);
    assert(existsSync(cfg.cancelAfterDispatchMarker+".release"));
    return new Response(bytes,{status:result.status,statusText:result.statusText,headers:result.headers});
  }
  if(cfg.responseLossMarker&&init.method==="POST"&&!existsSync(cfg.responseLossMarker)){
    const bytes=await result.arrayBuffer();assert.equal(result.status,200);assert(bytes.byteLength>0&&bytes.byteLength<16384);assert.match(JSON.parse(Buffer.from(bytes).toString()).id,/^cs_test_/);
    writeFileSync(cfg.responseLossMarker,"provider-response-received",{mode:0o600,flag:"wx"});
    process.exit(72);
  }
  if(cfg.witnessResponseMarker&&init.method==="POST"&&!existsSync(cfg.witnessResponseMarker)){
    const bytes=await result.arrayBuffer();assert.equal(result.status,200);assert(bytes.byteLength>0&&bytes.byteLength<16384);
    assert.match(JSON.parse(Buffer.from(bytes).toString()).id,/^cs_test_/);
    const observed=JSON.parse(readFileSync(cfg.restoreWitness,"utf8"));
    assert.equal(observed.restoreEpoch,1);
    // Signal only. Independent root fixture provisioner advances the
    // external witness while this accepted response is held.
    writeFileSync(cfg.witnessResponseMarker,"accepted-response-held",{mode:0o600,flag:"wx"});
    const deadline=Date.now()+5000;
    while(Date.now()<deadline&&JSON.parse(readFileSync(cfg.restoreWitness,"utf8")).restoreEpoch===1)await wait(10);
    assert.equal(JSON.parse(readFileSync(cfg.restoreWitness,"utf8")).restoreEpoch,2);
    return new Response(bytes,{status:result.status,statusText:result.statusText,headers:result.headers});
  }
  return result;
};
const recipient=new DatabaseSync(cfg.recipient);recipient.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS deliveries (deliveryKey TEXT PRIMARY KEY, request TEXT NOT NULL)");
const certFile=name=>readFileSync(cfg.certDir+"/"+name);
const host=await startInstalledOperationsHost({socket:cfg.socket,version:cfg.version,ca:certFile("ca.pem"),cert:certFile("server.pem"),key:certFile("server.key")},{kind:"checkout-offline-v1",access:cfg.access},cfg.paths,{
  catalog:cfg.catalog,projectId:cfg.projectId,installationId:cfg.installationId,readinessNonce:cfg.readinessNonce,appOrigin:cfg.origin,allowedDestinations:["/ok","/cancel"],
  checkoutSigningKey:Buffer.from(cfg.checkoutKey,"hex"),tempDataEncryptionKey:Buffer.from(cfg.tempKey,"hex"),apiSecretFile:cfg.apiFile,signingSecretFile:cfg.signFile,
  attest:async grant=>{
    const witness=JSON.parse(readFileSync(cfg.restoreWitness,"utf8"));
    assert.equal(grant.binding,witness.binding);assert.equal(grant.restoreEpoch,witness.restoreEpoch);
    return witness;
  },
  privacy:{...cfg.privacy,verify:async()=>{throw Error("no rights approval");},deliver:async()=>{throw Error("no rights request");}},
  recipient:async d=>{
    assert.equal(d.projectId,cfg.projectId);assert.equal(d.environment,"test");assert.equal(d.destination,"sdk");
    // Review notices are distinct non-financial effects; never mistake them for receipt delivery.
    if(!d.receiptId)assert.equal(d.envelope.kind,"onPaymentQuarantined");
    const json=JSON.stringify({deliveryKey:d.deliveryKey,receiptId:d.receiptId,projectId:d.projectId,environment:d.environment,destination:d.destination});
    const old=recipient.prepare("SELECT request FROM deliveries WHERE deliveryKey=?").get(d.deliveryKey);
    if(old)assert.equal(old.request,json);else recipient.prepare("INSERT INTO deliveries VALUES(?,?)").run(d.deliveryKey,json);
  }
});
console.log(JSON.stringify({fixture:"checkout-owner-ready",runtime:process.version,ownerUid:process.getuid(),network:"loopback-only"}));
let closed=false;
async function close(){if(closed)return;closed=true;try{await host.close();}finally{recipient.close();globalThis.fetch=native;}}
process.once("SIGTERM",()=>void close().then(()=>process.exit(0),()=>process.exit(1)));
process.once("SIGINT",()=>void close().then(()=>process.exit(0),()=>process.exit(1)));
