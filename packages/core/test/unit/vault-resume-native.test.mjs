import assert from "node:assert/strict";
import {test} from "node:test";
import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {nextVaultPage,supportsCurrentVaultInventory} from "../../src/interfaces/operations/vault-resume.ts";
import {registerHooks} from "node:module";

import {fixtureStore,peer,testDirectory,clean} from "./operations-support-fixture.mjs";

const hook=registerHooks({resolve(s,c,next){if(s.startsWith(".")&&!/\.[a-z]+$/i.test(s)&&c.parentURL?.includes("/packages/core/src/"))return next(s+".ts",c);return next(s,c);}});
const {OperationsAuthorityStore}=await import("../../src/infra/database/operations-authority.ts");
const {createAuthenticatedHandler}=await import("../../src/interfaces/operations/authenticated-handler.ts");
const {parsePayload,parseRequest,protocol}=await import("../../src/infra/database/operations-protocol.ts");
hook.deregister();
const ids=n=>Array.from({length:n},(_,i)=>(i+1).toString(16).padStart(64,"0"));
const scope="a".repeat(64);
for(const n of [0,1,25,26])test("bounded page cardinality "+n,()=>{
  const rows=ids(n);
  assert.deepEqual(nextVaultPage([...rows].reverse(),null,25),rows.slice(0,25));
  if(n===26)assert.deepEqual(nextVaultPage(rows.slice(25),rows[24],25),rows.slice(25));
  assert.throws(()=>nextVaultPage(rows,null,26));
});
test("current-purpose lane admits zero/one/four and refuses 25/26, never truncates",()=>{
  for(const n of [0,1,4])assert.equal(supportsCurrentVaultInventory(n,4),true);
  for(const n of [5,25,26])assert.equal(supportsCurrentVaultInventory(n,4),false);
  assert.equal(supportsCurrentVaultInventory(1,0),false);
});
test("durable page cursor survives lost checkpoint beyond position 25, restart and changed ordering",async()=>{
  // This exercises the actual selector and SQLite journal, not a 26-row
  // PostgreSQL current-purpose scope (migration 001 prohibits that).
  const root=testDirectory();let store;
  try{
    const paths=fixtureStore(root);store=await OperationsAuthorityStore.open(paths);
    const rows=ids(26),g=store.current(peer);
    const first=nextVaultPage(rows,store.vaultCursor(g,scope),25);
    for(const id of first){
      assert.equal(store.append(g,"vault:rotate","vault.claim",id,scope),true);
      assert.equal(store.append(g,"vault:rotate","vault.done",id,"proof"),true);
      assert.equal(store.append(g,"vault:rotate","vault.cursor",scope+":"+randomUUID(),id),true);
    }
    // Claim 26 committed; checkpoint and cursor ACK lost.
    assert.equal(store.append(g,"vault:rotate","vault.lineage",scope+":"+randomUUID(),JSON.stringify({id:rows[25],approval:scope})),true);
    assert.equal(store.append(g,"vault:rotate","vault.claim",rows[25],scope),true);
    store.close();store=await OperationsAuthorityStore.open(paths);
    const current=store.current(peer);
    const pending=rows.filter(id=>!store.value(current,"vault:rotate","vault.done",id)).reverse();
    assert.deepEqual(nextVaultPage(pending,store.vaultCursor(current,scope),1),[rows[25]]);
    assert.equal(store.append(current,"vault:rotate","vault.claim",rows[25],scope),false);
    assert.equal(store.value(current,"vault:rotate","vault.claim",rows[25]),scope);
    // No fake completion is recorded. Change approval and prove prior permanent admission remains.
    assert.equal(store.vaultCursor(current,"b".repeat(64)),null);
    assert.deepEqual(store.vaultLineage(current,scope),{id:rows[25],approval:scope});
    assert.equal(store.append(current,"vault:rotate","vault.claim",rows[25],"b".repeat(64)),false);
  }finally{store?.close();clean(root);}
});
test("repeated small limits never starve unresolved row; changed order and removed cursor",()=>{
  const rows=ids(26),seen=new Set();let cursor=null;
  for(let i=0;i<26;i++){
    const page=nextVaultPage([...rows].reverse(),cursor,1);
    assert.equal(page.length,1);assert.equal(seen.has(page[0]),false);seen.add(page[0]);cursor=page[0];
  }
  assert.deepEqual(nextVaultPage(rows,cursor,1),[rows[0]]);
  assert.deepEqual(nextVaultPage(rows.filter(id=>id!==rows[4]),rows[4],1),[rows[5]]);
  assert.throws(()=>nextVaultPage([rows[0],rows[0]],null,1));
});
test("changed authorization blocks cursor and concurrent fence admits only one worker",async()=>{
  const root=testDirectory();let store,other;
  try{
    const paths=fixtureStore(root);store=await OperationsAuthorityStore.open(paths);other=await OperationsAuthorityStore.open(paths);
    const g=store.current(peer),second=other.current(peer);
    let release;const wait=new Promise(r=>release=r);
    let entered;const ready=new Promise(r=>entered=r);
    const first=store.fence(g,"vault:rotate",async()=>{
      assert.equal(store.append(g,"vault:rotate","vault.claim",ids(1)[0],scope),true);entered();await wait;return true;
    });
    await ready;
    try{await assert.rejects(other.fence(second,"vault:rotate",async()=>assert.fail("concurrent worker entered")));}finally{release();}
    assert.equal(await first,true);
    assert.equal(other.append(second,"vault:rotate","vault.claim",ids(1)[0],scope),false);
    const admin=new DatabaseSync(paths.control);
    try{admin.exec("BEGIN IMMEDIATE; UPDATE control SET authority_version=authority_version+1; UPDATE operators SET enabled=0; COMMIT");}finally{admin.close();}
    assert.throws(()=>store.vaultCursor(g,scope));assert.equal(store.append(g,"vault:rotate","vault.cursor",scope+":"+randomUUID(),ids(1)[0]),false);
  }finally{other?.close();store?.close();clean(root);}
});
const partial={status:"partial",rewrapped:1,alreadyCurrent:0,reviewRequired:0,unknown:0,unprocessed:2,remaining:null,complete:false,
  approvedRows:3,verifiedRows:3,coverage:"partial",versionCounts:[{version:1,count:2},{version:2,count:1}]};
