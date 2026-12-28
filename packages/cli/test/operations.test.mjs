import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync, rmSync, symlinkSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const repo=resolve(dirname(fileURLToPath(import.meta.url)),"../../..");
const store=process.env.RQXP_TEST_STORE;
assert.ok(store,"Set RQXP_TEST_STORE to the isolated workspace store populated by frozen install.");
const env={...process.env};
for(const k of Object.keys(env)) if(/^(RQXP_|ROOQX_|STRIPE_|PAYSTACK_|FLUTTERWAVE_|ENCRYPTION_|DATABASE_URL$|CRON_SECRET$|NODE_ENV$|VERCEL)/.test(k))delete env[k];
const temp=mkdtempSync(join(tmpdir(),"rqxp-packed-"));
const packs=join(temp,"packs");mkdirSync(packs);
function run(command,args,cwd,extra={}) {
  const r=spawnSync(command,args,{cwd,env:{...env,...extra},encoding:"utf8",timeout:120000,maxBuffer:16*1024*1024});
  if(r.error)throw r.error;
  return r;
}
function ok(r){assert.equal(r.status,0,r.stdout+"\n"+r.stderr);}
const pinned={"kysely":"0.28.20","pg":"8.23.1","zod":"4.6.7","pg-connection-string":"2.14.1","pg-pool":"3.14.0","pg-protocol":"1.16.1","pg-types":"2.2.0","pgpass":"1.0.5","pg-cloudflare":"1.4.1","pg-int8":"1.0.1","postgres-array":"2.0.0","postgres-bytea":"1.0.1","postgres-date":"1.0.7","postgres-interval":"1.2.0","split2":"4.2.0","xtend":"4.0.2",
 "hono":"4.13.27","next":"15.5.31","react":"19.3.1","react-dom":"19.3.1","@next/env":"15.5.31","@swc/helpers":"0.5.15","caniuse-lite":"1.0.30001833","postcss":"8.4.31","styled-jsx":"5.1.6","tslib":"2.9.1","scheduler":"0.28.0","nanoid":"3.3.20","source-map-js":"1.3.0"};
