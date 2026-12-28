import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
const hooks=registerHooks({resolve(specifier,context,next){
  if(specifier.startsWith(".")&&!/\.[a-z]+$/i.test(specifier)&&context.parentURL?.includes("/packages/core/src/"))
    return next(specifier+".ts",context);
  return next(specifier,context);
}});
const {createInstalledSweepDiagnostics,inspectInstalledSweep}=await import("../../src/interfaces/operations/sweep.ts");
hooks.deregister();

const T=9007199254741000n,project="00000000-0000-7000-8000-000000000001";
const permission="diagnostics:read-sweep",job="repair:sweep";
const result=(status,reason)=>({check:"last_successful_run",status,reason});
const pass=result("pass","recent_committed_success"),denied={status:"denied"};

function fixture(){
  const f={scope:{installationId:"installation",projectId:project,environment:"test",databaseName:"db_fixture",
    schema:"sweep_fixture",runtimeRole:"runtime_fixture",databaseBinding:"bound-fixture"},utc:T,mono:1000000n,
    version:1,policy:1,epoch:1,permit:permission,error:null,success:(T-2n).toString(),events:[],closed:0};
  f.witness=()=>({databaseBinding:"bound-fixture",databaseName:"db_fixture",schema:"sweep_fixture",runtimeRole:"runtime_fixture"});
  f.approval=()=>({scope:{...f.scope},actor:"operator",permission:f.permit,authorityVersion:f.version,policyVersion:f.policy,
    restoreEpoch:f.epoch,readinessNonce:"00000000-0000-7000-8000-000000000002",lineageFloorUs:(T-1_000_000n).toString(),
    expiresUs:(T+1_000_000_000n).toString(),expectedIntervalMs:1});
  f.lineage=()=>({installationId:f.scope.installationId,projectId:project,environment:"test",restoreEpoch:f.epoch,
    readinessNonce:f.approval().readinessNonce,lineageFloorUs:f.approval().lineageFloorUs,databaseBinding:"bound-fixture",writersFenced:true,ready:true});
  f.row=(values)=>({database_name:"db_fixture",session_role:"runtime_fixture",current_role:"runtime_fixture",
    read_only:true,isolation:"repeatable read",elevated:false,membership:false,schema_name:"sweep_fixture",schema_usage:true,
    local_transport:true,version_num:"160016",sample_us:f.utc.toString(),request_nonce:values[5],identity_admitted:true,present:true,
    project_id:project,environment:"test",job_key:job,started_us:(T-1n).toString(),success_us:f.success,last_error:f.error});
  f.rows=values=>[f.row(values)];
  f.onQuery=async()=>{};
  f.onClose=async()=>true;
  f.onOpen=async()=>{};
  f.actualTransport={
    attestTarget(){return f.witness();},
    async open(scope,signal){
      assert.equal(scope.databaseBinding,"bound-fixture");assert.equal(signal.aborted,false);
      f.events.push("open");await f.onOpen();
      return {
        attest(){return f.witness();},
        async query(text,values,signal){
          assert.equal(signal.aborted,false);
          const tag=text.startsWith("--")?"SELECT":text.split(" ")[0];
          f.events.push(tag);
          await f.onQuery(tag);
          if(tag==="SELECT"){
            assert.ok(text.includes('JOIN "sweep_fixture".job_leases j'));
            assert.ok(text.includes("j.project_id=$1::uuid")&&text.includes("j.environment=$2::text")&&text.includes("ORDER BY j.id LIMIT 2"));
            assert.deepEqual(values.slice(0,5),[project,"test","db_fixture","runtime_fixture","sweep_fixture"]);
            assert.match(values[5],/^[0-9a-f-]{36}$/);assert.ok(!text.includes(values[5])&&!text.includes(project));
            const rows=f.rows(values);return {command:"SELECT",rowCount:rows.length,rows};
          }
          return {command:tag,rowCount:null,rows:[]};
        },
        async close(discard,signal){assert.equal(signal.aborted,false);f.events.push(discard?"discard":"close");f.closed++;return f.onClose();}
      };
    }
  };
  f.clock=()=>({qualified:true,utcUs:f.utc.toString(),monotonicUs:f.mono.toString()});
  f.make=()=>createInstalledSweepDiagnostics({current:()=>f.approval(),lineage:()=>f.lineage(),clock:()=>f.clock()},f.actualTransport);
  f.service=f.make();
  return f;
}