const complete={...partial,status:"ok",rewrapped:1,unprocessed:0,remaining:0,complete:true,coverage:"complete",versionCounts:[{version:2,count:3}]};
test("wire accepts exact redacted partial, complete, zero and unknown responses",()=>{
  for(const value of [partial,complete,{...complete,rewrapped:0,approvedRows:0,verifiedRows:0,versionCounts:[]},{status:"outcome_unknown"},{status:"denied"}])
    assert.deepEqual(parsePayload(value,"vault.rotate"),value);
});
test("wire rejects invalid totals, versions, extra identities, malformed or false coverage",()=>{
  const invalid=[
    {...partial,verifiedRows:4},{...partial,versionCounts:[{version:1,count:1}]},{...partial,versionCounts:[{version:1,count:0},{version:2,count:3}]},
    {...partial,versionCounts:[{version:1,count:1},{version:1,count:2}]},{...partial,versionCounts:[{version:2,count:1},{version:1,count:2}]},
    {...partial,versionCounts:[{version:0,count:3}]},{...partial,versionCounts:[{version:2147483648,count:3}]},
    {...partial,versionCounts:[{version:1,count:3,credential:"secret"}]},{...partial,coverage:"complete"},{...partial,remaining:0},
    {...complete,versionCounts:partial.versionCounts},{...complete,unknown:1},{...complete,verifiedRows:2},{...complete,approvedRows:26},
    {...partial,secretRef:"hidden"},{...partial,status:"outcome_unknown"}, {...partial,versionCounts:new Proxy(partial.versionCounts,{})},
    {...partial,versionCounts:[{get version(){assert.fail("getter reached");},count:3}]}
  ];
  for(const value of invalid)assert.equal(parsePayload(value,"vault.rotate"),null);
});

test("webhook response status and revocation through real authenticated handler (controlled dispatch)",async()=>{
  const root=testDirectory();let store;
  try{
    const paths=fixtureStore(root);store=await OperationsAuthorityStore.open(paths);
    const signal=new AbortController().signal;
    const request=()=>parseRequest({protocol,version:"0.0.0",id:randomUUID(),intent:{action:"webhook.test",provider:"stripe"}},"0.0.0");
    const run=status=>createAuthenticatedHandler(store,async()=>({status}))(peer,request(),signal);
    for(const status of ["ok","denied","outcome_unknown"])assert.deepEqual(await run(status),{status});
    const revoked=createAuthenticatedHandler(store,async()=>{
      const admin=new DatabaseSync(paths.control);
      try{admin.exec("BEGIN IMMEDIATE; UPDATE operators SET enabled=0; UPDATE control SET authority_version=authority_version+1; COMMIT");}
      finally{admin.close();}
      return {status:"ok"};
    });
    assert.deepEqual(await revoked(peer,request(),signal),{status:"outcome_unknown"});
    assert.deepEqual(await run("ok"),{status:"denied"});
  }finally{store?.close();clean(root);}
});
