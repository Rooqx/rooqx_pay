import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { fixtureStore,peer,testDirectory,clean } from "../operations-support-fixture.mjs";
const hook=registerHooks({resolve(s,c,next){if(s.startsWith(".")&&!/\.[a-z]+$/i.test(s)&&c.parentURL?.includes("/packages/core/src/"))return next(s+".ts",c);return next(s,c);}});
const {OperationsAuthorityStore}=await import("../../../src/infra/database/operations-authority.ts");
const {createAuthenticatedHandler}=await import("../../../src/interfaces/operations/authenticated-handler.ts");
const {parseIntent}=await import("../../../src/infra/database/operations-protocol.ts");
hook.deregister();
const scope={projectId:"01912345-6789-7abc-8def-0123456789ab",installationId:"fixture",readinessNonce:"01912345-6789-7abc-8def-0123456789ad"};
test("existing roles never grant checkout; separately approved first send survives restart and revocation",async()=>{
  const oldDir=testDirectory(),newDir=testDirectory();let old,store;
  try{
    old=await OperationsAuthorityStore.open(fixtureStore(oldDir));const grant=old.current(peer);assert(grant);
    assert.equal(old.same(grant,"checkout:start"),false);assert.equal(old.admit(grant,"checkout.start","fixture-1"),false);
    const paths=fixtureStore(newDir,peer,["checkout:start","checkout:present","checkout:reconcile","checkout:webhook"]);
    store=await OperationsAuthorityStore.open(paths);const allowed=store.current(peer);assert(allowed);
    assert.equal(store.current("BB:".repeat(31)+"BB"),null);
    assert.equal(store.admit(allowed,"checkout.start","fixture-2"),true);
    assert.equal(store.append(allowed,"checkout:start","checkout.send","attempt-scope","a".repeat(64)),true);
    store.close();store=await OperationsAuthorityStore.open(paths);
    const restored=store.current(peer);assert(restored);
    assert.equal(store.append(restored,"checkout:start","checkout.send","attempt-scope","a".repeat(64)),false);
    assert.equal(store.value(restored,"checkout:reconcile","checkout.send","attempt-scope"),"a".repeat(64));
    assert.equal(store.value(restored,"checkout:reconcile","checkout.send","other-attempt"),null);
    const control=new DatabaseSync(paths.control);try{control.exec("UPDATE operators SET enabled=0; UPDATE control SET authority_version=2");}finally{control.close();}
    assert.equal(store.current(peer),null);assert.equal(store.same(restored,"checkout:start"),false);
  }finally{old?.close();store?.close();clean(oldDir);clean(newDir);}
});
test("strict raw webhook frame admits only canonical bounded body and scoped identity",()=>{
  const exact={action:"checkout.webhook",...scope,body:Buffer.from("{}").toString("base64"),signature:"t=1,v1=fixture"};
  assert(parseIntent(exact));
  for(const bad of [{...exact,body:"a"},{...exact,body:Buffer.alloc(1_048_577).toString("base64")},{...exact,signature:"bad\nheader"},{...exact,extra:true},{...exact,readinessNonce:"wrong"}])assert.equal(parseIntent(bad),null);
});

test("authenticated checkout start requires every independently granted owner capability",async()=>{
  const root=testDirectory();let store,calls=0;
  try{
    const paths=fixtureStore(root,peer,["checkout:start","checkout:present","checkout:reconcile","checkout:webhook"]);
    store=await OperationsAuthorityStore.open(paths);
    const handler=createAuthenticatedHandler(store,async()=>{calls++;return {status:"ok",checkoutStart:{state:"pending"}};});
    const intent=parseIntent({action:"checkout.start",...scope,token:"a".repeat(43),presentation:"redirect"});
    assert.deepEqual(await handler(peer,{protocol:"rqxp-installed/1",version:"0.0.0",id:"fixture-denied",intent},new AbortController().signal),{status:"denied"});
    assert.equal(calls,0);
  }finally{store?.close();clean(root);}
});

