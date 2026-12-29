import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync, rmSync, symlinkSync, readdirSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const repo=resolve(dirname(fileURLToPath(import.meta.url)),"../../..");
const store=process.env.RQXP_TEST_STORE;
assert.ok(store,"Set RQXP_TEST_STORE to the populated workspace store.");
const env={...process.env};
for(const key of Object.keys(env))if(/^(RQXP_|ROOQX_|STRIPE_|PAYSTACK_|FLUTTERWAVE_|ENCRYPTION_|DATABASE_URL$|CRON_SECRET$|NODE_ENV$|VERCEL)/.test(key))delete env[key];
const temp=mkdtempSync(join(tmpdir(),"rqxp-039-fix-"));
const packs=join(temp,"packs");mkdirSync(packs);
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const names={"@rooqx-pay/core":"rooqx-pay-core-0.0.0.tgz","@rooqx-pay/cli":"rooqx-pay-cli-0.0.0.tgz","rqxp":"rqxp-0.0.0.tgz"};
const archives=Object.fromEntries(Object.entries(names).map(([name,file])=>[name,"file:"+join(packs,file)]));
// Same frozen runtime resolution as the original packed suite; these pins apply to disposable consumers only.
const pins={"kysely":"0.28.20","pg":"8.23.1","zod":"4.6.7","pg-connection-string":"2.14.1","pg-pool":"3.14.0","pg-protocol":"1.16.1","pg-types":"2.2.0","pgpass":"1.0.5","pg-cloudflare":"1.4.1","pg-int8":"1.0.1","postgres-array":"2.0.0","postgres-bytea":"1.0.1","postgres-date":"1.0.7","postgres-interval":"1.2.0","split2":"4.2.0","xtend":"4.0.2","next":"15.5.31","react":"19.3.1","react-dom":"19.3.1","@next/env":"15.5.31","@swc/helpers":"0.5.15","caniuse-lite":"1.0.30001833","postcss":"8.4.31","styled-jsx":"5.1.6","tslib":"2.9.1","scheduler":"0.28.0","nanoid":"3.3.20","source-map-js":"1.3.0"};
function run(command,args,cwd,extra={}){
  const r=spawnSync(command,args,{cwd,env:{...env,...extra},encoding:"utf8",timeout:120_000,maxBuffer:16*1024*1024});
  if(r.error)throw r.error;
  return r;
}
function ok(r){assert.equal(r.status,0,r.stderr+"\n"+r.stdout);}
function install(name,next=false){
  const cwd=join(temp,name);mkdirSync(cwd);
  const localNext="file:"+join(packs,"next-15.5.31.tgz"),localEnv="file:"+join(packs,"next-env-15.5.31.tgz");
  const deps={...archives,...(next?{next:localNext,react:"19.3.1","react-dom":"19.3.1"}:{})};
  writeFileSync(join(cwd,"package.json"),JSON.stringify({name,private:true,version:"1.0.0",type:"module",dependencies:deps}));
  writeFileSync(join(cwd,"pnpm-workspace.yaml"),"autoInstallPeers: false\noverrides:\n"+Object.entries({...pins,...archives,...(next?{next:localNext,"@next/env":localEnv}:{})}).map(([k,v])=>`  "${k}": "${v}"\n`).join(""));
  const r=run("pnpm",["install","--offline","--ignore-scripts","--no-optional","--store-dir",store],cwd);ok(r);
  for(const n of [...Object.keys(archives),...(next?["next"]:[])])assert.ok(realpathSync(join(cwd,"node_modules",n)).startsWith(cwd+"/node_modules/.pnpm/"));
  return cwd;
}
function cli(cwd,args,expectedStatus,code,extra={},bin="rqxp"){
  const r=run(join(cwd,"node_modules/.bin",bin),[...args,"--json"],cwd,extra);
  // Do not echo a failing invocation's raw output, which could contain the synthetic secret.
  assert.equal(r.stderr.length,0,"CLI stderr must be empty in JSON mode.");
  assert.equal(r.status,expectedStatus);
  const value=JSON.parse(r.stdout);
  assert.equal(value.code,code);assert.equal(value.ok,expectedStatus===0);
  for(const candidate of Object.values(extra))if(candidate)assert.ok(!r.stdout.includes(candidate),"Synthetic credential appeared in output.");
  return {value,stdout:r.stdout};
}
function put(cwd,path,text="existing"){mkdirSync(dirname(join(cwd,path)),{recursive:true});writeFileSync(join(cwd,path),text);}
function snapshot(cwd){
  const result={};
  const walk=(dir,prefix)=>{
    for(const entry of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      if(!prefix&&entry.name==="node_modules")continue;
      const relative=prefix+entry.name, path=join(dir,entry.name);
      if(entry.isDirectory()){result[relative]="directory";walk(path,relative+"/");}
      else if(entry.isSymbolicLink())result[relative]="link:"+readlinkSync(path);
      else result[relative]=digest(readFileSync(path));
    }
  };walk(cwd,"");return result;
}
function fixtureGuidance(cwd){
  const skill=join(realpathSync(join(cwd,"node_modules/@rooqx-pay/cli")),"skill");
  // Replace only this fresh consumer's installed copy, never a store hardlink.
  rmSync(skill,{recursive:true});mkdirSync(skill);
  const source="# Synthetic guidance only\n";
  writeFileSync(join(skill,"SKILL.md"),source,{flag:"wx"});
  writeFileSync(join(skill,"manifest.json"),JSON.stringify({coreVersion:"0.0.0",files:{"SKILL.md":digest(source)}}),{flag:"wx"});
}
function startup(cwd,extra){
  // Exercise actual packed public constructor without invoking a payment, DB query,
  // scheduler or provider. Configuration-only recovery binding throws if called.
  const script=`const {createPay}=require("@rooqx-pay/core");
(async()=>{
 const projectId="018f6b23-f124-7abc-8abc-0123456789ab",privacy={installationId:"synthetic",readinessNonce:"018f6b23-f124-7abc-8abc-0123456789ac"};
 let pay;
 try{
 const cron=process.env.RQXP_CRON_SECRET!==undefined,vercel=process.env.CRON_SECRET!==undefined;
 pay=createPay({projectId,environment:"test",deployment:"local",database:"postgresql://localhost/test",privacy,appOrigin:"http://localhost",authorize:()=>null,
 admin:{mode:process.env.ROOQX_ADMIN_SECRET===undefined?"disabled":"standalone"},
 ...(cron?{cron:{enabled:true}}:{}),...(vercel?{vercelCron:{enabled:true}}:{}),
 ...(cron||vercel?{recovery:{...privacy,projectId,environment:"test",reconcile:async()=>{throw Error("must not run");}}}:{}),
 ...(process.env.ENCRYPTION_KEY!==undefined||process.env.ENCRYPTION_KEYS!==undefined?{vault:{enabled:true}}:{})});
 await pay.close();console.log("accepted");
 }catch{console.log("rejected");}
})()`;
  const r=run(process.execPath,["-e",script],cwd,extra);
  assert.equal(r.status,0);assert.equal(r.stderr.length,0);assert.ok(["accepted","rejected"].includes(r.stdout.trim()));
  for(const value of Object.values(extra))if(value)assert.ok(!r.stdout.includes(value));
  return r.stdout.trim();
}
function adminCase(cwd,label,extra,accepted){
  const result=cli(cwd,["doctor"],accepted?3:1,accepted?"UNAVAILABLE":"CONFIG_INVALID",extra);
  assert.equal(result.value.data.checks.find(x=>x.check==="operator_secret_configuration").status,accepted?"pass":"fail",label);
  assert.equal(result.value.data.checks.find(x=>x.check==="scheduler_authentication").status,"unavailable");
  assert.equal(result.value.data.checks.find(x=>x.check==="admin_posture").status,"unavailable");
  assert.equal(startup(cwd,extra),accepted?"accepted":"rejected",label);
}
test("Correction 01: actual offline-packed consumer regressions",async t=>{
  try{
    for(const name of ["core","cli","rqxp"])ok(run("pnpm",["pack","--pack-destination",packs],join(repo,"packages",name)));
    const nextRoot=realpathSync(join(repo,"apps/playground/node_modules/next")),nextEnv=realpathSync(join(nextRoot,"../@next/env"));
    for(const [dir,file] of [[nextRoot,"next-15.5.31.tgz"],[nextEnv,"next-env-15.5.31.tgz"]])ok(run("tar",["--format=ustar","--hard-dereference","-czf",join(packs,file),"--transform","s,^\\.,package,","-C",dir,"."],temp));
    const collision=install("next-collision",true);
    fixtureGuidance(collision);
    const marker="SYNTHETIC_SECRET_MARKER_93";
    const args=["init","--provider","stripe"];
    await t.test("app and src/app route collisions fail closed without any writes in preview or execution",()=>{
      const cwd=collision;
      for(const prefix of ["","src/"]){
        const app=prefix+"app";
        const cases=[
          app+"/api/pay/[..."+marker+"]/route.ts",
          app+"/api/pay/[[...payments]]/route.ts",
          app+"/api/pay/[...rqxp]/route.js",
          app+"/api/pay/[...rqxp]/route.tsx",
          app+"/api/pay/[...rqxp]/page.tsx",
          app+"/api/pay/[...rqxp]/route.mts",
          app+"/api/pay/scheduled/reconcile/route.ts",
          app+"/api/pay/scheduled/reconcile/route.js",
          app+"/api/pay/scheduled/[...other]/route.ts",
          app+"/(payments)/api/pay/[...existing]/route.ts",
          app+"/api/(group)/pay/scheduled/reconcile/route.ts",
          app+"/@slot/api/pay/[...existing]/route.ts",
          app+"/api/[...existing]/route.ts",
          app+"/api/pay/checkout/route.ts",
          prefix+"pages/api/pay/[...old].js",
          prefix+"pages/api/pay/scheduled/reconcile.ts",
          prefix+"pages/api/pay/_health.ts"
        ];
        for(const file of cases){
          mkdirSync(join(cwd,app),{recursive:true});put(cwd,file,"// "+marker);
          const before=snapshot(cwd);
          for(const mode of ["--preview","--yes"]){
            const r=cli(cwd,[...args,mode],1,"LOCAL_CONFLICT");
            assert.ok(!r.stdout.includes(marker));
            assert.deepEqual(snapshot(cwd),before,"Conflict changed the consumer filesystem.");
            for(const path of [prefix+"rqxp.server.ts",prefix+"rqxp.scheduler.ts",".env.rqxp.example",".agents",".claude"])assert.ok(!existsSync(join(cwd,path)));
          }
          for(const path of ["app","src","pages"])rmSync(join(cwd,path),{recursive:true,force:true});
        }
      }
    });
    await t.test("symlink route ambiguity and actual file preservation",()=>{
      const cwd=collision;
      const outside=join(temp,"outside");mkdirSync(outside);put(outside,"route.ts","unchanged");
      mkdirSync(join(cwd,"app/api/pay"),{recursive:true});
      symlinkSync(outside,join(cwd,"app/api/pay/[...existing]"),"dir");
      const before=snapshot(cwd);
      for(const mode of ["--preview","--yes"])cli(cwd,[...args,mode],1,"LOCAL_CONFLICT");
      assert.deepEqual(snapshot(cwd),before);assert.equal(readFileSync(join(outside,"route.ts"),"utf8"),"unchanged");
      rmSync(join(cwd,"app"),{recursive:true,force:true});
    });
    const cwd=install("next-real-guidance",true);
    await t.test("unrelated routes and identical generated rerun; real Next route order",()=>{
      put(cwd,"app/(shop)/api/orders/route.ts","existing");
      put(cwd,"app/shop/[id]/page.tsx","existing");
      put(cwd,"pages/api/catalog.ts","existing");
      const before=snapshot(cwd);
      cli(cwd,[...args,"--preview"],0,"OK");assert.deepEqual(snapshot(cwd),before);
      cli(cwd,[...args,"--yes"],0,"OK");
      const after=snapshot(cwd);
      for(const [path,value] of Object.entries(before))assert.equal(after[path],value);
      assert.ok(existsSync(join(cwd,".agents/skills/rooqx-pay/SKILL.md")));
      const probe=`const {getSortedRoutes}=require("next/dist/shared/lib/router/utils/sorted-routes.js");
const {normalizeAppPath}=require("next/dist/shared/lib/router/utils/app-paths.js");
const paths=["/api/pay/[...rqxp]/route","/api/pay/scheduled/reconcile/route","/(shop)/api/orders/route","/shop/[id]/page"].map(normalizeAppPath);
console.log(JSON.stringify(getSortedRoutes(paths)))`;
      const r=run(process.execPath,["-e",probe],cwd);ok(r);
      const sorted=JSON.parse(r.stdout);
      assert.ok(sorted.includes("/api/pay/[...rqxp]")&&sorted.includes("/api/pay/scheduled/reconcile"));
      assert.ok(sorted.indexOf("/api/pay/scheduled/reconcile")<sorted.indexOf("/api/pay/[...rqxp]"));
      const rerun=cli(cwd,[...args,"--yes"],0,"OK");
      assert.ok(rerun.value.data.changes.every(x=>x.action==="unchanged"));
      assert.deepEqual(snapshot(cwd),after);
      // Alternate route extension after a successful init must not be silently tolerated.
      put(cwd,"app/api/pay/scheduled/reconcile/route.jsx","existing");
      const conflict=snapshot(cwd);cli(cwd,[...args,"--yes"],1,"LOCAL_CONFLICT");assert.deepEqual(snapshot(cwd),conflict);
    });
    await t.test("src/app clean generated paths sort, rerun and preserve protected prefix",()=>{
      const src=install("next-src-control",true);
      put(src,"src/app/(shop)/api/orders/route.ts");
      cli(src,[...args,"--yes"],0,"OK");
      const before=snapshot(src);
      assert.ok(existsSync(join(src,"src/app/api/pay/[...rqxp]/route.ts")));
      assert.ok(existsSync(join(src,"src/app/api/pay/scheduled/reconcile/route.ts")));
      cli(src,[...args,"--yes"],0,"OK");assert.deepEqual(snapshot(src),before);
      const r=run(process.execPath,["-e",'const {getSortedRoutes}=require("next/dist/shared/lib/router/utils/sorted-routes.js");console.log(JSON.stringify(getSortedRoutes(["/api/pay/[...rqxp]","/api/pay/scheduled/reconcile","/api/orders"])))'],src);
      ok(r);assert.ok(JSON.parse(r.stdout).includes("/api/pay/scheduled/reconcile"));
    });
    await t.test("canonical standalone key encodings, bounds and diversity match packed core constructor",()=>{
      const material=n=>Buffer.from(Array.from({length:n},(_,i)=>(251+i*13)%256));
      const key=material(32),long=material(128);
      const b64url=key.toString("base64url"),b64=key.toString("base64"),hex=key.toString("hex");
      for(const [label,value] of [["hex",hex],["uppercase hex",hex.toUpperCase()],["base64",b64],["base64url",b64url],["maximum bytes hex",long.toString("hex")],["maximum bytes base64url",long.toString("base64url")],["maximum bytes base64",long.toString("base64")]])adminCase(cwd,label,{ROOQX_ADMIN_SECRET:value},true);
      const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const noncanonical=b64url.slice(0,-1)+alphabet[alphabet.indexOf(b64url.at(-1))+1];
      const standard="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const noncanonical64=b64.slice(0,-2)+standard[standard.indexOf(b64.at(-2))+1]+"=";
      const invalid=[
        ["16 decoded bytes hex","0123456789abcdef".repeat(2)],
        ["31 decoded bytes",material(31).toString("base64url")],
        ["129 decoded bytes",material(129).toString("base64")],
        ["noncanonical base64url unused bits",noncanonical],
        ["noncanonical base64 unused bits",noncanonical64],
        ["base64url padded",b64url+"="],
        ["insufficient byte diversity",Buffer.from(Array.from({length:32},(_,i)=>i%8)).toString("hex")],
        ["whitespace",hex+" "],["human password","Synthetic-humans-only-password-123456789"],["empty",""]
      ];
      for(const [label,value] of invalid)adminCase(cwd,label,{ROOQX_ADMIN_SECRET:value},false);
    });
    await t.test("cron text remains separate, equivalent admin/vault/cron reuse fails and unknown probes stay unavailable",()=>{
      const key=Buffer.from(Array.from({length:32},(_,i)=>(251+i*13)%256)),different=Buffer.from(Array.from({length:32},(_,i)=>(3+i*7)%256));
      const hex=key.toString("hex"),b64=key.toString("base64"),url=key.toString("base64url");
      const cron="0123456789abcdef".repeat(2);
      adminCase(cwd,"cron text that is not eligible standalone material",{RQXP_CRON_SECRET:cron},true);
      adminCase(cwd,"distinct admin and cron text",{ROOQX_ADMIN_SECRET:url,RQXP_CRON_SECRET:cron,CRON_SECRET:"Independent-cron-text-987654321012345"},true);
      adminCase(cwd,"short cron secret",{RQXP_CRON_SECRET:"short"},false);
      adminCase(cwd,"duplicate cron strings",{RQXP_CRON_SECRET:cron,CRON_SECRET:cron},false);
      adminCase(cwd,"same admin/cron text",{ROOQX_ADMIN_SECRET:url,RQXP_CRON_SECRET:url},false);
      adminCase(cwd,"same bytes different admin/cron encoding",{ROOQX_ADMIN_SECRET:hex,CRON_SECRET:b64},false);
      adminCase(cwd,"same admin/vault bytes",{ROOQX_ADMIN_SECRET:url,ENCRYPTION_KEY:b64},false);
      adminCase(cwd,"same admin/versioned vault bytes",{ROOQX_ADMIN_SECRET:hex,ENCRYPTION_KEYS:"2:"+b64},false);
      adminCase(cwd,"distinct admin/vault keys",{ROOQX_ADMIN_SECRET:url,ENCRYPTION_KEY:different.toString("base64")},true);
      // Core checks canonical vault reuse for cron; diagnostic conservatively rejects visible equivalent encodings too.
      adminCase(cwd,"same canonical cron/vault key",{RQXP_CRON_SECRET:b64,ENCRYPTION_KEY:b64},false);
      const r=cli(cwd,["doctor"],1,"CONFIG_INVALID",{CRON_SECRET:url,ENCRYPTION_KEY:b64},"rooqx-pay");
      assert.equal(r.value.data.checks.find(x=>x.check==="operator_secret_configuration").status,"fail");
    });
  }finally{rmSync(temp,{recursive:true,force:true});}
});
