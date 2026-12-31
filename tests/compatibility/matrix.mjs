import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, existsSync, realpathSync, readFileSync, writeFileSync, readdirSync, statSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { child, names, inspectPack, validateSet, verifyStagedSet, verifyArtifact, digest } from "./release.mjs";
import { inventory, compareInventory, materializeSnippets } from "./snippets.mjs";

const repo=realpathSync(resolve(dirname(fileURLToPath(import.meta.url)),"../..")), fixture=join(repo,"tests/compatibility/fixtures");
const store=process.env.RQXP043_STORE, evidence=process.env.RQXP043_EVIDENCE;
assert(store&&evidence&&realpathSync(store)===store&&realpathSync(evidence)===evidence,"private resolved store/evidence required");
const overlaps=(a,b)=>a===b||a===sep||b===sep||a.startsWith(b+sep)||b.startsWith(a+sep);
assert(!overlaps(evidence,repo)&&!overlaps(store,repo)&&!overlaps(evidence,store),"keep store, evidence, and checkout disjoint");
const runtimeReady=process.env.RQXP043_RUNTIME_READY==="1";
const diagnosticNext=["--diagnose-next","--focused-next"].includes(process.argv[2]);
const focusedWitness=process.argv[2]==="--focused-witness-response";
const focusedExpiry=process.argv[2]==="--focused-expiry";
const focusedStaleLease=process.argv[2]==="--focused-stale-lease";
const focusedIdentity=process.argv[2]==="--focused-identity-conflict";
const focusedClaims=process.argv[2]==="--focused-claim-boundaries";
const focusedLateCancel=process.argv[2]==="--focused-cancel-after-dispatch";
const focusedBrowserAck=process.argv[2]==="--focused-browser-ack-loss";
const focusedRateLimit=process.argv[2]==="--focused-rate-limit";
const focusedHistorical=process.argv[2]==="--focused-historical-volume";
const focusedMixed=process.argv[2]==="--focused-mixed-ownership";
const focusedNextPositive=process.argv[2]==="--focused-next-positive";
const focusedPositive=process.argv[2]==="--focused-positive"||focusedNextPositive||focusedStaleLease||focusedIdentity||focusedClaims||focusedLateCancel||focusedBrowserAck||focusedRateLimit||focusedHistorical||focusedMixed||focusedExpiry||focusedWitness;
const iterations=process.argv[2]==="--focused-next"||focusedPositive?1:2;
assert(process.argv.length===2||((diagnosticNext||focusedPositive)&&process.argv.length===3),"only --diagnose-next, --focused-next, --focused-positive or --focused-next-positive or --focused-mixed-ownership or --focused-expiry or --focused-witness-response is supported");
const nextLanes=["next-denial","next-deployed","next-local"];
const frameworks=focusedPositive?[]:diagnosticNext?nextLanes:["node","hono",...nextLanes];

mkdirSync(evidence,{recursive:true});
writeFileSync(join(evidence,"matrix-run-scope.json"),JSON.stringify({scope:focusedStaleLease?"node24-stale-lease-diagnostic":focusedIdentity?"node24-identity-conflict-diagnostic":focusedClaims?"node24-claim-boundaries-diagnostic":focusedLateCancel?"node24-cancel-after-dispatch-diagnostic":focusedBrowserAck?"node24-browser-ack-loss-diagnostic":focusedRateLimit?"node24-rate-limit-diagnostic":focusedHistorical?"node24-historical-volume-diagnostic":focusedWitness?"node24-witness-response-diagnostic":focusedExpiry?"node24-expiry-controls-diagnostic":focusedMixed?"node24-mixed-ownership-diagnostic":focusedNextPositive?"node24-next-single-positive-diagnostic":focusedPositive?"node24-single-positive-diagnostic":diagnosticNext?"next-only-diagnostic":"full-matrix",frameworks,positiveFrameworks:diagnosticNext?[]:focusedNextPositive?["next"]:focusedPositive?["node"]:["node","hono","next"],iterations,fullAcceptance:!diagnosticNext&&!focusedPositive},null,2)+"\n");
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/(?:TOKEN|PASSWORD|SECRET|KEY|CREDENTIAL|AUTH|DATABASE_URL|^RQXP_|^ROOQX_|^STRIPE_|^PAYSTACK_|^FLUTTERWAVE_|^PG|^NODE_PATH|^NODE_ENV|^NODE_OPTIONS|^VERCEL|^ENCRYPTION_|^NPM_CONFIG_)/i.test(k)));
env.CI="true";env.NEXT_TELEMETRY_DISABLED="1";
const dirs=["core","dashboard","cli","rqxp"];
const root=mkdtempSync(join(tmpdir(),"rqxp043-matrix-"));
assert(!root.startsWith(repo+sep),"consumer directory must be external");
const completed=[];let failed=0;

