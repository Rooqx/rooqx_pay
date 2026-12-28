import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtempSync,mkdirSync,copyFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";

/** Test-only package double for actual alias source; no packed CLI claim. */
function fixture(work){
  const root=mkdtempSync(join(tmpdir(),"rqxp-alias-native-"));
  try{
    const bin=join(root,"bin"),cli=join(root,"node_modules/@rooqx-pay/cli");
    mkdirSync(bin);mkdirSync(join(cli,"dist"),{recursive:true});
    const launcher=join(bin,"rqxp.js");
    copyFileSync(fileURLToPath(new URL("../bin/rqxp.js",import.meta.url)),launcher);
    const json=(path,value)=>writeFileSync(path,JSON.stringify(value));
    json(join(root,"package.json"),{name:"rqxp",version:"0.0.0",type:"module"});
    json(join(cli,"package.json"),{name:"@rooqx-pay/cli",version:"0.0.0",type:"module",exports:{import:"./dist/index.js",require:"./dist/index.cjs"}});
    writeFileSync(join(cli,"dist/index.cjs"),"module.exports={};");
    writeFileSync(join(cli,"dist/index.js"),'export async function runCli(args){console.log(JSON.stringify({args}));return 3;}');
    const run=(...args)=>spawnSync(process.execPath,[launcher,...args],{cwd:root,encoding:"utf8",timeout:5000});
    work(root,cli,run,json);
  }finally{rmSync(root,{recursive:true,force:true});}
}
test("thin alias delegates arguments and awaits returned exit",()=>fixture((_root,_cli,run)=>{
  const r=run("doctor","--json");
  assert.equal(r.status,3);assert.equal(r.stderr,"");assert.deepEqual(JSON.parse(r.stdout),{args:["doctor","--json"]});
}));
test("mismatched alias identity refuses before loading CLI implementation",()=>fixture((root,_cli,run,json)=>{
  json(join(root,"package.json"),{name:"different",version:"0.0.0",type:"module"});
  const r=run("doctor","--json");
  assert.equal(r.status,1);assert.equal(r.stderr,"");
  assert.deepEqual(JSON.parse(r.stdout),{ok:false,code:"VERSION_MISMATCH",message:"CLI installation is incomplete or incompatible."});
}));
test("missing import artifact and skewed installed metadata are fail closed",()=>fixture((_root,cli,run,json)=>{
  rmSync(join(cli,"dist/index.js"));
  assert.equal(JSON.parse(run("doctor","--json").stdout).code,"VERSION_MISMATCH");
  json(join(cli,"package.json"),{name:"@rooqx-pay/cli",version:"9.9.9",type:"module",exports:{require:"./dist/index.cjs"}});
  assert.equal(JSON.parse(run("doctor","--json").stdout).code,"VERSION_MISMATCH");
}));
