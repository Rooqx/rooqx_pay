import {test} from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {readFileSync,writeFileSync,mkdirSync} from "node:fs";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fixtureStore,certificates,testDirectory,clean,peer} from "./operations-support-fixture.mjs";
const hook=registerHooks({resolve(s,c,next){if(s.startsWith(".")&&!/\.[a-z]+$/i.test(s)&&c.parentURL?.includes("/packages/core/src/"))return next(s+".ts",c);return next(s,c);}});
const {OperationsAuthorityStore}=await import("../../src/infra/database/operations-authority.ts");
const {startOperationsTransport,callInstalledOperations}=await import("../../src/interfaces/operations/local-transport.ts");
const {checkNames}=await import("../../src/infra/database/operations-protocol.ts");
hook.deregister();
test("separate durable store survives restart and refuses replay and old restored journal",async()=>{
  const root=testDirectory(),paths=fixtureStore(root);let store;
  try{
    const old=readFileSync(paths.journal);
    store=await OperationsAuthorityStore.open(paths);const grant=store.current(peer);assert.ok(grant);
    assert.equal(store.admit(grant,"doctor","request-fixture"),true);
    assert.equal(store.admit(grant,"doctor","request-fixture"),false);
    assert.equal(store.append(grant,"vault:rotate","nonce","key/nonce","burned"),true);
    store.close();store=await OperationsAuthorityStore.open(paths);
    assert.equal(store.admit(store.current(peer),"doctor","request-fixture"),false);
    assert.equal(store.append(store.current(peer),"vault:rotate","nonce","key/nonce","burned"),false);
    store.close();store=null;writeFileSync(paths.journal,old);
    await assert.rejects(OperationsAuthorityStore.open(paths));
  }finally{store?.close();clean(root);}
});
test("same-version authority modification and restored lower version fail; committed admin fence is exclusive",async()=>{
  const root=testDirectory(),paths=fixtureStore(root);let store;
  try{
    const old=readFileSync(paths.control);
    store=await OperationsAuthorityStore.open(paths);const grant=store.current(peer);assert.ok(grant);
    await store.fence(grant,"vault:rotate",async()=>{
      const admin=new DatabaseSync(paths.control);
      try{assert.throws(()=>admin.exec("UPDATE control SET authority_version=2"),/locked/);}finally{admin.close();}
      return true;
    });
    let admin=new DatabaseSync(paths.control);
    admin.exec("UPDATE control SET authority_version=2");admin.close();
    const next=store.current(peer);assert.equal(next.authorityVersion,2);assert.equal(store.admit(next,"doctor","new-request"),true);
    admin=new DatabaseSync(paths.control);admin.exec("UPDATE operators SET enabled=0");admin.close();
    assert.equal(store.current(peer),null);
    store.close();store=null;writeFileSync(paths.control,old);
    await assert.rejects(OperationsAuthorityStore.open(paths));
  }finally{store?.close();clean(root);}
});
test("real mTLS Unix socket authenticates both endpoints, rejects unprovisioned cert and unsafe pin",async()=>{
  const root=testDirectory(),cert=certificates(root),paths=fixtureStore(root,cert.peer),dir=join(root,"socket");
  mkdirSync(dir,{mode:0o700});let store,host;let calls=0;
  try{
    store=await OperationsAuthorityStore.open(paths);const endpoint={socket:join(dir,"ops.sock"),version:"0.0.0"};
    host=await startOperationsTransport({...endpoint,...cert.server},async(fp,req)=>{
      const g=store.current(fp);if(!g||!store.admit(g,req.intent.action,req.id))return {status:"denied"};
      calls++;return {status:"ok",checks:checkNames.map(check=>({check,status:"pass"}))};
    });
    const signal=new AbortController().signal;
    const result=await callInstalledOperations({...endpoint,...cert.client,serverPin:cert.serverPin},{action:"doctor"},signal);
    assert.equal(result.status,"ok");assert.equal(result.checks.length,checkNames.length);assert.equal(calls,1);
    assert.deepEqual(await callInstalledOperations({...endpoint,...cert.other,serverPin:cert.serverPin},{action:"doctor"},signal),{status:"denied"});
    assert.deepEqual(await callInstalledOperations({...endpoint,...cert.client,serverPin:peer},{action:"doctor"},signal),{status:"unavailable"});
    assert.equal(calls,1);
  }finally{await host?.close();store?.close();clean(root);}
});

