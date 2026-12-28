import assert from "node:assert/strict";
import { test } from "node:test";
import { readOnlyInstallation, InstallationCleanupError } from "../../src/infra/database/read-only-installation.ts";

function fixture(fault={}) {
  const events=[];
  let unusable=false;
  const conn={
    async queryRaw(text){
      const tag=text.split(" ")[0];events.push(text);
      if(fault.throw===tag)throw Error("synthetic query error");
      if(fault.unusable===tag)unusable=true;
      return {command:fault.wrong===tag?"WRONG":tag, rows:[]};
    },
    isUnusable:()=>unusable,
    markUnusable(){unusable=true;events.push("discard");},
    releaseOnce(){events.push("release");if(fault.release)throw Error("synthetic release error");}
  };
  return {events, acquire:async()=>{events.push("acquire");if(fault.acquire)throw Error("synthetic acquire error");return conn;},
    run:async()=>{events.push("read");if(fault.read)throw Error("synthetic read error");return "read result";},
    close:async()=>{events.push("close");if(fault.close)throw Error("synthetic close error");}};
}
test("real installation transaction helper requires BEGIN, SET, rollback, release and close",async()=>{
  const f=fixture();
  assert.equal(await readOnlyInstallation(f.acquire,f.run,f.close),"read result");
  assert.deepEqual(f.events,["acquire","BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY","SET LOCAL search_path = pg_catalog",
    "SET LOCAL statement_timeout = '5000ms'","SET LOCAL lock_timeout = '3000ms'","read","ROLLBACK","release","close"]);
});
for(const [name,fault,reads] of [
  ["ambiguous BEGIN",{wrong:"BEGIN"},false],
  ["unusable BEGIN",{unusable:"BEGIN"},false],
  ["ambiguous SET",{wrong:"SET"},false],
  ["unusable SET",{unusable:"SET"},false],
  ["ambiguous rollback",{wrong:"ROLLBACK"},true],
  ["rejected rollback",{throw:"ROLLBACK"},true],
  ["connection lost at rollback",{unusable:"ROLLBACK"},true],
  ["release failure",{release:true},true],
  ["close failure",{close:true},true]
]) test(name+" fails closed; never reuses connection or skips pool close",async()=>{
  const f=fixture(fault);
  await assert.rejects(readOnlyInstallation(f.acquire,f.run,f.close),InstallationCleanupError);
  assert.equal(f.events.includes("read"),reads);
  assert.equal(f.events.filter(x=>x==="release").length,1);
  assert.equal(f.events.filter(x=>x==="close").length,1);
  if(fault.wrong||fault.unusable||fault.throw)assert.ok(f.events.includes("discard"));
});
test("connection failure still closes the dedicated pool",async()=>{
  const f=fixture({acquire:true});
  await assert.rejects(readOnlyInstallation(f.acquire,f.run,f.close));
  assert.deepEqual(f.events,["acquire","close"]);
});
test("read failure rolls back and closes before propagating failure",async()=>{
  const f=fixture({read:true});
  await assert.rejects(readOnlyInstallation(f.acquire,f.run,f.close),/synthetic read error/);
  assert.deepEqual(f.events.slice(-4),["read","ROLLBACK","release","close"]);
});
