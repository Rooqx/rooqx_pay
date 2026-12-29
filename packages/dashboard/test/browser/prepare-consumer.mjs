import {execFileSync} from "node:child_process";
import {mkdirSync,readFileSync,writeFileSync,symlinkSync,realpathSync,readdirSync} from "node:fs";
import {join,resolve,dirname} from "node:path";
import {createRequire} from "node:module";
import {pathToFileURL} from "node:url";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
const source=realpathSync(process.argv[2]),root=resolve(process.argv[3]);
mkdirSync(root,{recursive:true});mkdirSync(join(root,"node_modules","@rooqx-pay"),{recursive:true});mkdirSync(join(root,"node_modules","@types"),{recursive:true});
for(const name of ["dashboard","core"]){
  execFileSync("pnpm",["pack","--pack-destination",root],{cwd:join(source,"packages",name),stdio:"inherit"});
  const tgz=readdirSync(root).find(f=>f.includes("rooqx-pay-"+name+"-")&&f.endsWith(".tgz"));assert(tgz);
  const dest=join(root,"node_modules","@rooqx-pay",name);mkdirSync(dest,{recursive:true});
  execFileSync("tar",["xzf",join(root,tgz),"-C",dest,"--strip-components=1"]);
  console.log("PACKED",name,tgz,createHash("sha256").update(readFileSync(join(root,tgz))).digest("hex"));
}
for(const name of ["react","react-dom","@types/react","@types/react-dom"]){
  symlinkSync(realpathSync(join(source,"packages/dashboard/node_modules",name)),join(root,"node_modules",name),"dir");
}
writeFileSync(join(root,"package.json"),JSON.stringify({private:true,type:"module"}));
const dep=join(root,"node_modules/@rooqx-pay/dashboard");
assert.match(readFileSync(join(dep,"dist/index.js"),"utf8"),/^[\"']use client[\"'];/);
assert.match(readFileSync(join(dep,"dist/index.cjs"),"utf8"),/^[\"']use client[\"'];/);
const require=createRequire(join(root,"package.json")),cjs=require("@rooqx-pay/dashboard");
assert.equal(typeof cjs.RooqxPayDashboard,"function");
const esm=await import(pathToFileURL(join(dep,"dist/index.js")));assert.equal(typeof esm.RooqxPayDashboard,"function");
const standalone=require("@rooqx-pay/dashboard/standalone"), standaloneEsm=await import(pathToFileURL(join(dep,"dist/standalone/index.js")));
for(const candidate of [standalone,standaloneEsm]){
  assert.throws(()=>candidate.standaloneAdminUI());
  assert.throws(()=>candidate.standaloneAdminUI({mode:"local_preview",environment:"live"}));
  assert(candidate.standaloneAdminUI({mode:"standalone",environment:"test"}));
}
const types=`import {RooqxPayDashboard} from "@rooqx-pay/dashboard"; import type {RooqxPayDashboardProps} from "@rooqx-pay/dashboard"; import "@rooqx-pay/dashboard/styles.css";
const props:RooqxPayDashboardProps={apiBaseUrl:"/api/pay/admin",environment:"test",sessionVersion:1}; const component:typeof RooqxPayDashboard=RooqxPayDashboard; void props;void component; import {standaloneAdminUI} from "@rooqx-pay/dashboard/standalone"; standaloneAdminUI({mode:"standalone",environment:"test"});
`;
for(const ext of ["mts","cts"])writeFileSync(join(root,"types."+ext),types);
execFileSync(process.execPath,[join(source,"node_modules/typescript/bin/tsc"),"--noEmit","--strict","--skipLibCheck","--noUncheckedSideEffectImports","--target","ES2022","--module","Node16","--moduleResolution","Node16",join(root,"types.mts"),join(root,"types.cts")],{cwd:root,stdio:"inherit"});
console.log("Packed CJS/ESM and typed CSS consumer passed; standalone validates explicit configuration.");
writeFileSync(join(root,"entry.tsx"),`import React from "react";import {createRoot} from "react-dom/client";import {RooqxPayDashboard} from "@rooqx-pay/dashboard";import "@rooqx-pay/dashboard/styles.css";
const root=createRoot(document.getElementById("root")!);let rev=1;let environment:("test"|"live"|undefined)=undefined;let apiBaseUrl="/api/pay/admin";
function render(){root.render(<RooqxPayDashboard apiBaseUrl={apiBaseUrl} environment={environment} sessionVersion={rev} onReauthenticate={()=>{window.__hostReauth=(window.__hostReauth??0)+1;}}/>);}
window.__rqxpSwitch=(newRev:number,newEnv?:("test"|"live"),newBase?:string)=>{rev=newRev;environment=newEnv;apiBaseUrl=newBase??"/api/pay/admin";render();};render();`);
const esbuild=createRequire(realpathSync(join(source,"node_modules/tsup/package.json")))("esbuild");
const build=await esbuild.build({entryPoints:[join(root,"entry.tsx")],bundle:true,format:"iife",platform:"browser",outfile:join(root,"client.js"),jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'},metafile:true,minify:false});
assert(!Object.keys(build.metafile.inputs).some(p=>p.includes("@rooqx-pay/core")||p.includes("/packages/core/")), "Core runtime must never enter client bundle");
const js=readFileSync(join(root,"client.js"),"utf8");
for(const marker of ["ROOQX_ADMIN_SECRET","pg_connect","postgresql://","node:crypto","createDatabaseClientFromConfig","dispatchRefund"])assert(!js.includes(marker),marker);
writeFileSync(join(root,"metafile.json"),JSON.stringify(build.metafile,null,2));
writeFileSync(join(root,"index.html"),`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Synthetic host</title><link rel="stylesheet" href="/host.css"><link rel="stylesheet" href="/client.css"></head><body><nav id="host-nav"><button class="host-button">Host menu</button></nav><main id="root"></main><script src="/client.js"></script></body></html>`);
writeFileSync(join(root,"host.css"),"body{margin:12px;font-family:system-ui;background:#f0f1f3}.host-button{width:143px;border:3px solid #ab49a0;background:#faf1fc;color:#522650;padding:6px}#host-nav{padding-bottom:12px}#root{max-width:1100px;margin:auto}");
console.log("Browser bundle from actual packed dashboard; core runtime and credential markers absent.");

for(const format of ["esm","cjs"]){
  const dir=join(root,"standalone-"+format);mkdirSync(dir,{recursive:true});
  const entry=join(root,"standalone-"+format+(format==="esm"?".mjs":".cjs"));
  const dashboard=format==="esm"?'import {standaloneAdminUI} from "@rooqx-pay/dashboard/standalone";':'const {standaloneAdminUI}=require("@rooqx-pay/dashboard/standalone");';
  writeFileSync(entry,dashboard+'import {createRoot} from "react-dom/client";import "@rooqx-pay/dashboard/styles.css";createRoot(document.getElementById("root")).render(standaloneAdminUI({mode:"standalone",environment:"test"}));');
  const result=await esbuild.build({entryPoints:[entry],bundle:true,platform:"browser",format:"iife",outfile:join(dir,"client.js"),metafile:true,define:{"process.env.NODE_ENV":'"production"'}});
  assert(!Object.keys(result.metafile.inputs).some(p=>p.includes("@rooqx-pay/core")||p.includes("/packages/core/")));
  const output=readFileSync(join(dir,"client.js"),"utf8");
  for(const marker of ["ROOQX_ADMIN_SECRET","postgresql://","node:crypto","createDatabaseClientFromConfig"])assert(!output.includes(marker),marker);
  assert(output.includes("X-RQXP-Session-Revision"));
  writeFileSync(join(dir,"index.html"),'<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="/client.css"><title>Standalone test</title></head><body><main id="root"></main><script src="/client.js"></script></body></html>');
  console.log("Packed standalone browser bundle",format);
}