const hook2=registerHooks({resolve(s,c,next){if(s.startsWith(".")&&!/\.[a-z]+$/i.test(s)&&c.parentURL?.includes("/packages/core/src/"))return next(s+".ts",c);return next(s,c);}});
const {createAuthenticatedHandler}=await import("../../src/interfaces/operations/authenticated-handler.ts");
const {parseRequest,parsePayload,protocol}=await import("../../src/infra/database/operations-protocol.ts");
hook2.deregister();
const request=(id,intent)=>parseRequest({id,protocol,version:"0.0.0",intent},"0.0.0");
const id1="01234567-89ab-4def-8abc-0123456789ab",id2="11234567-89ab-4def-8abc-0123456789ab";
test("actual authenticated dispatcher requires distinct permissions and durable replay identity",async()=>{
  const root=testDirectory(),paths=fixtureStore(root,peer,["doctor","plan:prepare"]);let store;
  try{
    store=await OperationsAuthorityStore.open(paths);let calls=0;
    const dispatch=createAuthenticatedHandler(store,async()=>{calls++;return {status:"ok",checks:checkNames.map(check=>({check,status:"pass"}))};});
    const signal=new AbortController().signal;
    assert.deepEqual(await dispatch(peer,request(id1,{action:"plan.apply",planKey:"pro",approvalRef:"fixture"}),signal),{status:"denied"});
    assert.equal(calls,0);
    const r=request(id1,{action:"doctor"});
    assert.equal((await dispatch(peer,r,signal)).status,"ok");
    assert.deepEqual(await dispatch(peer,r,signal),{status:"denied"});
    store.close();store=await OperationsAuthorityStore.open(paths);
    const again=createAuthenticatedHandler(store,async()=>{calls++;return {status:"unavailable"};});
    assert.deepEqual(await again(peer,r,signal),{status:"denied"});
    assert.equal(calls,1);
  }finally{store?.close();clean(root);}
});
test("revocation while read is awaited suppresses the previously computed result",async()=>{
  const root=testDirectory(),paths=fixtureStore(root);let store;
  try{
    const old=readFileSync(paths.control);
    store=await OperationsAuthorityStore.open(paths);
    const dispatch=createAuthenticatedHandler(store,async()=>{
      const admin=new DatabaseSync(paths.control);
      try{admin.exec("BEGIN IMMEDIATE; UPDATE operators SET enabled=0; UPDATE control SET authority_version=authority_version+1; COMMIT");}
      finally{admin.close();}
      return {status:"ok",checks:checkNames.map(check=>({check,status:"pass"}))};
    });
    assert.deepEqual(await dispatch(peer,request(id2,{action:"doctor"}),new AbortController().signal),{status:"unavailable"});
    assert.equal(store.current(peer),null);
    store.close();store=null;writeFileSync(paths.control,old);
    await assert.rejects(OperationsAuthorityStore.open(paths));
  }finally{store?.close();clean(root);}
});
test("protocol rejects arbitrary targets, authority fields, raw output and invalid evidence counts",()=>{
  assert.equal(request(id1,{action:"plan.compare",planKey:"x",revisionId:"01912345-6789-7abc-8def-0123456789ab",accountId:"forged"}),null);
  assert.equal(request(id1,{action:"webhook.test",provider:"stripe",url:"https://untrusted.invalid"}),null);
  assert.equal(request(id1,{action:"vault.rotate",approvalRef:"x",limit:26}),null);
  assert.equal(parsePayload({status:"denied",raw:"private"}, "doctor"),null);
  assert.equal(parsePayload({status:"ok",checks:checkNames.map(check=>({check,status:"unavailable"}))},"doctor"),null);
  assert.equal(parsePayload({status:"ok",rewrapped:1,alreadyCurrent:0,reviewRequired:0,unknown:1,unprocessed:0,remaining:0,complete:true},"vault.rotate"),null);
});
test("lost independent journal acknowledgement fails closed on next open",async()=>{
  const root=testDirectory(),paths=fixtureStore(root);let store;
  try{
    store=await OperationsAuthorityStore.open(paths);const g=store.current(peer);assert.ok(store.admit(g,"doctor",id1));
    store.close();store=null;
    const witness=new DatabaseSync(paths.witness);
    try{witness.exec("UPDATE witness SET seq=seq+1,digest='advanced-before-crash'");}finally{witness.close();}
    await assert.rejects(OperationsAuthorityStore.open(paths));
  }finally{store?.close();clean(root);}
});

test("separate processes simultaneously contend for one permanent admission",async()=>{
  const {fork}=await import("node:child_process");
  const root=testDirectory(),paths=fixtureStore(root);const children=[];
  try{
    for(let i=0;i<2;i++)children.push(fork(new URL("./operations-store-child.mjs",import.meta.url),[JSON.stringify(paths),peer,id1],
      {execArgv:["--experimental-transform-types"],stdio:["ignore","ignore","ignore","ipc"]}));
    const waitMessage=c=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("child timeout")),5000);
      c.once("error",e=>{clearTimeout(timer);reject(e);});
      c.once("message",m=>{clearTimeout(timer);resolve(m);});
    });
    assert.deepEqual(await Promise.all(children.map(waitMessage)),["ready","ready"]);
    const results=children.map(waitMessage);
    for(const c of children)c.send("go");
    assert.deepEqual((await Promise.all(results)).map(r=>r.won).sort(),[false,true]);
    const store=await OperationsAuthorityStore.open(paths);
    try{assert.equal(store.admit(store.current(peer),"doctor",id1),false);}finally{store.close();}
  }finally{
    await Promise.all(children.map(c=>c.exitCode!==null?Promise.resolve():new Promise(resolve=>{c.once("exit",resolve);c.kill();})));
    clean(root);
  }
});
