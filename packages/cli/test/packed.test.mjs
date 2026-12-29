import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync, rmSync, symlinkSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { certificates, fixtureStore, clean, testDirectory } from "../../core/test/unit/operations-support-fixture.mjs";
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
function runHost(cwd,files,source){
  const entry=join(cwd,"exercise.ts");writeFileSync(entry,source);
  const tsc=join(repo,"node_modules/.bin/tsc");
  ok(run(tsc,["--noEmit","--allowImportingTsExtensions","--strict","--skipLibCheck","--module","esnext","--moduleResolution","bundler","--target","es2022","--types","node","--typeRoots",join(repo,"node_modules/@types"),...files,"exercise.ts"],cwd));
  const synthetic={RQXP_ENVIRONMENT:"test",RQXP_APP_ORIGIN:"http://127.0.0.1:3000",DATABASE_URL:"postgres://fixture:fixture@127.0.0.1:1/fixture",
    RQXP_PROJECT_ID:"018e2790-373e-7000-8000-000000000001",RQXP_INSTALLATION_ID:"fixture-install",RQXP_READINESS_NONCE:"018e2790-373e-7000-8000-000000000002",
    RQXP_PROVIDER_ACCOUNT_ID:"018e2790-373e-7000-8000-000000000003",RQXP_PROVIDER_MERCHANT_REF:"acct_fixture"};
  const loader=realpathSync(join(repo,"apps/standalone/node_modules/tsx/dist/loader.mjs"));
  ok(run(process.execPath,["--import",loader,"exercise.ts"],cwd,synthetic));
}
test("packed package contract (offline, actual archives)",async t=>{
  try {
    for(const name of ["core","cli","rqxp"])ok(run("pnpm",["pack","--pack-destination",packs],join(repo,"packages",name)));
    const cwd=install("node-consumer");
    await t.test("public package exports ESM/CJS, both bins, local npx, alias launcher and subhelp",()=>{
      for(const bin of ["rqxp","rooqx-pay"]){
        check(cwd,["--help"],0,"OK",{bin});check(cwd,["--version"],0,"OK",{bin});
        check(cwd,["init","--help"],0,"OK",{bin});
      }
      const alias=run(process.execPath,[join(cwd,"node_modules/rqxp/bin/rqxp.js"),"--json","--version"],cwd);ok(alias);assert.equal(JSON.parse(alias.stdout).code,"OK");
      const npm=run("npx",["--no-install","rqxp","--version","--json"],cwd,{npm_config_offline:"true",npm_config_cache:join(temp,"npm-cache")});
      ok(npm);assert.equal(JSON.parse(npm.stdout).message,"0.0.0");
      const esm=run(process.execPath,["--input-type=module","-e",'import {runCli} from "rqxp"; import {runCli as scoped} from "@rooqx-pay/cli"; if(runCli!==scoped) process.exit(91); process.exitCode=await runCli(["--version","--json"]);'],cwd);ok(esm);assert.equal(JSON.parse(esm.stdout).code,"OK");
      const cjs=run(process.execPath,["-e",'const a=require("rqxp"),b=require("@rooqx-pay/cli"); if(a.runCli!==b.runCli) process.exit(91); a.runCli(["--version","--json"]).then(n=>process.exitCode=n);'],cwd);ok(cjs);
    });
    // Exercise the lazy SQLite import through the actual supported, installed
    // operations host, not just module loading. Both formats must start a real
    // authenticated Unix socket and both installed executable names must receive
    // the scoped partial result. This deliberately has no DB attestation.
    for(const format of ["esm","cjs"])await t.test(`packed ${format} authority starts and serves both authenticated launchers`,async()=>{
      const root=testDirectory();
      let host;
      try{
        const entry=join(cwd,"installed-operations-entry.mjs");
        writeFileSync(entry,'export * from "@rooqx-pay/core/operations";\n');
        const core=format==="esm"?await import(pathToFileURL(entry).href):createRequire(join(cwd,"package.json"))("@rooqx-pay/core/operations");
        const cert=certificates(root),paths=fixtureStore(root,cert.peer,["doctor","doctor:runtime"]);
        const socketDir=join(root,"socket");mkdirSync(socketDir,{mode:0o700});
        const endpoint={socket:join(socketDir,"ops.sock"),version:"0.0.0",...cert.server};
        const roles={owner:"packed_owner",runtime:"packed_runtime",credentialWorker:"packed_worker",reporting:"packed_report",cleanup:"packed_cleanup",reportingEnvironment:"test"};
        let attestations=0;
        host=await core.startInstalledOperationsHost(endpoint,paths,{
          catalog:{target:{databaseName:"fixture",schema:"packed_authority",roles},
            runtimeConnectionUrl:"postgres://packed_runtime:synthetic-only@127.0.0.1:1/fixture"},
          async attest(){attestations++;return null;}
        });
        const extra={RQXP_OPERATIONS_SOCKET:endpoint.socket,RQXP_OPERATIONS_CA_FILE:join(cert.dir,"ca.pem"),
          RQXP_OPERATIONS_CERT_FILE:join(cert.dir,"client.pem"),RQXP_OPERATIONS_KEY_FILE:join(cert.dir,"client.key"),
          RQXP_OPERATIONS_SERVER_PIN:cert.serverPin};
        for(const bin of ["rqxp","rooqx-pay"]){
          const result=await new Promise((resolve,reject)=>{
            const child=spawn(join(cwd,"node_modules/.bin",bin),["doctor","--installed","--json"],{cwd,env:{...env,...extra},stdio:["ignore","pipe","pipe"]});
            let stdout="",stderr="";
            const timer=setTimeout(()=>{child.kill("SIGKILL");reject(Error("packed authority CLI timed out"));},40000);
            child.stdout.setEncoding("utf8").on("data",s=>stdout+=s);
            child.stderr.setEncoding("utf8").on("data",s=>stderr+=s);
            child.once("error",e=>{clearTimeout(timer);reject(e);});
            child.once("close",status=>{clearTimeout(timer);resolve({status,stdout,stderr});});
          });
          assert.equal(result.status,3,result.stderr);
          assert.equal(result.stderr,"");
          const response=JSON.parse(result.stdout);
          assert.equal(response.code,"UNAVAILABLE");
          assert.equal(response.data.status,"partial");
          assert.equal(response.data.checks.find(x=>x.check==="runtime")?.status,"pass");
          assert.equal(response.data.checks.find(x=>x.check==="connectivity")?.status,"denied");
          assert.ok(!result.stdout.includes("synthetic-only"));
        }
        assert.equal(attestations,2);
      }finally{try{await host?.close();}finally{clean(root);}}
    });
    await t.test("strict args and private fail-closed unavailable authorities",()=>{
      const marker="SYNTHETIC_SECRET_MARKER_93";
      for(const args of [["unknown",marker],["init","--yes","--provider",marker],["init","--yes","--provider","stripe","--provider","stripe"],["doctor","--database",marker],["migrate","--force"],["skill:sync","--mirror","--mirror"]]){
        const r=check(cwd,args,2,"INVALID_ARGUMENT");assert.ok(!r.raw.includes(marker));
      }
      for(const command of ["migrate","plans:sync","vault:rotate"])check(cwd,[command],3,"UNAVAILABLE");
      check(cwd,["init","--yes","--provider","stripe","--framework","node","--migrate"],3,"UNAVAILABLE");
      assert.ok(!existsSync(join(cwd,"rqxp.server.ts")));
    });
    await t.test("doctor distinguishes incomplete evidence, rejects unsafe configuration and never echoes secrets",()=>{
      const key1=randomBytes(32).toString("base64"),key2=randomBytes(32).toString("base64"),marker="SYNTHETIC_SECRET_MARKER_93";
      const data=check(cwd,["doctor"],3,"UNAVAILABLE",{extra:{ENCRYPTION_KEYS:"2:"+key1+",1:"+key2}}).data;
      assert.equal(data.checks.find(x=>x.check==="keyring").status,"pass");
      assert.equal(data.checks.find(x=>x.check==="privileges").status,"unavailable");
      assert.equal(check(cwd,["doctor"],3,"UNAVAILABLE",{extra:{ENCRYPTION_KEY:key1}}).data.checks.find(x=>x.check==="keyring").status,"pass");
      for(const extra of [{ENCRYPTION_KEYS:"1:"+key1+",1:"+key2},{ENCRYPTION_KEYS:"1:"+key1+",2:"+key1},{ENCRYPTION_KEY:key1,ENCRYPTION_KEYS:"1:"+key2},{ENCRYPTION_KEY_PREVIOUS:key1},{ENCRYPTION_KEY:marker},{ENCRYPTION_KEYS:"2147483648:"+key1},{DATABASE_URL:"postgres://user:"+marker+"@external.invalid/db?sslmode=require"},{RQXP_SCHEMA:"public"},{RQXP_ENVIRONMENT:"unknown"},{RQXP_CRON_SECRET:marker,CRON_SECRET:marker},{STRIPE_SECRET_KEY:marker}]){
        const r=check(cwd,["doctor"],1,"CONFIG_INVALID",{extra});for(const v of Object.values(extra))assert.ok(!r.raw.includes(v)||v==="public"||v==="unknown");
      }
    });
    await t.test("mixed core, alias and partial installs refuse writes",()=>{
      const core=join(realpathSync(join(cwd,"node_modules/@rooqx-pay/core")),"package.json");
      const alias=join(realpathSync(join(cwd,"node_modules/rqxp")),"package.json");
      for(const file of [core,alias]){
        const original=readFileSync(file,"utf8");
        try{patchFile(file,JSON.stringify({...JSON.parse(original),version:"9.9.9"}));check(cwd,["init","--yes","--framework","node","--provider","stripe"],1,"VERSION_MISMATCH");}
        finally{patchFile(file,original);}
        assert.ok(!existsSync(join(cwd,"rqxp.server.ts")));
      }
      const path=join(cwd,"node_modules/@rooqx-pay/core");
      renameSync(path,path+".removed");
      try{check(cwd,["init","--yes","--framework","node","--provider","stripe"],1,"VERSION_MISMATCH");}finally{renameSync(path+".removed",path);}
    });
    await t.test("init preview, symlink and existing file conflict, rerun and secret-free configuration",()=>{
      const args=["init","--yes","--framework","node","--provider","stripe"];
      check(cwd,["init","--provider","stripe"],2,"INVALID_ARGUMENT");
      const p=check(cwd,[...args,"--preview"],0,"OK");assert.equal(p.data.preview,true);assert.ok(!existsSync(join(cwd,"rqxp.server.ts")));
      const outside=join(temp,"outside");writeFileSync(outside,"unchanged");
      symlinkSync(outside,join(cwd,"rqxp.node.ts"));
      try{check(cwd,args,1,"LOCAL_CONFLICT");assert.equal(readFileSync(outside,"utf8"),"unchanged");assert.ok(!existsSync(join(cwd,"rqxp.server.ts")));}finally{rmSync(join(cwd,"rqxp.node.ts"));}
      writeFileSync(join(cwd,"rqxp.scheduler.ts"),"existing");
      check(cwd,args,1,"LOCAL_CONFLICT");assert.ok(!existsSync(join(cwd,"rqxp.server.ts")));rmSync(join(cwd,"rqxp.scheduler.ts"));
      const r=check(cwd,args,0,"OK",{extra:{DATABASE_URL:"SYNTHETIC_SECRET_MARKER_93",STRIPE_SECRET_KEY:"SYNTHETIC_SECRET_MARKER_93"}});
      assert.equal(r.data.guidance,"pass");
      for(const {path} of r.data.changes)assert.ok(!readFileSync(join(cwd,path),"utf8").includes("SYNTHETIC_SECRET_MARKER_93"));
      assert.ok(check(cwd,args,0,"OK").data.changes.every(x=>x.action==="unchanged"));
      const file=join(cwd,"rqxp.server.ts"),original=readFileSync(file,"utf8");
      patchFile(file,original+"// local edit\n");check(cwd,args,1,"LOCAL_CONFLICT");assert.ok(readFileSync(file,"utf8").endsWith("// local edit\n"));patchFile(file,original);
    });
    await t.test("generated Node TypeScript host compiles and real loopback adapter denies unqualified endpoints",()=>{
      runHost(cwd,["rqxp.server.ts","rqxp.scheduler.ts","rqxp.node.ts"],`
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {getPay} from "./rqxp.server";
import {mountPay} from "./rqxp.node.ts";
const pay=getPay();
const server=createServer((q,s)=>{void mountPay(pay,q,s);});
await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
try{
 const address=server.address();if(!address||typeof address==="string")throw Error();
 const base="http://127.0.0.1:"+address.port;
 for(const [path,method,status] of [["/unknown","GET",404],["/api/pay/webhooks/stripe","POST",503],["/api/pay/cron/reconcile","POST",401],["/api/pay/scheduled/reconcile","GET",401]] as const){
   assert.equal((await fetch(base+path,{method})).status,status);
 }
}finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await pay.close();}
`);
    });
    await t.test("loopback signed fixture checks actual public parser and rejects all nonfixture destinations",()=>{
      const args=["webhook-test","--fixture","--mode","test","--provider","stripe"];
      const r=check(cwd,args,0,"OK");assert.deepEqual([r.data.signed,r.data.invalid,r.data.live,r.data.externalRequests],[204,401,401,0]);
      check(cwd,args,2,"INVALID_ARGUMENT",{extra:{RQXP_ENVIRONMENT:"live"}});
      check(cwd,[...args,"--url","https://example.invalid"],2,"INVALID_ARGUMENT");
      check(cwd,["webhook-test","--mode","test","--provider","stripe"],2,"INVALID_ARGUMENT");
      for(const provider of ["paystack","flutterwave"]){const value=check(cwd,["webhook-test","--fixture","--mode","test","--provider",provider],0,"OK");assert.equal(value.data.signed,204);assert.equal(value.data.invalid,401);assert.equal(value.data.live,400);assert.equal(value.data.externalRequests,0);}
      for(const provider of ["stripe","paystack","flutterwave"]){
        const value=check(cwd,["webhook-test","--fixture","--mode","test","--provider",provider],0,"OK");
        for(const field of ["foreign","malformed","unknown"])assert.ok([400,401].includes(value.data[field]),field);
        assert.equal(value.data.replay,409);
        assert.equal(value.data.replayScope,"ephemeral exact fixture body only");
        assert.equal(value.data.merchantEndpoint,"unavailable");
        assert.equal(value.data.externalRequests,0);
        if(provider==="flutterwave")assert.equal(value.data.authentication,"v3 static header, not body authentication");
      }
    });
    await t.test("interrupt an in-flight fixture; awaited status and no secret diagnostics",async()=>{
      const mark=join(temp,"entered"),preload=join(temp,"interrupt.mjs");
      writeFileSync(preload,`import {writeFileSync} from "node:fs";
const native=globalThis.fetch;globalThis.fetch=async (...args)=>{const response=await native(...args);writeFileSync(${JSON.stringify(mark)},"entered");await new Promise((_,reject)=>args[1].signal.addEventListener("abort",()=>reject(Error("SYNTHETIC_SECRET_MARKER_93")),{once:true}));return response;};`);
      const child=spawn(process.execPath,["--import",preload,join(cwd,"node_modules/rqxp/bin/rqxp.js"),"webhook-test","--fixture","--mode","test","--provider","stripe","--json"],{cwd,env,stdio:["ignore","pipe","pipe"]});
      let output="",error="";child.stdout.on("data",b=>output+=b);child.stderr.on("data",b=>error+=b);
      const exit=new Promise(r=>child.once("exit",r));
      try{for(let i=0;i<200&&!existsSync(mark);i++)await delay(25);assert.ok(existsSync(mark));child.kill("SIGINT");assert.equal(await exit,130);assert.equal(error,"");assert.equal(JSON.parse(output).code,"INTERRUPTED");assert.ok(!output.includes("SYNTHETIC_SECRET_MARKER_93"));}
      finally{if(child.exitCode===null)child.kill("SIGKILL");}
    });
    await t.test("guidance missing, tampered, mixed, safe sync, preview, mirror, local edits and retry",()=>{
      // Negative fixtures must not mutate a consumer containing actual installed guidance.
      const cwd=install("guidance-negative");
      const installed=join(realpathSync(join(cwd,"node_modules/@rooqx-pay/cli")),"skill");
      rmSync(installed,{recursive:true});
      mkdirSync(join(installed,"references"),{recursive:true});
      check(cwd,["skill:sync"],3,"UNAVAILABLE");
      const absent=install("guidance-absent-init");
      rmSync(join(realpathSync(join(absent,"node_modules/@rooqx-pay/cli")),"skill"),{recursive:true});
      assert.equal(check(absent,["doctor"],3,"UNAVAILABLE").data.checks.find(c=>c.check==="guidance").status,"unavailable");
      assert.equal(check(absent,["init","--yes","--framework","node","--provider","stripe"],0,"OK").data.guidance,"unavailable");
      assert.ok(!existsSync(join(absent,".agents")));
      const asset=join(installed,"SKILL.md"),meta=join(installed,"manifest.json"),ref=join(installed,"references/example.md");
      const first="# Synthetic skill v1\n",second="# Synthetic skill v2\n",reference="# Synthetic reference\n";
      function fixture(text,version="0.0.0"){patchFile(asset,text);patchFile(ref,reference);patchFile(meta,JSON.stringify({coreVersion:version,files:{"SKILL.md":digest(text),"references/example.md":digest(reference)}}));}
      try{
        fixture(first,"9.9.9");check(cwd,["skill:sync"],1,"VERSION_MISMATCH");
        fixture(first);
        const manifest=readFileSync(meta,"utf8");
        for(const duplicate of [manifest.replace('"coreVersion":','"coreVersion":"9.9.9","coreVersion":'),
          manifest.replace('"SKILL.md":','"SKILL.md":"'+digest("other")+'","SKILL.md":')]){
          patchFile(meta,duplicate);check(cwd,["skill:sync","--preview"],1,"ASSET_INVALID");
          assert.ok(!existsSync(join(cwd,".agents")));
        }
        fixture(first);patchFile(asset,"corrupt");check(cwd,["skill:sync"],1,"ASSET_INVALID");
        check(cwd,["init","--yes","--framework","node","--provider","stripe"],1,"ASSET_INVALID");assert.ok(!existsSync(join(cwd,".agents")));
        fixture(first);rmSync(ref);check(cwd,["skill:sync"],1,"ASSET_INVALID");
        fixture(first);const undeclared=join(installed,"references/undeclared.md");
        writeFileSync(undeclared,"undeclared");check(cwd,["skill:sync"],1,"ASSET_INVALID");rmSync(undeclared);
        assert.ok(!existsSync(join(cwd,".agents")));
        fixture(first);check(cwd,["skill:sync","--preview","--mirror"],0,"OK");assert.ok(!existsSync(join(cwd,".agents")));
        const initPreview=check(cwd,["init","--preview","--framework","node","--provider","stripe"],0,"OK");assert.equal(initPreview.data.guidance,"pass");assert.ok(initPreview.data.changes.some(c=>c.path===".agents/skills/rooqx-pay/SKILL.md"));assert.ok(!existsSync(join(cwd,".agents")));
        const target=join(cwd,".agents/skills/rooqx-pay/SKILL.md"),mirror=join(cwd,".claude/skills/rooqx-pay/SKILL.md");
        check(cwd,["skill:sync","--mirror"],0,"OK");assert.equal(readFileSync(target,"utf8"),first);assert.equal(readFileSync(mirror,"utf8"),first);
        fixture(second);patchFile(target,"local edit");check(cwd,["skill:sync","--mirror"],1,"LOCAL_CONFLICT");assert.equal(readFileSync(mirror,"utf8"),first);
        patchFile(target,first);check(cwd,["skill:sync","--mirror"],0,"OK");assert.equal(readFileSync(target,"utf8"),second);assert.equal(readFileSync(mirror,"utf8"),second);
        assert.ok(check(cwd,["skill:sync","--mirror"],0,"OK").data.changes.every(c=>c.action==="unchanged"));
        const dir=join(cwd,".agents/skills/rooqx-pay/references");rmSync(dir,{recursive:true});symlinkSync(temp,dir);check(cwd,["skill:sync"],1,"LOCAL_CONFLICT");
      }finally{for(const f of [asset,meta,ref])rmSync(f,{force:true});}
    });
    await t.test("generated Hono host compiles and mounts actual framework with packed public SDK",()=>{
      const host=install("hono-consumer",{hono:"4.13.27"});
      const r=check(host,["init","--yes","--provider","paystack"],0,"OK");assert.equal(r.data.framework,"hono");
      runHost(host,["rqxp.server.ts","rqxp.scheduler.ts","rqxp.hono.ts"],`
import assert from "node:assert/strict";import {Hono} from "hono";import {getPay} from "./rqxp.server";import {mountPay} from "./rqxp.hono";
const app=new Hono(),pay=getPay();try{mountPay(app,pay);assert.equal((await app.request("http://127.0.0.1/api/pay/webhooks/paystack",{method:"POST"})).status,503);assert.equal((await app.request("http://127.0.0.1/api/pay/scheduled/reconcile")).status,401);}finally{await pay.close();}
`);
    });
    await t.test("generated Next catch-all and separate scheduled route compile and invoke packed Fetch handlers",()=>{
      // The frozen install omits registry metadata for minimum-release-age exclusions.
      // Repack those already installed framework files locally, never fetch a replacement.
      const nextRoot=realpathSync(join(repo,"apps/playground/node_modules/next"));
      const nextEnv=realpathSync(join(nextRoot,"../@next/env"));
      for(const [dir,file] of [[nextRoot,"next-15.5.31.tgz"],[nextEnv,"next-env-15.5.31.tgz"]])ok(run("tar",["--format=ustar","--hard-dereference","-czf",join(packs,file),"--transform","s,^\\.,package,","-C",dir,"."],temp));
      const localNext="file:"+join(packs,"next-15.5.31.tgz"),localEnv="file:"+join(packs,"next-env-15.5.31.tgz");
      const host=install("next-consumer",{next:localNext,react:"19.3.1","react-dom":"19.3.1"},{next:localNext,"@next/env":localEnv});
      mkdirSync(join(host,"app"));mkdirSync(join(host,"src/app"),{recursive:true});
      check(host,["init","--yes","--provider","flutterwave"],2,"INVALID_ARGUMENT");rmSync(join(host,"src"),{recursive:true});
      const r=check(host,["init","--yes","--provider","flutterwave"],0,"OK");assert.equal(r.data.framework,"next");
      assert.ok(readFileSync(join(host,".env.rqxp.example"),"utf8").includes("Flutterwave v3"));
      runHost(host,["rqxp.server.ts","rqxp.scheduler.ts","app/api/pay/[...rqxp]/route.ts","app/api/pay/scheduled/reconcile/route.ts"],`
import assert from "node:assert/strict";import {POST} from "./app/api/pay/[...rqxp]/route";import {GET} from "./app/api/pay/scheduled/reconcile/route";import {getPay} from "./rqxp.server";
try{assert.equal((await POST(new Request("http://127.0.0.1/api/pay/webhooks/flutterwave",{method:"POST"}))).status,503);assert.equal((await GET(new Request("http://127.0.0.1/api/pay/scheduled/reconcile"))).status,401);}finally{await getPay().close();}
`);
    });
  }finally{rmSync(temp,{recursive:true,force:true});}
});
