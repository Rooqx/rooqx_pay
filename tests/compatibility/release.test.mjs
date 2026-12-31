import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspectPack, validateSet, verifyStagedSet } from "./release.mjs";

const names = ["@rooqx-pay/core","@rooqx-pay/dashboard","@rooqx-pay/cli","rqxp"];
const staging = fileURLToPath(new URL("./stage.mjs", import.meta.url));
function pack(dir, name, version="0.0.0", bad=false) {
  const file=join(dir,name.replace(/^@/,"").replaceAll("/","-")+"-"+version+".tgz");
  const root=mkdtempSync(join(dir,"fixture-"));mkdirSync(join(root,"package","dist"),{recursive:true});
  const deps=name==="@rooqx-pay/dashboard"||name==="@rooqx-pay/cli"?{"@rooqx-pay/core":version}:name==="rqxp"?{"@rooqx-pay/cli":version}:{};
  const exports={".":{import:{types:"./dist/index.d.ts",default:bad?"./dist/missing.js":"./dist/index.js"},require:{types:"./dist/index.d.cts",default:"./dist/index.cjs"}}};
  writeFileSync(join(root,"package","package.json"),JSON.stringify({name,version,dependencies:deps,exports}));
  for(const f of ["index.d.ts","index.d.cts","index.js","index.cjs"]) writeFileSync(join(root,"package","dist",f),"// controlled fixture");
  assert.equal(spawnSync("tar",["-czf",file,"-C",root,"package"]).status,0);
  rmSync(root,{recursive:true,force:true});return file;
}
test("missing export, fixed package mismatch and integrity are rejected",()=>{
  const root=mkdtempSync(join(tmpdir(),"rqxp043-release-"));
  try {
    assert.throws(()=>inspectPack(pack(root,names[0],"9.9.9",true)),/missing export/);
    const files=names.map(n=>pack(root,n)), valid=files.map(inspectPack);
    assert.equal(validateSet(valid).version,"0.0.0");
    assert.throws(()=>validateSet([...valid.slice(0,3),inspectPack(pack(root,names[3],"9.9.9"))]),/fixed set/);
    const source=join(root,"manifest.json"),staged=join(root,"stage");mkdirSync(staged);
    writeFileSync(source,JSON.stringify(validateSet(valid)));
    const run=(...args)=>spawnSync(process.execPath,[staging,source,staged,...args],{encoding:"utf8"});
    assert.equal(run("--interrupt-after-first").status,75);
    assert.equal(readdirSync(staged).length,1);
    assert.throws(()=>verifyStagedSet(validateSet(valid),staged),/missing/);
    const first=join(staged,valid[0].filename), saved=readFileSync(first);writeFileSync(first,"tampered");
    assert.notEqual(run().status,0);
    assert.equal(readFileSync(first,"utf8"),"tampered","wrong artifact must not be overwritten");
    assert.equal(readdirSync(staged).length,1,"no new artifacts after integrity failure");
    writeFileSync(first,saved);
    assert.equal(run().status,0);
    verifyStagedSet(validateSet(valid),staged);
    assert.equal(run().status,0);
  } finally {rmSync(root,{recursive:true,force:true});}
});
