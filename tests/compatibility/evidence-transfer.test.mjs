import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { packEvidence,verifyEvidence,generatedFiles } from "./evidence-transfer.mjs";
test("actual generated evidence set preserves JSON/YAML and rejects archive omission",()=>{
  const tmp=mkdtempSync(join(tmpdir(),"rqxp043-evidence-test-")),src=join(tmp,"source"),zip=join(tmp,"evidence.zip");
  try{
    mkdirSync(src);
    for(const name of ["package-inventory.json","framework-artifacts.json","example-coverage.json","matrix-run-scope.json","cleanup.json","partial-candidate-versions.json","mixed-candidate-versions.json","node24-next-local-r1-versions.json"])
      writeFileSync(join(src,name),"{}");
    for(const name of ["partial-candidate-lock.yaml","mixed-candidate-lock.yaml","node24-next-local-r1-lock.yaml"])
      writeFileSync(join(src,name),"lockfileVersion: 9\n");
    writeFileSync(join(src,"matrix-results.json"),JSON.stringify([{id:"node24-next-local-r1",outcome:"pass"}]));
    const cap="zQ_1234567".repeat(5).slice(0,43);
    writeFileSync(join(src,"matrix.log"),"actual generated log\nGET /api/pay/checkout/"+cap+" 200");
    const manifest=packEvidence(src,zip);
    assert.equal(manifest.generatedFileCount,generatedFiles(src).length);assert.deepEqual(manifest.missingRequired,[]);
    assert.deepEqual(verifyEvidence(src,zip),manifest);
    const transferred=execFileSync("unzip",["-p",zip,"matrix.log"],{encoding:"utf8"});
    assert(!transferred.includes(cap));assert.match(transferred,/checkout\/\[capability-redacted\] 200/);
    // Deliberately recreate the previous transfer omission.
    execFileSync("zip",["-q","-d",zip,"package-inventory.json"]);
    assert.throws(()=>verifyEvidence(src,zip),/omitted or added/);
    writeFileSync(join(src,"matrix.raw"),"raw");
    assert.throws(()=>generatedFiles(src),/unexpected\/raw\/private/);
  }finally{rmSync(tmp,{recursive:true,force:true});}
});