const names={"@rooqx-pay/core":"rooqx-pay-core-0.0.0.tgz","@rooqx-pay/cli":"rooqx-pay-cli-0.0.0.tgz","rqxp":"rqxp-0.0.0.tgz"};
const tarballs=Object.fromEntries(Object.entries(names).map(([name,file])=>[name,"file:"+join(packs,file)]));
function json(file,value){writeFileSync(file,JSON.stringify(value,null,2)+"\n");}
function install(name,host={},extraPins={}) {
  const cwd=join(temp,name);mkdirSync(cwd);
  json(join(cwd,"package.json"),{name,version:"1.0.0",private:true,type:"module",dependencies:{...tarballs,...host}});
  // Pin the locked third-party runtime graph; these overrides apply only in disposable consumers.
  writeFileSync(join(cwd,"pnpm-workspace.yaml"),"autoInstallPeers: false\noverrides:\n"+Object.entries({...pinned,...tarballs,...extraPins}).map(([n,v])=>`  "${n}": "${v}"\n`).join(""));
  const r=run("pnpm",["install","--offline","--ignore-scripts","--no-optional","--store-dir",store],cwd);
  ok(r);console.log(name+" offline installation: "+r.stdout.split("\n").filter(l=>/Packages:|downloaded|Done in/.test(l)).join(" | "));
  for(const n of Object.keys(names))assert.ok(realpathSync(join(cwd,"node_modules",n)).startsWith(cwd+"/node_modules/.pnpm/"));
  return cwd;
}
function cli(cwd,args,{bin="rqxp",extra={}}={}){
  const r=run(join(cwd,"node_modules/.bin",bin),[...args,"--json"],cwd,extra);
  assert.equal(r.stderr,"");
  const value=JSON.parse(r.stdout);
  assert.equal(value.ok,r.status===0);
  return {code:value.code,data:value.data,status:r.status,raw:r.stdout};
}
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
function patchFile(path,content){const tmp=path+".replacement";writeFileSync(tmp,content);renameSync(tmp,path);}
function check(cwd,args,status,code,options){const value=cli(cwd,args,options);assert.equal(value.status,status);assert.equal(value.code,code);return value;}
const roles={owner:"pay_owner",runtime:"pay_runtime",credentialWorker:"pay_worker",reporting:"pay_reporting",cleanup:"pay_cleanup",reportingEnvironment:"test"};
const target={databaseName:"fixture",schema:"merchant_pay",roles};
const marker="SYNTHETIC_OPS_SECRET_a1f896";
const config=JSON.stringify(target);
test("packed operations, both formats, declarations and fail-closed CLI",async t=>{
  let traffic=0;
  const server=createServer(socket=>{traffic++;socket.destroy();});
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  const port=server.address().port;
  const extra={RQXP_INSTALLATION_TARGET:config,DATABASE_URL:`postgres://pay_runtime:${marker}@127.0.0.1:${port}/fixture`,
    RQXP_MIGRATION_DATABASE_URL:`postgres://pay_owner:${marker}_OWNER@127.0.0.1:${port}/fixture`};
  const invoke=async(cwd,args,expectedStatus,expectedCode,overrides={},bin="rqxp")=>{
    const result=await new Promise((resolve,reject)=>{
      const child=spawn(join(cwd,"node_modules/.bin",bin),[...args,"--json"],{cwd,env:{...env,...extra,...overrides},stdio:["ignore","pipe","pipe"]});
      let stdout="",stderr="";child.stdout.setEncoding("utf8").on("data",s=>stdout+=s);child.stderr.setEncoding("utf8").on("data",s=>stderr+=s);
      const timeout=setTimeout(()=>{child.kill("SIGKILL");reject(Error("CLI timeout"));},20000);
      child.once("error",reject);child.once("close",status=>{clearTimeout(timeout);resolve({status,stdout,stderr});});
    });
    assert.equal(result.stderr,"");assert.equal(result.status,expectedStatus);
    assert.ok(!result.stdout.includes(marker));assert.ok(!result.stdout.includes("merchant_pay"));
    const value=JSON.parse(result.stdout);assert.equal(value.code,expectedCode);return value;
  };
  try{
    for(const name of ["core","cli","rqxp"])ok(run("pnpm",["pack","--pack-destination",packs],join(repo,"packages",name)));
    const cwd=install("operations-consumer");
    await t.test("ESM/CJS and declarations expose only the narrow operations functions",()=>{
      for(const [flags,source] of [[["--input-type=module"],'import * as m from "@rooqx-pay/core/operations";'],[[],'const m=require("@rooqx-pay/core/operations");']]){
        const r=run(process.execPath,[...flags,"-e",source+'if(Object.keys(m).sort().join(",")!=="callInstalledOperations,compareInstalledPlan,createInstalledCredentialWorker,createInstalledSweepDiagnostics,doctorInstallation,inspectInstalledSweep,migrateInstallation,prepareInstalledPlanBinding,recoverInstalledPlanBinding,rotateInstalledVault,startInstalledOperationsHost")process.exit(9);'],cwd);ok(r);
      }
      const sample='import {doctorInstallation,migrateInstallation,type InstallationTarget} from "@rooqx-pay/core/operations";\nconst target:InstallationTarget={databaseName:"fixture",schema:"merchant_pay",roles:'+JSON.stringify(roles)+'};\nvoid doctorInstallation({target,runtimeConnectionUrl:"synthetic"});void migrateInstallation({target,ownerConnectionUrl:"synthetic"});';
      for(const ext of ["mts","cts"]){const file="consumer."+ext;writeFileSync(join(cwd,file),sample);
        ok(run(join(repo,"node_modules/.bin/tsc"),["--noEmit","--strict","--skipLibCheck","--module","node16","--moduleResolution","node16","--target","es2022",file],cwd));}
    });
    await t.test("offline doctor, bare migrate and init never connect even with configured credentials",async()=>{
      for(const bin of ["rqxp","rooqx-pay"]){
        await invoke(cwd,["doctor"],3,"UNAVAILABLE",{},bin);
        await invoke(cwd,["migrate"],3,"UNAVAILABLE",{},bin);
        await invoke(cwd,["init","--yes","--provider","stripe","--migrate"],3,"UNAVAILABLE",{},bin);
      }
      assert.equal(traffic,0);
      assert.ok(!existsSync(join(cwd,"src/pay.ts")));
    });
    await t.test("reject duplicate options and duplicate decoded JSON keys, wrong role/database and hostile URLs before networking",async()=>{
      for(const args of [["doctor","--installed","--installed"],["migrate","--apply","--apply"],["migrate","--apply","--url",marker]])await invoke(cwd,args,2,"INVALID_ARGUMENT");
      const dup=config.replace('"databaseName":"fixture"','"databaseName":"fixture","database\\u004eame":"fixture"');
      for(const raw of [dup,config.replace('"owner":"pay_owner"','"owner":"pay_owner","owner":"pay_owner"'),"{\"__proto__\":{}}",config+"x"]){
        await invoke(cwd,["doctor","--installed"],1,"CONFIG_INVALID",{RQXP_INSTALLATION_TARGET:raw});
        await invoke(cwd,["migrate","--apply"],1,"CONFIG_INVALID",{RQXP_INSTALLATION_TARGET:raw});
      }
      await invoke(cwd,["doctor","--installed"],1,"CONFIG_INVALID",{DATABASE_URL:extra.RQXP_MIGRATION_DATABASE_URL});
      await invoke(cwd,["migrate","--apply"],1,"CONFIG_INVALID",{RQXP_MIGRATION_DATABASE_URL:extra.DATABASE_URL});
      await invoke(cwd,["doctor","--installed"],1,"CONFIG_INVALID",{DATABASE_URL:extra.DATABASE_URL.replace("/fixture","/other")});
      await invoke(cwd,["migrate","--apply"],1,"CONFIG_INVALID",{RQXP_MIGRATION_DATABASE_URL:extra.RQXP_MIGRATION_DATABASE_URL+"?sslmode=disable&host=other"});
      await invoke(cwd,["doctor","--installed"],3,"UNAVAILABLE",{RQXP_INSTALLATION_TARGET:undefined});
      await invoke(cwd,["migrate","--apply"],3,"UNAVAILABLE",{RQXP_MIGRATION_DATABASE_URL:undefined});
      assert.equal(traffic,0);
    });
    await t.test("installed status never treats declared mode or local key syntax as installed authority",async()=>{
      const key=randomBytes(32).toString("base64");
      const before=traffic;
      const overrides={RQXP_INSTALLATION_TARGET:undefined,RQXP_ENVIRONMENT:"test",ENCRYPTION_KEY:key};
      const offline=await invoke(cwd,["doctor"],3,"UNAVAILABLE",overrides);
      const installed=await invoke(cwd,["doctor","--installed"],3,"UNAVAILABLE",overrides);
      const status=(value,name)=>value.data.checks.find(c=>c.check===name).status;
      assert.equal(status(offline,"mode"),"pass");
      assert.equal(status(offline,"keyring"),"pass");
      for(const key of ["mode_configuration","keyring_configuration"])assert.equal(status(installed,key),"pass");
      for(const key of ["mode","keyring","diagnostics_authority","account","signing","plan_drift","admin_posture",
        "scheduler_authentication","last_successful_run"])assert.equal(status(installed,key),"unavailable");
      assert.ok(!JSON.stringify(installed).includes(key));
      assert.equal(traffic,before);
    });
    await t.test("explicit plan comparison is read-only and denies absent installed authority on both bins",async()=>{
      const before=traffic,revision="01912345-6789-7abc-8def-0123456789ab";
      for(const bin of ["rqxp","rooqx-pay"]){
        const value=await invoke(cwd,["plans:sync","--compare","--plan-key","pro","--revision",revision],3,"UNAVAILABLE",{},bin);
        assert.deepEqual(value.data,{status:"unavailable",differences:[],reason:"installed_authority_unavailable"});
        assert.ok(!JSON.stringify(value).includes(revision));
        await invoke(cwd,["plans:sync","--compare","--plan-key","pro"],2,"INVALID_ARGUMENT",{},bin);
        await invoke(cwd,["plans:sync","--compare","--plan-key","pro","--revision",revision,"--apply"],2,"INVALID_ARGUMENT",{},bin);
      }
      assert.equal(traffic,before);
    });
    await t.test("explicit vault rotation never selects keys or worker authority from CLI flags",async()=>{
      const before=traffic;
      for(const bin of ["rqxp","rooqx-pay"]){
        const args=["vault:rotate","--apply","--approval","reviewed-reference","--limit","2"];
        const result=await invoke(cwd,args,3,"UNAVAILABLE",{},bin);
        assert.deepEqual(result.data,{status:"unavailable",reason:"installed_worker_unavailable"});
        assert.ok(!JSON.stringify(result).includes("reviewed-reference"));
        await invoke(cwd,["vault:rotate","--apply","--approval","ref","--limit","26"],2,"INVALID_ARGUMENT",{},bin);
        await invoke(cwd,[...args,"--key",marker],2,"INVALID_ARGUMENT",{},bin);
      }
      assert.equal(traffic,before);
    });
    await t.test("unprovisioned installed doctor never connects directly to the database",async()=>{
      const before=traffic;
      const value=await invoke(cwd,["doctor","--installed"],3,"UNAVAILABLE");
      assert.equal(value.data.checks.find(c=>c.check==="connectivity").status,"unavailable");
      assert.equal(value.data.checks.find(c=>c.check==="scheduler_authentication").status,"unavailable");
      assert.equal(value.data.checks.find(c=>c.check==="migration_history").status,"unavailable");
      assert.equal(traffic,before);
      const r=run(join(cwd,"node_modules/.bin/rqxp"),["migrate"],cwd,extra);
      assert.equal(r.status,3);assert.ok(!r.stdout.includes(marker)&&!r.stderr.includes(marker));
    });
    await t.test("controlled signal before migration dispatch and after confirmed result",async()=>{
      const coreFile=join(realpathSync(join(cwd,"node_modules/@rooqx-pay/core")),"dist/operations.js");
      const original=readFileSync(coreFile,"utf8"),before=traffic;
      try{
        // The import runs after the CLI has installed its signal listener. This test-only
        // stand-in throws if launch occurs, so an interrupted import must never dispatch.
        patchFile(coreFile,'process.emit("SIGTERM"); export async function migrateInstallation(){throw Error("SYNTHETIC_DISPATCH_FORBIDDEN");}');
        await invoke(cwd,["migrate","--apply"],130,"INTERRUPTED");
        patchFile(coreFile,'export async function migrateInstallation(){process.emit("SIGINT");return {status:"applied",appliedCount:5,alreadyAppliedCount:0,cleanupFailed:false};}');
        const committed=await invoke(cwd,["migrate","--apply"],0,"OK");
        assert.equal(committed.data.status,"applied");
        patchFile(coreFile,'export async function migrateInstallation(){process.emit("SIGTERM");return {status:"outcome_unknown",reason:"commit_unconfirmed"};}');
        const uncertain=await invoke(cwd,["migrate","--apply"],1,"FAILED");
        assert.equal(uncertain.data.status,"outcome_unknown");
        assert.equal(traffic,before);
      }finally{patchFile(coreFile,original);}
    });
    await t.test("version mismatch prevents installed diagnostics and migration before I/O",async()=>{
      const metadata=join(realpathSync(join(cwd,"node_modules/@rooqx-pay/core")),"package.json");
      const original=readFileSync(metadata,"utf8"),before=traffic;
      try{patchFile(metadata,JSON.stringify({...JSON.parse(original),version:"9.9.9"}));
        await invoke(cwd,["doctor","--installed"],1,"VERSION_MISMATCH");
        await invoke(cwd,["migrate","--apply"],1,"VERSION_MISMATCH");
        assert.equal(traffic,before);
        const prior=JSON.parse(original);delete prior.exports["./operations"];patchFile(metadata,JSON.stringify(prior));
        await invoke(cwd,["doctor","--installed"],1,"VERSION_MISMATCH");
        await invoke(cwd,["migrate","--apply"],1,"VERSION_MISMATCH");
        assert.equal(traffic,before);
        const wrongEsm=JSON.parse(original);wrongEsm.exports["./operations"].import.default="./dist/index.js";patchFile(metadata,JSON.stringify(wrongEsm));
        await invoke(cwd,["doctor","--installed"],1,"VERSION_MISMATCH");
        await invoke(cwd,["migrate","--apply"],1,"VERSION_MISMATCH");
        patchFile(metadata,original);
        const esm=join(dirname(metadata),"dist/operations.js");renameSync(esm,esm+".removed");
        try{
          await invoke(cwd,["doctor","--installed"],1,"VERSION_MISMATCH");
          await invoke(cwd,["migrate","--apply"],1,"VERSION_MISMATCH");
          await invoke(cwd,["vault:rotate","--apply","--approval","ref","--limit","1"],1,"VERSION_MISMATCH");
        }finally{renameSync(esm+".removed",esm);}
        assert.equal(traffic,before);
      }finally{patchFile(metadata,original);}
    });
  }finally {await new Promise(resolve=>server.close(resolve));rmSync(temp,{recursive:true,force:true});}
});
