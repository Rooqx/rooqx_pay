import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname,join,resolve,relative,sep } from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST="RQXP043-EVIDENCE-MANIFEST.json";
const json=p=>JSON.parse(readFileSync(p,"utf8"));
const sha=b=>createHash("sha256").update(b).digest("hex");
const safeSuffix=/\.(?:log|exit|status|command|blocked|json|yaml|txt|start|end|identity|tsv)$/;
/** Enumerate every generated evidence file. Never silently filter unknown data. */
export function generatedFiles(root){
  const found=[];
  function walk(dir){
    for(const e of readdirSync(dir,{withFileTypes:true})){
      const p=join(dir,e.name),rel=relative(root,p).split(sep).join("/");
      assert(!e.isSymbolicLink(),"symlink in evidence: "+rel);
      if(e.isDirectory()){walk(p);continue;}
      assert(e.isFile()&&safeSuffix.test(e.name)&&!e.name.startsWith(".")&&e.name!==MANIFEST,"unexpected/raw/private evidence: "+rel);
      found.push(rel);
    }
  }
  walk(root);
  return found.sort();
}
/** Required structural receipts are independent of whether the financial gate passes. */
export function requiredMissing(root,files){
  const required=["package-inventory.json","framework-artifacts.json","example-coverage.json","matrix-run-scope.json","matrix-results.json","cleanup.json"];
  const matrix=join(root,"matrix-results.json");
  if(existsSync(matrix)){
    for(const row of json(matrix)){
      if(row.outcome==="not_run"||row.id.endsWith("-positive-production-start"))continue;
      if(/^(?:node24|node22-min)-(?:node|hono|next)-deployed-positive-r[12]$/.test(row.id)){
        if(row.outcome!=="blocked")required.push(row.id+"-versions.json",row.id+"-lock.yaml",row.id+"-isolated.log");
        continue;
      }
      if(/^(?:node24|node22-min)-(?:node|hono|next-(?:local|deployed|denial))-r[12]$/.test(row.id))
        required.push(row.id+"-versions.json",row.id+"-lock.yaml");
    }
    required.push("partial-candidate-versions.json","partial-candidate-lock.yaml","mixed-candidate-versions.json","mixed-candidate-lock.yaml");
  }
  return [...new Set(required)].filter(f=>!files.includes(f)).sort();
}
const sanitize=(buffer,source,privateRoots=[])=>{
  let text=buffer.toString("utf8");
  assert(Buffer.from(text,"utf8").equals(buffer),"non-UTF8 evidence");
  const prefixes=[source,...privateRoots].filter(p=>typeof p==="string"&&p.startsWith("/")&&p.length>1).sort((a,b)=>b.length-a.length);
  for(const p of prefixes)text=text.replaceAll(p,"<private-path>");
  text=text.replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi,"postgresql://[redacted]")
    .replace(/(\/api\/pay\/(?:checkout|sessions)\/)[A-Za-z0-9_-]{43}(?=[\/\s"'?\\]|$)/g,"$1[capability-redacted]")
    .replace(/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g,"[redacted]")
    .replace(/(?:sk|whsec)_test_[A-Za-z0-9_]+/g,"[synthetic-redacted]");
  // The generated structured files are sanitized by the matrix itself. Reject
  // credential-bearing URL/string content rather than silently omit any file.
  assert(!/https?:\/\/[^\s"'<>/]*:[^\s"'<>/]*@/i.test(text),"URL credentials in evidence");
  return Buffer.from(text);
};
function exactNames(archive){
  return execFileSync("unzip",["-Z1",archive],{encoding:"utf8"}).trim().split("\n").filter(p=>!p.endsWith("/")).sort();
}
/** Pack all generated files (including JSON/YAML) and verify the actual archive's exact file set and bytes. */
export function packEvidence(source,archive,privateRoots=[]){
  const root=realpathSync(source),dest=resolve(archive);
  assert(!dest.startsWith(root+sep)&&!existsSync(dest),"unique archive outside evidence directory required");
  const files=generatedFiles(root),stage=mkdtempSync(join(tmpdir(),"rqxp043-evidence-transfer-"));
  try{
    const records=[];
    for(const name of files){
      const raw=readFileSync(join(root,name)),data=sanitize(raw,root,privateRoots);
      const target=join(stage,name);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,data);
      records.push({name,sourceBytes:raw.length,sourceSha256:sha(raw),bytes:data.length,sha256:sha(data)});
    }
    const manifest={format:1,generatedFileCount:files.length,missingRequired:requiredMissing(root,files),files:records};
    writeFileSync(join(stage,MANIFEST),JSON.stringify(manifest,null,2)+"\n");
    execFileSync("zip",["-q","-r",dest,"."],{cwd:stage});
    verifyEvidence(root,dest,privateRoots);
    return manifest;
  }finally{rmSync(stage,{recursive:true,force:true});}
}
/** Compare against the still-existing generated set, then every exact archive member. */
export function verifyEvidence(source,archive,privateRoots=[]){
  const root=realpathSync(source),names=generatedFiles(root),archiveNames=exactNames(archive);
  assert.deepEqual(archiveNames,[...names,MANIFEST].sort(),"archive omitted or added an evidence file");
  const manifest=JSON.parse(execFileSync("unzip",["-p",archive,MANIFEST]));
  assert.equal(manifest.generatedFileCount,names.length);
  assert.deepEqual(manifest.files.map(r=>r.name),names);
  assert.deepEqual(manifest.missingRequired,requiredMissing(root,names));
  for(const record of manifest.files){
    const raw=readFileSync(join(root,record.name)),data=sanitize(raw,root,privateRoots);
    assert.equal(record.sourceSha256,sha(raw));assert.equal(record.sourceBytes,raw.length);
    const actual=execFileSync("unzip",["-p",archive,record.name],{maxBuffer:64*1024*1024});
    assert.equal(record.bytes,actual.length);assert.equal(record.sha256,sha(actual));assert.deepEqual(actual,data);
  }
  return manifest;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [action,source,archive]=process.argv.slice(2);
  assert(["pack","verify"].includes(action)&&source&&archive,"usage: evidence-transfer.mjs pack|verify <generated-evidence> <external.zip>");
  const roots=[process.env.RQXP043_STORE,process.env.HOME,process.cwd(),process.env.RQXP043_EVIDENCE];
  const manifest=(action==="pack"?packEvidence:verifyEvidence)(source,archive,roots);
  console.log(JSON.stringify({verifiedArchive:true,generatedFileCount:manifest.generatedFileCount,missingRequired:manifest.missingRequired,archiveSha256:sha(readFileSync(archive))}));
  if(manifest.missingRequired.length)process.exitCode=1;
}