const redact=(s)=>String(s??"").replaceAll(root,"<consumer>").replaceAll(repo,"<checkout>").replaceAll(store,"<store>").replace(/(postgres(?:ql)?:\/\/)[^\s]+/g,"$1[redacted]").replace(/(\/api\/pay\/(?:checkout|sessions)\/)[A-Za-z0-9_-]{43}(?=[\/\s"'?\\]|$)/g,"$1[capability-redacted]").replace(/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g,"[redacted]").replace(/(sk|whsec)_test_[A-Za-z0-9_]+/g,"[synthetic-redacted]");
function run(label,cmd,args,cwd,extra={},expected=0,timeout=180000) {
  const start=new Date().toISOString();
  const r=spawnSync(cmd,args,{cwd,env:{...env,...extra},encoding:"utf8",timeout,maxBuffer:32*1024*1024});
  writeFileSync(join(evidence,label+".log"),redact(`start=${start}\ncommand=${cmd} ${args.join(" ")}\n${r.stdout??""}\n${r.stderr??""}\n${r.error?.message??""}\nexit=${r.status ?? r.signal}\nend=${new Date().toISOString()}\n`));
  assert(!r.error,`child failed: ${label}: ${r.error?.code}`);
  assert.equal(r.status,expected,`child exit mismatch: ${label}`);
  return r.stdout;
}
function row(id,fn){
  try{
    const outcome=fn();
    if(outcome?.blocked){failed++;completed.push({id,outcome:"blocked",detail:outcome.blocked});console.log("BLOCKED",id,outcome.blocked);}
    else {completed.push({id,outcome:"pass"});console.log("PASS",id);}
  }
  catch(e){failed++;completed.push({id,outcome:"fail",detail:redact(e.message)});console.error("FAIL",id,redact(e.message));}
}
const readJSON=p=>JSON.parse(readFileSync(p,"utf8"));
function writeJSON(p,v){writeFileSync(p,JSON.stringify(v,null,2)+"\n");}
function snapshot(cwd) {
  const result={};
  function walk(dir,relative=""){
    for(const f of readdirSync(dir,{withFileTypes:true})){
      if(!relative&&f.name==="node_modules")continue;
      const key=relative+f.name;const path=join(dir,f.name);
      if(f.isDirectory())walk(path,key+"/");
      else if(f.isFile())result[key]=digest(readFileSync(path));
      else throw Error("unexpected link in consumer output");
    }
  }walk(cwd);return result;
}
const pins=readJSON(join(fixture,"pins.json")),packs=join(root,"packs");
let manifest,rows,install;
try {
  mkdirSync(packs);
  assert.deepEqual(readJSON(join(repo,".changeset/config.json")).fixed,[names],"fixed group drift");
  for(const dir of dirs)run("pack-"+dir,"pnpm",["pack","--pack-destination",packs],join(repo,"packages",dir));
  manifest=validateSet(readdirSync(packs).filter(f=>f.endsWith(".tgz")).map(f=>inspectPack(join(packs,f))));
  writeJSON(join(packs,"manifest.json"),manifest);writeJSON(join(evidence,"package-inventory.json"),manifest);
  // Pin all produced tarballs, including transitive workspace dependencies. No registry fallback allowed.
  const tarballs=Object.fromEntries(manifest.packages.map(p=>[p.name,"file:"+join(packs,p.filename)]));
  // Next's frozen metadata can be absent offline; repack the already installed bytes, not a registry substitute.
  const platform=process.platform==="linux"&&process.arch==="x64"?"@next/swc-linux-x64-gnu":null;
  assert(platform,"Next native matrix currently pinned to Linux x64");
  const nextOverrides={};
  let nextAvailable=true;
  row("next-frozen-artifact-preparation",()=>{
    const nextRoot=realpathSync(join(repo,"apps/playground/node_modules/next"));
    const nextParent=dirname(nextRoot);
  for(const [name,dir] of [["next",nextRoot],["@next/env",realpathSync(join(nextParent,"@next/env"))],[platform,realpathSync(join(nextParent,platform))]]) {
    const meta=readJSON(join(dir,"package.json"));assert.equal(meta.name,name);assert.equal(meta.version,pins[name]??pins.next);
    const file=join(root,name.replaceAll("/","-").replace("@","")+".tgz");
    run("locked-"+name.replace(/[^a-zA-Z0-9]/g,"-"),"tar",["--format=ustar","--hard-dereference","-czf",file,"--transform","s,^\\.,package,","-C",dir,"."],root);
    nextOverrides[name]="file:"+file;
  }
  writeJSON(join(evidence,"framework-artifacts.json"),Object.fromEntries(Object.entries(nextOverrides).map(([n,v])=>[n,{version:pins[n]??pins.next,sha256:digest(readFileSync(v.slice(5)))}])));
  });
  nextAvailable=Boolean(nextOverrides.next&&nextOverrides[platform]&&nextOverrides["@next/env"]);
  rows=inventory(repo);compareInventory(rows,readJSON(join(fixture,"snippet-inventory.json")));writeJSON(join(evidence,"example-coverage.json"),rows.map(({text,...r})=>r));
  row("stale-example-negative",()=>assert.throws(()=>compareInventory(rows.map((v,i)=>i===0?{...v,sha256:digest("stale")}:v),readJSON(join(fixture,"snippet-inventory.json"))),/drift/));
  row("failed-child-negative",()=>assert.throws(()=>run("negative-child",process.execPath,["-e","process.exit(17)"],repo),/exit mismatch/));
  row("local-stage-interruption-recovery",()=>{
    const staged=join(root,"stage");mkdirSync(staged);
    const staging=join(repo,"tests/compatibility/stage.mjs"),source=join(packs,"manifest.json");
    run("stage-interrupt",process.execPath,[staging,source,staged,"--interrupt-after-first"],repo,{},75);
    assert.equal(readdirSync(staged).length,1);
    assert.throws(()=>verifyStagedSet(manifest,staged),/missing/);
    const first=join(staged,manifest.packages[0].filename),bytes=readFileSync(first);writeFileSync(first,"corrupt");
    run("stage-tamper",process.execPath,[staging,source,staged],repo,{},1);
    assert.equal(readdirSync(staged).length,1);assert.equal(readFileSync(first,"utf8"),"corrupt");writeFileSync(first,bytes);
    const missing=join(packs,manifest.packages[1].filename);renameSync(missing,missing+".missing");
    try {run("stage-missing",process.execPath,[staging,source,staged],repo,{},1);assert.equal(readdirSync(staged).length,1);}
    finally{renameSync(missing+".missing",missing);}
    run("stage-retry",process.execPath,[staging,source,staged],repo);verifyStagedSet(manifest,staged);
    run("stage-noop",process.execPath,[staging,source,staged],repo);
  });
  install=(label,framework,variants={})=>{
    const cwd=join(root,label);mkdirSync(cwd);
    const dependencies={...tarballs,...variants,react:pins.react,"react-dom":pins["react-dom"],pg:pins.pg,typescript:pins.typescript,"@types/node":pins["@types/node"],"@types/react":pins["@types/react"],"@types/react-dom":pins["@types/react-dom"],...(framework==="hono"?{hono:pins.hono}:framework==="next"?{next:nextOverrides.next,[platform]:nextOverrides[platform]}:{})};
    writeJSON(join(cwd,"package.json"),{name:label,version:"1.0.0",private:true,type:"module",dependencies});
    const overrides={...pins,...tarballs,...(framework==="next"?nextOverrides:{}),...variants};
    writeFileSync(join(cwd,"pnpm-workspace.yaml"),"autoInstallPeers: false\npackageImportMethod: copy\noverrides:\n"+Object.entries(overrides).map(([n,v])=>`  ${JSON.stringify(n)}: ${JSON.stringify(v)}\n`).join(""));
    run(label+"-install","pnpm",["install","--offline","--ignore-scripts","--no-optional","--store-dir",store],cwd,{},0,300000);
    run(label+"-frozen","pnpm",["install","--offline","--frozen-lockfile","--ignore-scripts","--no-optional","--store-dir",store],cwd);
    const lock=readFileSync(join(cwd,"pnpm-lock.yaml"),"utf8");
    for(const p of manifest.packages){
      assert(lock.includes(basename((variants[p.name]??tarballs[p.name]).slice(5))),"lockfile must reference local artifact "+p.name);
      const installed=realpathSync(join(cwd,"node_modules",p.name));
      assert(installed.startsWith(cwd+"/node_modules/.pnpm/"),"registry/workspace escape "+p.name);
      if(!variants[p.name]){
        for(const [f,sha] of Object.entries(p.files))assert.equal(digest(readFileSync(join(installed,f))),sha,"packed bytes differ: "+p.name+"/"+f);
      }
    }
    // The lockfile must not contain a semver registry locator for a fixed group member.
    for(const n of names){
      const escaped=n.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
      assert(!new RegExp(`(^|\\n)\\s+['"]?${escaped}@\\d+\\.`).test(lock),"registry fixed package locator "+n);
    }
    writeFileSync(join(evidence,label+"-lock.yaml"),redact(lock));
    const pgRoot=realpathSync(join(cwd,"node_modules/pg"));
    writeJSON(join(evidence,label+"-versions.json"),{pg:readJSON(join(pgRoot,"package.json")).version,pool:readJSON(join(dirname(pgRoot),"pg-pool/package.json")).version,framework:framework==="node"?process.version:readJSON(join(cwd,"node_modules",framework,"package.json")).version});
    return cwd;
  };
  const runtimes=focusedPositive?[["node24",process.execPath]]:[["node24",process.execPath],["node22-min",process.env.RQXP043_NODE22]];
  if(diagnosticNext)for(const [runtime] of runtimes)for(let iteration=1;iteration<=iterations;iteration++)for(const f of ["node","hono"])
    completed.push({id:`${runtime}-${f}-r${iteration}`,outcome:"not_run",detail:"focused Next diagnostic only; full matrix still required"});
  if(diagnosticNext)for(const [runtime] of runtimes)for(let iteration=1;iteration<=iterations;iteration++)for(const f of ["node","hono","next"])
    completed.push({id:`${runtime}-${f}-deployed-positive-r${iteration}`,outcome:"not_run",detail:"focused denial diagnostic only; positive full matrix required"});
  assert.match(process.version,/^v24\./,"build and package runner require Node24");
  for(const [runtime,node] of runtimes) {
    if(!node){
      for(let iteration=1;iteration<=iterations;iteration++)for(const framework of frameworks){
        const missingLabel=`${runtime}-${framework}-r${iteration}`;
        failed++;completed.push({id:missingLabel,outcome:"blocked",detail:"exact Node v22.14.0 binary absent"});

      }
      if(!diagnosticNext)for(let iteration=1;iteration<=iterations;iteration++)for(const f of ["node","hono","next"]){
        failed++;completed.push({id:`${runtime}-${f}-deployed-positive-r${iteration}`,outcome:"blocked",detail:"exact Node v22.14.0 binary absent"});
      }
      continue;
    }
    const v=run(runtime+"-version",node,["--version"],repo).trim();
    assert(runtime==="node24"?v.startsWith("v24."):v==="v22.14.0","unexpected runtime "+v);
    const runtimeEnv={PATH:dirname(node)+":"+env.PATH};
    for(let iteration=1;iteration<=iterations;iteration++)for(const lane of frameworks){
      const framework=lane.startsWith("next-")?"next":lane;
      const label=`${runtime}-${lane}-r${iteration}`;
      if(framework==="next"&&!nextAvailable){failed++;completed.push({id:label,outcome:"blocked",detail:"locked Next archives unavailable"});continue;}
      row(label,()=>{
        try{
        const cwd=install(label,framework),cp=(name)=>cpSync(join(fixture,name),join(cwd,name));
        const versionFile=join(evidence,label+"-versions.json");
        writeJSON(versionFile,{...readJSON(versionFile),runtime:v,posture:lane==="next-deployed"?"deployed/test":lane==="next-denial"?"production/local/test/denial":"local/test",
          framework:framework==="node"?v:readJSON(versionFile).framework});
        for(const f of ["exports.mjs","declarations.mts","declarations.cts","database.mjs","host.mjs","framework.mjs","payment-evidence.mjs","next-process.mjs","next-production-guard.mjs","cli-runtime.cjs"])cp(f);
        for(const f of materializeSnippets(rows,cwd))assert(existsSync(f));
        run(label+"-exports",node,["exports.mjs"],cwd,runtimeEnv);
        const tsc=join(cwd,"node_modules/typescript/bin/tsc");
        const compile=files=>run(label+"-types-"+files.length,node,[tsc,"--strict","--noEmit","--module","NodeNext","--moduleResolution","NodeNext","--target","ES2022","--jsx","react-jsx","--noUncheckedSideEffectImports",...files],cwd,runtimeEnv);
        compile(["declarations.mts","declarations.cts",...readdirSync(cwd).filter(f=>/^snippet-/.test(f))]);
        function cli(bin,args,status,code,tag,extra={}){
          const receipt=join(root,label+"-cli-"+tag+".runtime.jsonl");
          const raw=run(label+"-cli-"+tag,join(cwd,"node_modules/.bin",bin),[...args,"--json"],cwd,{
            ...runtimeEnv,...extra,NODE_OPTIONS:"--require="+JSON.stringify(join(cwd,"cli-runtime.cjs")),RQXP043_CLI_RECEIPT:receipt
          },status);
          const actual=readFileSync(receipt,"utf8").trim().split("\n").map(JSON.parse);
          assert(actual.length>0,"launcher must record actual Node runtime");
          // Compare what really ran, not just the PATH we supplied to a pnpm shim.
          for(const invocation of actual){
            assert.equal(invocation.runtime,v,"launcher runtime mismatch");
            assert.equal(realpathSync(invocation.executable),realpathSync(node),"launcher binary mismatch");
            const entry=realpathSync(invocation.entry);
            assert(entry.startsWith(join(cwd,"node_modules",".pnpm")+sep)&&entry.endsWith(sep+"bin"+sep+"rqxp.js"),"unexpected CLI entry");
          }
          writeJSON(join(evidence,label+"-cli-"+tag+".runtime.json"),actual.map(x=>({
            runtime:x.runtime,executable:redact(realpathSync(x.executable)),entry:redact(realpathSync(x.entry))
          })));
          const response=JSON.parse(raw);assert.equal(response.ok,status===0);assert.equal(response.code,code);return response;
        }
        if(framework==="next")mkdirSync(join(cwd,"app"));
        for(const bin of ["rqxp","rooqx-pay"]){
          assert.equal(cli(bin,["--version"],0,"OK",bin+"-version").message,manifest.version);
          const help=cli(bin,["--help"],0,"OK",bin+"-help").message;
          for(const command of ["init","doctor","migrate","plans:sync","vault:rotate","webhook-test","skill:sync"])assert(help.includes(command+" "));
          cli(bin,["doctor"],3,"UNAVAILABLE",bin+"-doctor");
          for(const command of ["migrate","plans:sync","vault:rotate"])cli(bin,[command],3,"UNAVAILABLE",bin+"-"+command.replace(":","-"));
          const before=snapshot(cwd);
          cli(bin,["init","--preview","--framework",framework,"--provider","stripe"],0,"OK",bin+"-preview");
          assert.deepEqual(snapshot(cwd),before);
          cli(bin,["init","--yes","--framework",framework,"--provider","stripe"],0,"OK",bin+"-init");
          cli(bin,["skill:sync","--preview","--mirror"],0,"OK",bin+"-sync-preview");
          cli(bin,["skill:sync","--mirror"],0,"OK",bin+"-sync");
          const skill=join(cwd,".agents/skills/rooqx-pay");
          for(const [p,h] of Object.entries(readJSON(join(skill,".rqxp-guidance.json")).files))assert.equal(digest(readFileSync(join(skill,p))),h);
          const hook=cli(bin,["webhook-test","--fixture","--mode","test","--provider","stripe"],0,"OK",bin+"-fixture").data;
          assert.equal(hook.signed,204);assert.equal(hook.invalid,401);assert.equal(hook.externalRequests,0);
        }
        const generated=["rqxp.server.ts","rqxp.scheduler.ts",...(framework==="node"?["rqxp.node.ts"]:framework==="hono"?["rqxp.hono.ts"]:["app/api/pay/[...rqxp]/route.ts","app/api/pay/scheduled/reconcile/route.ts"])];
        // Generated files use extensionless imports appropriate to framework bundling.
        run(label+"-generated-types",node,[tsc,"--strict","--noEmit","--target","ES2022","--module","ESNext","--moduleResolution","Bundler","--jsx","react-jsx",...generated],cwd,runtimeEnv);
        const envExample=readFileSync(join(cwd,".env.rqxp.example"),"utf8");
        const active=Object.fromEntries(envExample.split("\n").filter(l=>/^[A-Z_]+=/.test(l)).map(l=>l.split(/=(.*)/s).slice(0,2)));
        assert.equal(active.RQXP_ENVIRONMENT,"test");
        assert.equal(cli("rqxp",["doctor"],3,"UNAVAILABLE","generated-config",active).data.checks.find(c=>c.check==="schema_configuration").status,"pass");
        const sample=Object.fromEntries(readFileSync(join(repo,".env.example"),"utf8").split("\n").filter(l=>/^[A-Z_]+=[^\s]+$/.test(l)).map(l=>l.split(/=(.*)/s).slice(0,2)));
        assert.equal(cli("rqxp",["doctor"],3,"UNAVAILABLE","root-config-placeholder-syntax",sample).data.checks.find(c=>c.check==="database_configuration").status,"pass");
        const key1=randomBytes(32).toString("base64"),key2=randomBytes(32).toString("base64");
        assert.equal(cli("rqxp",["doctor"],3,"UNAVAILABLE","keyring-config",{ENCRYPTION_KEYS:"2:"+key2+",1:"+key1}).data.checks.find(c=>c.check==="keyring").status,"pass");
        cli("rqxp",["doctor"],1,"CONFIG_INVALID","ambiguous-keyring",{ENCRYPTION_KEY:key1,ENCRYPTION_KEYS:"2:"+key2});
        // Installed checks above do not require a DB. Keep their evidence even if
        // the real Docker prerequisite failed, but never call this a full row pass.
        if(!runtimeReady)return {blocked:"installed checks passed; real Docker PostgreSQL 16 loopback unavailable"};
        // No package operations against a real provider. Runtime launch uses a dedicated fresh Docker fixture.
        run(label+"-runtime",node,["framework.mjs",lane],cwd,{...runtimeEnv,RQXP043_DOCKER:"1"},0,540000);
        // Do not count supported preparation/denial as a full positive deployed
        // provider-start qualification. Keep the missing requirement visible.
        if(lane==="next-deployed")console.log("Supported deployed preparation/webhook and fail-closed presentation verified; positive production start unresolved");
        }finally{rmSync(join(root,label),{recursive:true,force:true});}
      });

    }
    if(!diagnosticNext)for(let iteration=1;iteration<=iterations;iteration++)for(const framework of focusedNextPositive?["next"]:focusedPositive?["node"]:["node","hono","next"]){
      const label=focusedStaleLease?"node24-stale-lease-diagnostic":focusedIdentity?"node24-identity-conflict-diagnostic":focusedClaims?"node24-claim-boundaries-diagnostic":focusedLateCancel?"node24-cancel-after-dispatch-diagnostic":focusedBrowserAck?"node24-browser-ack-loss-diagnostic":focusedRateLimit?"node24-rate-limit-diagnostic":focusedHistorical?"node24-historical-volume-diagnostic":focusedWitness?"node24-witness-response-diagnostic":focusedExpiry?"node24-expiry-controls-diagnostic":focusedMixed?"node24-mixed-ownership-diagnostic":focusedNextPositive?`${runtime}-next-deployed-positive-diagnostic`:`${runtime}-${framework}-deployed-positive-r${iteration}`;
      row(label,()=>{
        if(!runtimeReady)return {blocked:"isolated Docker PostgreSQL 16 prerequisite unavailable"};
        if(framework==="next"&&!nextAvailable)return {blocked:"locked Next archives unavailable"};
        const cwd=install(label,framework);
        try{
          const versionFile=join(evidence,label+"-versions.json");
          writeJSON(versionFile,{...readJSON(versionFile),runtime:v,posture:"deployed/test/offline-isolated",framework:framework==="node"?v:readJSON(versionFile).framework});
          const fixtures=["database.mjs","payment-evidence.mjs","stripe-offline-authority.mjs","deployed-financial-oracle.mjs","stripe-deployed-container.mjs",
            "stripe-deployed-rehearsal.mjs","stripe-deployed-remote.mjs","stripe-deployed-owner.mjs","stripe-deployed-client.mjs","stripe-deployed-server.mjs"];
          for(const f of fixtures)cpSync(join(fixture,f),join(cwd,f));
          cpSync(join(repo,"packages/core/test/unit/operations-support-fixture.mjs"),join(cwd,"operations-support-fixture.mjs"));
          cpSync(join(repo,"packages/core/src/infra/database/migrations/privacy-journal.sql"),join(cwd,"privacy-journal.sql"));
          if(framework==="next")mkdirSync(join(cwd,"app"));
          const cliResult=JSON.parse(run(label+"-init",join(cwd,"node_modules/.bin/rqxp"),["init","--yes","--framework",framework,"--provider","stripe","--json"],cwd,runtimeEnv));
          assert.equal(cliResult.code,"OK");
          const stdout=run(label+"-isolated",process.execPath,["stripe-deployed-container.mjs",framework,node,process.execPath,...(focusedStaleLease?["stale-lease"]:focusedIdentity?["identity-conflict"]:focusedClaims?["claim-boundaries"]:focusedLateCancel?["cancel-after-dispatch"]:focusedBrowserAck?["browser-ack-loss"]:focusedRateLimit?["rate-limit"]:focusedHistorical?["historical-volume"]:focusedWitness?["witness-after-response"]:focusedExpiry?["expiry-controls"]:focusedMixed?["mixed-ownership"]:focusedPositive?["hosted_page"]:[])],cwd,runtimeEnv,0,4_200_000);
          const receipts=stdout.split("\n").flatMap(l=>{try{return [JSON.parse(l)];}catch{return [];}}).filter(r=>r.fixture==="actual-deployed-financial-oracle"||r.fixture==="actual-deployed-cancellation-oracle"||r.fixture==="actual-deployed-mixed-ownership-oracle"||r.fixture==="actual-deployed-claim-boundary-oracle"||r.fixture==="actual-deployed-late-capture-oracle");
          assert.deepEqual(receipts.map(r=>r.scenario),focusedStaleLease?["stale-lease"]:focusedIdentity?["identity-conflict"]:focusedClaims?["before-claim-crash","journal-partial-crash","before-send-crash"]:focusedLateCancel?["cancel-after-dispatch"]:focusedBrowserAck?["browser-ack-loss"]:focusedRateLimit?["rate-limit"]:focusedHistorical?["historical-volume"]:focusedWitness?["witness-after-response"]:focusedExpiry?["missing-expiry","expired-expiry"]:focusedMixed?["mixed-ownership"]:focusedPositive?["hosted_page"]:["hosted_page","custom","redirect","lost","cancelled","known-only","response-loss"]);
          for(const r of receipts){assert.equal(r.runtime,v);assert.equal(r.framework,framework);assert.equal(r.syntheticOnly,true);assert.match(r.postgresVersion,/^16\d{4}$/);}
        }finally{rmSync(join(root,label),{recursive:true,force:true});}
      });
    }
  }
  row("actual-broken-export",()=>{
    const p=manifest.packages.find(x=>x.name==="@rooqx-pay/core"),dir=join(root,"broken-export");mkdirSync(dir);
    run("broken-export-unpack","tar",["-xzf",join(packs,p.filename),"-C",dir],root);
    const file=join(dir,"package/package.json"),meta=readJSON(file);meta.exports["."].import.default="./dist/missing.js";writeJSON(file,meta);
    const archive=join(root,"broken-export.tgz");run("broken-export-pack","tar",["-czf",archive,"-C",dir,"package"],root);
    assert.throws(()=>inspectPack(archive),/missing export/);
  });
  row("partial-install-recovery",()=>{
    const cwd=install("partial-candidate","node");const before=snapshot(cwd);const core=join(cwd,"node_modules/@rooqx-pay/core");
    renameSync(core,core+".missing");
    try{for(const bin of ["rqxp","rooqx-pay"]){
      const result=JSON.parse(run("partial-"+bin,join(cwd,"node_modules/.bin",bin),["init","--yes","--framework","node","--provider","stripe","--json"],cwd,{},1));assert.equal(result.code,"VERSION_MISMATCH");
    }assert.deepEqual(snapshot(cwd),before);}
    finally{renameSync(core+".missing",core);}
    const result=JSON.parse(run("partial-recovered",join(cwd,"node_modules/.bin/rqxp"),["init","--yes","--framework","node","--provider","stripe","--json"],cwd));
    assert.equal(result.code,"OK");assert(existsSync(join(cwd,"rqxp.server.ts")));rmSync(cwd,{recursive:true,force:true});
  });
  row("controlled-version-mismatch",()=>{
    const p=manifest.packages.find(p=>p.name==="@rooqx-pay/core"),variant=join(root,"variant");mkdirSync(variant);
    run("variant-unpack","tar",["-xzf",join(packs,p.filename),"-C",variant],root);
    const meta=join(variant,"package/package.json");writeJSON(meta,{...readJSON(meta),version:"9.9.9"});
    const artifact=join(root,"controlled-core-9.9.9.tgz");run("variant-pack","tar",["-czf",artifact,"-C",variant,"package"],root);
    const inspected=inspectPack(artifact);
    assert.throws(()=>validateSet(manifest.packages.map(x=>x.name===p.name?inspected:x)),/fixed set/);
    const cwd=install("mixed-candidate","node",{[p.name]:"file:"+artifact});
    const before=snapshot(cwd);
    const cli=(bin,tag)=>JSON.parse(run("mixed-"+tag,join(cwd,"node_modules/.bin",bin),["init","--yes","--framework","node","--provider","stripe","--json"],cwd,{},1));
    for(const bin of ["rqxp","rooqx-pay"])assert.equal(cli(bin,bin).code,"VERSION_MISMATCH");
    assert.deepEqual(snapshot(cwd),before,"mixed set must reject before creating project files");
  });
} catch(e){failed++;completed.push({id:"admission-or-setup",outcome:"fail",detail:redact(e.message)});console.error(redact(e.message));}
finally {
  rmSync(root,{recursive:true,force:true});
  writeJSON(join(evidence,"matrix-results.json"),completed);
  writeJSON(join(evidence,"cleanup.json"),{privateConsumerRootAbsent:!existsSync(root)});
  console.log("matrix",JSON.stringify(completed));process.exitCode=failed?1:0;
}