test("missing installation is unavailable and forged service is denied without executing its method",async()=>{
  assert.deepEqual(await inspectInstalledSweep(),result("unavailable","installed_authority_unavailable"));
  let calls=0;
  assert.deepEqual(await inspectInstalledSweep({inspect:async()=>{calls++;return pass;}}),denied);
  assert.equal(calls,0);
});
test("application operation executes real fixed SQL plan through bounded connection and awaits rollback and close",async()=>{
  const f=fixture();
  assert.deepEqual(await inspectInstalledSweep(f.service),pass);
  assert.deepEqual(f.events,["open","BEGIN","SET","SET","SET","SELECT","ROLLBACK","close"]);
  assert.equal(f.closed,1);
});
for(const [name,mutate,expected] of [
  ["permission",f=>f.permit="other",denied],
  ["foreign project",f=>f.scope.projectId="00000000-0000-7000-8000-000000000003",denied],
  ["live lane",f=>f.scope.environment="live",denied],
  ["wrong schema",f=>f.scope.schema="public",denied],
  ["restore floor unavailable",f=>f.lineage=()=>null,denied],
  ["clock unavailable",f=>f.clock=()=>({qualified:false}),result("unavailable","clock_unavailable")]
])test("denies before checkout: "+name,async()=>{
  const f=fixture();mutate(f);assert.deepEqual(await inspectInstalledSweep(f.service),expected);
  assert.deepEqual(f.events,[]);
});
test("permission revoked during checkout performs no SELECT and closes the connection",async()=>{
  const f=fixture();f.onOpen=async()=>{f.permit="other";};
  assert.deepEqual(await inspectInstalledSweep(f.service),denied);
  assert.deepEqual(f.events,["open","close"]);assert.equal(f.closed,1);
});
test("authority advances during SET and rewinds during close; no data read and sticky denial",async()=>{
  const f=fixture();f.onQuery=async tag=>{if(tag==="SET"){f.version=2;}};f.onClose=async()=>{f.version=1;return true;};
  assert.deepEqual(await inspectInstalledSweep(f.service),denied);
  assert.deepEqual(f.events,["open","BEGIN","SET","ROLLBACK","close"]);
  assert.deepEqual(await inspectInstalledSweep(f.service),denied);
  assert.equal(f.closed,1);
});
test("rejected SQL read still observes changed authority before rollback and close restore it",async()=>{
  const f=fixture();f.onQuery=async tag=>{if(tag==="SELECT"){f.policy=2;throw Object.assign(Error("private marker"),{code:"57014"});}};
  f.onClose=async()=>{f.policy=1;return true;};
  assert.deepEqual(await inspectInstalledSweep(f.service),denied);
  assert.deepEqual(f.events,["open","BEGIN","SET","SET","SET","SELECT","ROLLBACK","close"]);
  assert.deepEqual(await inspectInstalledSweep(f.service),denied);
});
test("uncertain connection loss discards and cannot claim confirmed read or rollback",async()=>{
  const f=fixture();f.onQuery=async tag=>{if(tag==="SELECT")throw Object.assign(Error("private marker"),{code:"57P01"});};
  assert.deepEqual(await inspectInstalledSweep(f.service),result("unavailable","cleanup_failed"));
  assert.equal(f.events.includes("ROLLBACK"),false);assert.equal(f.events.at(-1),"discard");
});
test("confirmed read with unconfirmed close is unavailable",async()=>{
  const f=fixture();f.onClose=async()=>false;
  assert.deepEqual(await inspectInstalledSweep(f.service),result("unavailable","cleanup_failed"));
  assert.equal(f.closed,1);
});
for(const [name,patch,expected] of [
  ["start without finish",{success_us:null},result("unavailable","no_success")],
  ["prior error",{last_error:"partial_failure"},result("fail","previous_error")],
  ["future finish 1us",{success_us:(T+1n).toString()},result("unavailable","unverified")],
  ["exact freshness",{success_us:(T-1000n).toString()},pass],
  ["stale 1us",{success_us:(T-1001n).toString()},result("fail","stale_success")],
  ["restored success",{success_us:(T-1_000_000n).toString()},result("unavailable","lineage_unverified")],
  ["unknown error",{last_error:"private marker"},result("unavailable","unverified")],
  ["wrong job",{job_key:"other"},result("unavailable","unverified")],
  ["wrong project",{project_id:"other"},result("unavailable","unverified")],
  ["wrong role",{session_role:"owner"},result("unavailable","unverified")],
  ["wrong isolation",{isolation:"read committed"},result("unavailable","unverified")],
  ["wrong environment",{environment:"live"},result("unavailable","unverified")],
  ["identity rejected",{identity_admitted:false},result("unavailable","unverified")],
  ["unqualified TCP",{local_transport:false},result("unavailable","unverified")],
  ["infinite timestamp",{success_us:"invalid"},result("unavailable","unverified")],
  ["unsafe number",{success_us:Number(T)},result("unavailable","unverified")],
  ["stale correlation",{request_nonce:"old"},result("unavailable","unverified")],
  ["stale sample",{sample_us:(T-1n).toString()},result("unavailable","unverified")]
])test("strict application SQL projection: "+name,async()=>{
  const f=fixture();f.rows=values=>[{...f.row(values),...patch}];
  const actual=await inspectInstalledSweep(f.service);
  assert.deepEqual(actual,expected);assert.equal(f.closed,1);assert.ok(!JSON.stringify(actual).includes("private marker"));
});
test("genuine absence, duplicate rows and accessor input are distinguished",async()=>{
  const f=fixture();
  f.rows=values=>[{...f.row(values),present:false,project_id:null,environment:null,job_key:null,started_us:null,success_us:null,last_error:null}];
  assert.deepEqual(await inspectInstalledSweep(f.service),result("unavailable","no_success"));
  f.rows=values=>[f.row(values),f.row(values)];
  assert.deepEqual(await inspectInstalledSweep(f.service),result("unavailable","conflict"));
  let calls=0;
  f.rows=values=>[Object.defineProperty(f.row(values),"success_us",{get(){calls++;return "0";},enumerable:true})];
  assert.deepEqual(await inspectInstalledSweep(f.service),result("unavailable","unverified"));assert.equal(calls,0);
});
test("cached response from another operation instance fails independent nonce correlation",async()=>{
  const f=fixture();
  let saved;
  f.rows=values=>saved??=( [f.row(values)] );
  assert.deepEqual(await inspectInstalledSweep(f.service),pass);
  assert.deepEqual(await inspectInstalledSweep(f.make()),result("unavailable","unverified"));
  assert.equal(f.closed,2);
});
