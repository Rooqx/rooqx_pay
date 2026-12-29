import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, writeFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repo=resolve(dirname(fileURLToPath(import.meta.url)),"../../../..");
const source=join(repo,"packages/cli/skill");
const store=process.env.RQXP_TEST_STORE;
assert.ok(store,"Set RQXP_TEST_STORE to the populated isolated store.");
const env={...process.env};
for(const key of Object.keys(env))if(/^(RQXP_|ROOQX_|STRIPE_|PAYSTACK_|FLUTTERWAVE_|ENCRYPTION_|DATABASE_URL$|CRON_SECRET$|NODE_ENV$|VERCEL)/.test(key))delete env[key];
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const manifest=JSON.parse(readFileSync(join(source,"manifest.json")));
const names={"@rooqx-pay/core":"core","@rooqx-pay/cli":"cli","rqxp":"rqxp"};
// Frozen production dependency graph from the existing packed contract.
const pinned={"kysely":"0.28.20","pg":"8.23.1","zod":"4.6.7","pg-connection-string":"2.14.1","pg-pool":"3.14.0","pg-protocol":"1.16.1","pg-types":"2.2.0","pgpass":"1.0.5","pg-cloudflare":"1.4.1","pg-int8":"1.0.1","postgres-array":"2.0.0","postgres-bytea":"1.0.1","postgres-date":"1.0.7","postgres-interval":"1.2.0","split2":"4.2.0","xtend":"4.0.2"};
function run(command,args,cwd){
  const r=spawnSync(command,args,{cwd,env,encoding:"utf8",timeout:120_000,maxBuffer:16*1024*1024});
  if(r.error)throw r.error;
  return r;
}
function ok(r){assert.equal(r.status,0,r.stdout+"\n"+r.stderr);}
function snapshot(root){
  const out={};
  function walk(dir,prefix){
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      if(!prefix&&entry.name==="node_modules")continue;
      const path=join(dir,entry.name),name=prefix+entry.name;
      if(entry.isDirectory()){out[name]="dir";walk(path,name+"/");}
      else if(entry.isSymbolicLink())out[name]="link:"+readlinkSync(path);
      else out[name]=digest(readFileSync(path));
    }
  }
  walk(root,"");return out;
}
function patch(path,text){
  // Installed tarball files can be hardlinks into the store. Replace locally.
  writeFileSync(path+".replacement",text);renameSync(path+".replacement",path);
}
function cli(cwd,bin,args,status,code){
  const r=run(join(cwd,"node_modules/.bin",bin),[...args,"--json"],cwd);
  assert.equal(r.stderr,"");
  const json=JSON.parse(r.stdout);
  assert.equal(r.status,status,r.stdout);assert.equal(json.code,code);
  assert.equal(json.ok,status===0);
  console.log(bin,args.join(" "),"=>",status,code);
  return json.data;
}
function checkTree(root){
  assert.deepEqual(readFileSync(join(root,".rqxp-guidance.json")),readFileSync(join(source,"manifest.json")));
  for(const [name,hash] of Object.entries(manifest.files)){
    const actual=readFileSync(join(root,name));
    assert.equal(digest(actual),hash);
    assert.deepEqual(actual,readFileSync(join(source,name)));
  }
  assert.deepEqual(readdirSync(root).sort(),[".rqxp-guidance.json","SKILL.md","references"]);
  assert.deepEqual(readdirSync(join(root,"references")).sort(),Object.keys(manifest.files).filter(n=>n.startsWith("references/")).map(n=>n.slice(11)).sort());
}
test("real packed guidance from both clean launcher consumers",async t=>{
  const temp=mkdtempSync(join(tmpdir(),"rqxp-041-guidance-"));
  try{
    const packs=join(temp,"packs");mkdirSync(packs);
    const archives={};
    for(const [name,dir] of Object.entries(names)){
      ok(run("pnpm",["pack","--pack-destination",packs],join(repo,"packages",dir)));
      archives[name]="file:"+join(packs,(dir==="rqxp"?"rqxp":"rooqx-pay-"+dir)+"-"+manifest.coreVersion+".tgz");
    }
    function install(label){
      const cwd=join(temp,label);mkdirSync(cwd);
      writeFileSync(join(cwd,"package.json"),JSON.stringify({name:label,version:"1.0.0",private:true,type:"module",dependencies:archives}));
      writeFileSync(join(cwd,"pnpm-workspace.yaml"),"autoInstallPeers: false\noverrides:\n"+Object.entries({...pinned,...archives}).map(([n,v])=>`  "${n}": "${v}"\n`).join(""));
      ok(run("pnpm",["install","--offline","--ignore-scripts","--no-optional","--store-dir",store],cwd));
      for(const name of Object.keys(names))assert.ok(realpathSync(join(cwd,"node_modules",name)).startsWith(cwd+"/node_modules/.pnpm/"));
      return cwd;
    }
    for(const bin of ["rqxp","rooqx-pay"])await t.test(bin+" actual assets, preview, repeat, mirror, conflict and mixed versions",()=>{
      const cwd=install("guidance-"+bin);
      const installed=join(realpathSync(join(cwd,"node_modules/@rooqx-pay/cli")),"skill");
      assert.deepEqual(readFileSync(join(installed,"manifest.json")),readFileSync(join(source,"manifest.json")));
      for(const file of Object.keys(manifest.files))assert.deepEqual(readFileSync(join(installed,file)),readFileSync(join(source,file)));
      const agent=join(cwd,".agents/skills/rooqx-pay"),mirror=join(cwd,".claude/skills/rooqx-pay");
      const args=["init","--framework","node","--provider","stripe"];
      const empty=snapshot(cwd);
      const doctor=cli(cwd,bin,["doctor"],3,"UNAVAILABLE");
      assert.equal(doctor.checks.find(c=>c.check==="guidance").status,"pass");
      assert.equal(doctor.checks.find(c=>c.check==="connectivity").status,"unavailable");
      const preview=cli(cwd,bin,[...args,"--preview"],0,"OK");
      assert.equal(preview.guidance,"pass");
      assert.equal(preview.preview,true);
      assert.ok(preview.changes.some(c=>c.path===".agents/skills/rooqx-pay/SKILL.md"&&c.action==="create"));
      assert.deepEqual(snapshot(cwd),empty);
      const sync=cli(cwd,bin,["skill:sync","--preview","--mirror"],0,"OK");
      assert.equal(sync.preview,true);assert.deepEqual(snapshot(cwd),empty);
      const init=cli(cwd,bin,[...args,"--yes"],0,"OK");
      assert.equal(init.guidance,"pass");assert.equal(init.migration,"not_run");
      checkTree(agent);assert.ok(!existsSync(mirror));
      const initialized=snapshot(cwd);
      assert.ok(cli(cwd,bin,[...args,"--yes"],0,"OK").changes.every(c=>c.action==="unchanged"));
      assert.ok(cli(cwd,bin,["skill:sync"],0,"OK").changes.every(c=>c.action==="unchanged"));
      assert.deepEqual(snapshot(cwd),initialized);
      cli(cwd,bin,["skill:sync","--mirror"],0,"OK");checkTree(agent);checkTree(mirror);
      assert.ok(cli(cwd,bin,["skill:sync","--mirror"],0,"OK").changes.every(c=>c.action==="unchanged"));
      const complete=snapshot(cwd);
      const path=join(agent,"SKILL.md");
      patch(path,"merchant edit");
      const edited=snapshot(cwd);
      for(const flags of [[],["--preview"]])cli(cwd,bin,["skill:sync","--mirror",...flags],1,"LOCAL_CONFLICT");
      assert.deepEqual(snapshot(cwd),edited);checkTree(mirror);
      patch(path,readFileSync(join(source,"SKILL.md")));assert.deepEqual(snapshot(cwd),complete);
      const ref=join(agent,"references/store.md"),outside=join(temp,"outside-"+bin);
      writeFileSync(outside,"outside untouched");rmSync(ref);symlinkSync(outside,ref);
      const linked=snapshot(cwd);
      cli(cwd,bin,["skill:sync","--mirror"],1,"LOCAL_CONFLICT");assert.deepEqual(snapshot(cwd),linked);
      assert.equal(readFileSync(outside,"utf8"),"outside untouched");
      rmSync(ref);writeFileSync(ref,readFileSync(join(source,"references/store.md")));
      assert.deepEqual(snapshot(cwd),complete);
      // Tamper with copies in this consumer only, verify no project changes.
      const meta=join(installed,"manifest.json"),asset=join(installed,"SKILL.md");
      const original=readFileSync(meta),originalAsset=readFileSync(asset);
      patch(meta,JSON.stringify({...manifest,coreVersion:"9.9.9"}));
      cli(cwd,bin,["skill:sync"],1,"VERSION_MISMATCH");
      assert.equal(cli(cwd,bin,["doctor"],1,"CONFIG_INVALID").checks.find(c=>c.check==="guidance").status,"fail");
      patch(meta,original);patch(asset,"tampered");
      cli(cwd,bin,["skill:sync","--preview"],1,"ASSET_INVALID");
      cli(cwd,bin,[...args,"--yes"],1,"ASSET_INVALID");
      assert.deepEqual(snapshot(cwd),complete);
      patch(asset,originalAsset);
      const coreMeta=join(realpathSync(join(cwd,"node_modules/@rooqx-pay/core")),"package.json"),coreOriginal=readFileSync(coreMeta);
      patch(coreMeta,JSON.stringify({...JSON.parse(coreOriginal),version:"9.9.9"}));
      cli(cwd,bin,["skill:sync"],1,"VERSION_MISMATCH");
      cli(cwd,bin,[...args,"--yes"],1,"VERSION_MISMATCH");
      assert.deepEqual(snapshot(cwd),complete);patch(coreMeta,coreOriginal);
      checkTree(agent);checkTree(mirror);
    });
    await t.test("direct sync in a new consumer; real missing and undeclared references fail without writes",()=>{
      const cwd=install("guidance-direct-sync");
      const before=snapshot(cwd);
      const installed=join(realpathSync(join(cwd,"node_modules/@rooqx-pay/cli")),"skill");
      const ref=join(installed,"references/store.md"),original=readFileSync(ref);
      rmSync(ref);
      cli(cwd,"rqxp",["skill:sync"],1,"ASSET_INVALID");
      assert.deepEqual(snapshot(cwd),before);
      writeFileSync(ref,original);
      const extra=join(installed,"references/undeclared.md");
      writeFileSync(extra,"unlisted");
      cli(cwd,"rooqx-pay",["skill:sync","--preview"],1,"ASSET_INVALID");
      assert.deepEqual(snapshot(cwd),before);rmSync(extra);
      cli(cwd,"rqxp",["skill:sync"],0,"OK");
      checkTree(join(cwd,".agents/skills/rooqx-pay"));
      assert.ok(!existsSync(join(cwd,".claude")));
      assert.ok(!existsSync(join(cwd,"rqxp.server.ts")));
    });
    await t.test("every executable reference snippet runs against installed public packages",()=>{
      const cwd=install("guidance-examples");
      const skill=join(realpathSync(join(cwd,"node_modules/@rooqx-pay/cli")),"skill");
      const files=[];
      for(const name of Object.keys(manifest.files)){
        const md=readFileSync(join(skill,name),"utf8");
        for(const [i,match] of [...md.matchAll(/^```(ts|sh)\n([\s\S]*?)^```$/gm)].entries()){
          if(match[1]==="ts"){
            const file=name.split("/").at(-1).replace(".md","")+"-"+i+".ts";
            writeFileSync(join(cwd,file),match[2]);files.push(file);
            console.log("extracted TypeScript example:",name,file);
          }else{
            for(const line of match[2].trim().split("\n")){
              const [command,...args]=line.split(" ");
              assert.equal(command,"pnpm");assert.equal(args[0],"exec");
              const r=run(command,args,cwd);
              const expected=args.includes("doctor")?3:0;
              assert.equal(r.status,expected,r.stdout+r.stderr);
              if(args.includes("--json"))assert.equal(JSON.parse(r.stdout).ok,expected===0);
              else assert.equal(r.stdout.trim(),manifest.coreVersion);
              console.log("documented command",line,"=>",r.status);
            }
          }
        }
      }
      assert.equal(files.length,3);
      const tsc=join(repo,"node_modules/.bin/tsc");
      ok(run(tsc,["--noEmit","--strict","--skipLibCheck","--module","nodenext","--moduleResolution","nodenext","--target","es2022","--types","node","--typeRoots",join(repo,"node_modules/@types"),...files],cwd));
      console.log("all extracted TypeScript snippets typecheck against installed tarball declarations");
      // Execute the extracted code through the real public SDK. Denial before
      // database access is intentional: this is not a settlement or provider test.
      const example=files.find(f=>f.startsWith("installation-")),orders=files.find(f=>f.startsWith("store-")),receipts=files.find(f=>f.startsWith("receipts-"));
      writeFileSync(join(cwd,"exercise.ts"),`
import assert from "node:assert/strict";
import {composeTestPay} from "./${example}";
import {approvedInput,prepareOrder} from "./${orders}";
import {readReceipt,mayAccessFeature} from "./${receipts}";
import type {PayConfig} from "@rooqx-pay/core";
const customerId="018e2790-373e-7000-8000-000000000004";
const config:PayConfig={environment:"test",deployment:"local",database:"postgres://fixture:fixture@127.0.0.1:1/fixture",
projectId:"018e2790-373e-7000-8000-000000000001",
privacy:{installationId:"fixture-install",readinessNonce:"018e2790-373e-7000-8000-000000000002"},
appOrigin:"http://127.0.0.1:30410",allowedDestinations:["/receipt","/cart"],
providers:[{provider:"stripe",accountId:"018e2790-373e-7000-8000-000000000003",merchantRef:"acct_fixture"}],
routing:{fallback:"stripe"},
authorize:request=>{seen.push(request.operation);return null;}};
const seen:string[]=[];
const pay=composeTestPay(config);
try{
  const quote={customerId,orderId:"order-123",revision:1,commandId:"checkout:order-123:1",expiresAt:new Date(Date.now()+60000),currency:"USD" as const,
    lines:[{lineId:"shirts",sku:"shirt",quantity:2,unitAmountMinor:2500,discountMinor:500,taxMinor:450},{lineId:"book",sku:"book",quantity:1,unitAmountMinor:1500,discountMinor:0,taxMinor:150}],
    shippingMinor:800,shippingTaxMinor:0,totalMinor:7400};
  assert.equal(approvedInput(quote).amountMinor,7400);
  assert.deepEqual(approvedInput(quote),approvedInput(quote));
  await assert.rejects(()=>prepareOrder(pay,quote));
  await assert.rejects(()=>readReceipt(pay,{customerId,sessionId:"018e2790-373e-7000-8000-000000000005",orderReference:quote.orderId,orderRevision:1}));
  await assert.rejects(()=>mayAccessFeature(pay,customerId,"download"));
  assert.deepEqual(seen,["checkout.create","checkout.getSession","entitlements.check"]);
  await assert.rejects(()=>prepareOrder(pay,{...quote,totalMinor:1}));
  assert.equal(seen.length,3,"invalid total must be refused before authorization");
  assert.throws(()=>composeTestPay({...config,environment:"live"}));
}finally{await pay.close();}
console.log("real SDK quote validation, authorization denial, receipt/access denial and live guard verified");
`);
      ok(run(tsc,["--noEmit","--strict","--skipLibCheck","--module","nodenext","--moduleResolution","nodenext","--target","es2022","--allowImportingTsExtensions","--types","node","--typeRoots",join(repo,"node_modules/@types"),"exercise.ts"],cwd));
      const r=run(process.execPath,["exercise.ts"],cwd);ok(r);console.log(r.stdout.trim());
    });
  }finally{rmSync(temp,{recursive:true,force:true});}
});