test("checkout webhook admission remains bounded after owner restart",async()=>{
  const root=testDirectory();let store;const original=Date.now;
  try{
    const paths=fixtureStore(root,peer,["checkout:webhook"]);store=await OperationsAuthorityStore.open(paths);
    const now=original();Date.now=()=>now;
    for(let i=0;i<32;i++)assert.equal(store.admitCheckoutWebhook(store.current(peer)),true);
    assert.equal(store.admitCheckoutWebhook(store.current(peer)),false);
    store.close();store=await OperationsAuthorityStore.open(paths);
    assert.equal(store.admitCheckoutWebhook(store.current(peer)),false);
    Date.now=()=>now+60000;assert.equal(store.admitCheckoutWebhook(store.current(peer)),true);
  }finally{Date.now=original;store?.close();clean(root);}
});

test("checkout business reservation survives account and epoch replacement; legacy ambiguous evidence blocks new sends",async()=>{
  const root=testDirectory(),oldRoot=testDirectory();let store,legacy;
  const wire="b".repeat(64),attempt="01912345-6789-7abc-8def-0123456789af",otherAttempt="01912345-6789-7abc-8def-0123456789ae";
  try{
    const paths=fixtureStore(root,peer,["checkout:start","checkout:reconcile"]),oldPaths=fixtureStore(oldRoot,peer,["checkout:start","checkout:reconcile"]);
    store=await OperationsAuthorityStore.open(paths);const a=store.current(peer);assert(a);
    assert.equal(store.reserveCheckoutOrder(a,"same-business",attempt,wire),true);
    assert.equal(store.reserveCheckoutOrder(a,"same-business",otherAttempt,wire),false);
    assert.equal(store.hasCheckoutOrder(a,"checkout:reconcile","same-business",attempt,wire),true);
    store.close();store=undefined;
    const c=new DatabaseSync(paths.control);try{c.prepare("UPDATE operators SET account_id=?").run(otherAttempt);c.exec("UPDATE control SET authority_version=2,restore_epoch=2");}finally{c.close();}
    store=await OperationsAuthorityStore.open(paths);const b=store.current(peer);assert(b);assert.notEqual(a.accountId,b.accountId);
    assert.equal(store.reserveCheckoutOrder(b,"same-business",otherAttempt,wire),false);
    assert.equal(store.hasCheckoutOrder(b,"checkout:reconcile","same-business",attempt,wire),false);
    assert.equal(store.reserveCheckoutOrder(b,"unrelated-business",otherAttempt,wire),true);
    legacy=await OperationsAuthorityStore.open(oldPaths);const old=legacy.current(peer);assert(old);
    const {createHash}=await import("node:crypto");
    const key=createHash("sha256").update(JSON.stringify([old.projectId,old.accountId,"old-business"])).digest("hex");
    assert.equal(legacy.append(old,"checkout:start","checkout.order-send",key,JSON.stringify([attempt,wire])),true);
    assert.equal(legacy.hasCheckoutOrder(old,"checkout:reconcile","old-business",attempt,wire),true);
    assert.equal(legacy.reserveCheckoutOrder(old,"another-business",otherAttempt,wire),false);
  }finally{store?.close();legacy?.close();clean(root);clean(oldRoot);}
});

test("readiness does not authorize preparation without independently granted recovery and delivery authority",async()=>{
  const root=testDirectory();let store,calls=0;
  try{
    const paths=fixtureStore(root,peer,["checkout:ready","checkout:start","checkout:present","checkout:webhook"]);
    store=await OperationsAuthorityStore.open(paths);
    const handler=createAuthenticatedHandler(store,async()=>{calls++;return {status:"ok"};});
    const intent=parseIntent({action:"checkout.ready",...scope});assert(intent);
    assert.deepEqual(await handler(peer,{protocol:"rqxp-installed/1",version:"0.0.0",id:"fixture-missing-recovery",intent},new AbortController().signal),{status:"denied"});
    assert.equal(calls,0);
  }finally{store?.close();clean(root);}
});
