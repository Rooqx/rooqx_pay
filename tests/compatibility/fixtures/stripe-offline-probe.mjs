// Run with a real installed/built @rooqx-pay/core/stripe inside an OS-isolated
// disposable namespace; never part of the shipped SDK or a production host.
import assert from "node:assert/strict";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { stripe,stripeRequestDigest } from "@rooqx-pay/core/stripe";
import { fixture,requireIsolation,bridgeLoopbackResponse } from "./stripe-offline-authority.mjs";
const parent=process.argv[2];const isolated=requireIsolation(parent);
const root=mkdtempSync(join(tmpdir(),"rqxp043-stripe-probe-"));
const scope={provider:"stripe",merchantRef:"acct_offline_fixture",environment:"test",apiVersion:fixture.version};
const amount={kind:"canonical_money",amountMinor:100n,currency:"USD"};
const start={...scope,operation:"initializeCheckout",reference:fixture.reference,operationId:fixture.operationId,providerRequestKey:fixture.key,region:"US",method:"card",amount};
const terms={successUrl:"https://merchant.invalid/ok",cancelUrl:"https://merchant.invalid/cancel",productName:"Synthetic order",customerId:fixture.customer};
const caps=[{operation:"initializeCheckout",endpoints:[{method:"POST",path:"/v1/checkout/sessions"}]},{operation:"verifyPayment",endpoints:[{method:"GET",path:"/v1/checkout/sessions/:id"}]}]
  .map(c=>({...c,region:"US",method:"card",currency:"USD",minMinor:1n,maxMinor:1000n,apiVersion:scope.apiVersion}));
async function childAuthority(file,parent){
  const child=fork(fileURLToPath(new URL("./stripe-offline-authority.mjs",import.meta.url)),[file,parent],{
    env:{...process.env,RQXP043_AUTHORITY_CHILD:"1"},stdio:["ignore","ignore","inherit","ipc"]
  });
  let seq=0;
  const wait=predicate=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(Error("authority deadline")),10000);
    const onMessage=m=>{if(predicate(m))finish(null,m);};
    const onExit=()=>finish(Error("authority exited"));
    function finish(error,value){clearTimeout(timer);child.off("message",onMessage);child.off("exit",onExit);if(error)reject(error);else resolve(value);}
    child.on("message",onMessage);child.once("exit",onExit);
  });
  const command=async(command)=>{
    const id=++seq,pending=wait(m=>m.id===id);child.send({id,command});
    const response=await pending;assert(!response.error,"authority command rejected");return response;
  };
  try{
    const ready=await wait(m=>m.type==="ready");
    return {origin:ready.origin,dropNextAck:()=>command("drop"),capture:()=>command("capture"),counts:async()=>(await command("counts")).counts,
      close:async()=>{try{const exit=once(child,"exit");await command("close");await exit;}finally{if(child.exitCode===null)child.kill();}}};
  }catch(e){child.kill();throw e;}
}

const native=globalThis.fetch;let a,requests=0,denied=0;
try{
  a=await childAuthority(join(root,"remote.sqlite"),parent);
  globalThis.fetch=async(input,init)=>{
    const u=new URL(input);
    if(u.origin!=="https://api.stripe.com"||!["/v1/checkout/sessions","/v1/checkout/sessions/"+fixture.session].includes(u.pathname)||init.redirect!=="error"){denied++;throw Error("unexpected outbound denied");}
    requests++;
    const physical=new URL(u.pathname+u.search,a.origin);
    return bridgeLoopbackResponse(await native(physical,{...init,redirect:"error"}),physical);
  };
  await assert.rejects(globalThis.fetch("https://example.invalid/"),/unexpected outbound denied/);
  const exact={...start,requestDigest:stripeRequestDigest(start,terms)};
  const adapter=firstDispatch=>stripe({scope,capabilities:caps,credential:{scope,readSecret:()=>"sk_test_offline_fixture"},
    webhookVersion:fixture.version,readWebhookSecret:()=>"fixture-signing",authorize:request=>({request,terms,firstDispatch,deadlineMs:Date.now()+10000})});
  // Remote commits before response disappears. The actual adapter reports uncertainty.
  await a.dropNextAck();await assert.rejects(adapter(true).initializeCheckout(exact));
  assert.equal((await a.counts()).requests,1);
  await a.close();a=undefined;a=await childAuthority(join(root,"remote.sqlite"),parent);
  await assert.rejects(adapter(false).initializeCheckout(exact));
  assert.equal((await a.counts()).requests,1);
  // No reference-only Stripe lookup, even in this emulator.
  const read={...scope,operation:"verifyPayment",reference:fixture.reference,operationId:fixture.operationId,region:"US",method:"card",amount};
  await assert.rejects(adapter(false).verifyPayment(read));
  assert.equal((await a.counts()).reads,0);
  const pending=await adapter(false).verifyPayment({...read,resourceId:fixture.session});
  assert.equal(pending.observations[0].source,"api_read");assert.equal(pending.observations[0].outcome,"pending");
  assert.equal((await a.counts()).captured,0);assert.equal((await a.counts()).reads,1);
  // Synthetic capture is a separate authority-owned transition. A mere GET
  // never manufactures captured money. Restart before reading the durable state.
  await a.capture();await a.close();a=undefined;a=await childAuthority(join(root,"remote.sqlite"),parent);
  assert.equal((await a.counts()).captured,1);assert.equal((await a.counts()).capture_id,fixture.charge);
  const fact=await adapter(false).verifyPayment({...read,resourceId:fixture.session});
  assert.equal(fact.observations[0].source,"api_read");assert.equal(fact.observations[0].outcome,"verified_success");
  assert.equal(fact.observations[0].ids.charge,fixture.charge);
  assert.equal(fact.observations[0].amount.amountMinor,100n);
  assert.equal((await a.counts()).requests,1);assert.equal((await a.counts()).reads,2);
  console.log(JSON.stringify({scope:"isolated internal adapter evidence only; not installed checkout/settlement",runtime:process.version,isolated,requests,denied,providerMutations:(await a.counts()).requests,providerReads:(await a.counts()).reads,lossBeforeReply:true,referenceOnlyDenied:true,firstReadPending:true,independentCapturePersisted:true,independentSyntheticRead:true}));
}finally{globalThis.fetch=native;try{await a?.close();}finally{rmSync(root,{recursive:true,force:true});}}
