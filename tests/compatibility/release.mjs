import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";

export const names = ["@rooqx-pay/core","@rooqx-pay/dashboard","@rooqx-pay/cli","rqxp"];
export const digest = (bytes, algorithm="sha256") => createHash(algorithm).update(bytes).digest("hex");

export function child(command,args,options={}) {
  const r=spawnSync(command,args,{timeout:180000,maxBuffer:32*1024*1024,...options});
  if(r.error) throw r.error;
  if(r.status!==0) throw Error(`child failed (${r.status ?? r.signal}): ${basename(command)}`);
  return r.stdout;
}

function tar(file,args) {return child("tar",[...args,file]);}
function allowed(name,path) {
  if (["package.json","README.md","LICENSE"].includes(path)) return true;
  if (path.startsWith("dist/")) return !/(^|\/)(?:fixtures?|tests?|\.env(?:\..*)?|\.git|node_modules|src)(\/|$)/i.test(path);
  if (["rqxp","@rooqx-pay/cli"].includes(name)&&path==="bin/rqxp.js")return true;
  if (name==="@rooqx-pay/cli"&&/^skill\/(?:SKILL\.md|manifest\.json|references\/[a-z0-9-]+\.md)$/.test(path))return true;
  return false;
}
function readEntry(file,path) {
  return child("tar",["-xOzf",file,"package/"+path]);
}
/** Inspect bytes, not package filenames. Reject archive links, unsafe paths and private fixture paths. */
export function inspectPack(file) {
  assert(lstatSync(file).isFile() && realpathSync(file)===file,"archive must be a regular canonical file");
  const listing=tar(file,["-tzf"]).toString().trim().split("\n");
  const verbose=tar(file,["-tvzf"]).toString().trim().split("\n");
  assert.equal(verbose.length,listing.length);
  for (const entry of verbose) assert(/^[d-]/.test(entry),"archive contains a link or non-regular entry");
  assert.equal(new Set(listing).size,listing.length,"duplicate archive entry");
  const paths=listing.filter(x=>!x.endsWith("/")).map(path=>{
    assert(/^package\/[a-zA-Z0-9_./@+-]+$/.test(path)&&!path.split("/").some(x=>x===".."||x==="."),"unsafe archive path");
    return path.slice(8);
  }).sort();
  assert(paths.includes("package.json"),"missing manifest");
  const meta=JSON.parse(readEntry(file,"package.json"));
  assert(names.includes(meta.name),"unexpected package");
  for(const p of paths) assert(allowed(meta.name,p),"private or unexpected packed path: "+p);
  for(const [sub,conditions] of Object.entries(meta.exports??{})){
    assert(sub==="."||sub.startsWith("./"),"unexpected public path");
    for(const mode of ["import","require"])for(const k of ["default","types"]){
      const target=conditions?.[mode]?.[k];
      assert(typeof target==="string"&&target.startsWith("./dist/")&&paths.includes(target.slice(2)),`missing export ${meta.name} ${sub} ${mode} ${k}`);
    }
  }
  assert(meta.exports?.["."],"missing export root");
  const files=Object.fromEntries(paths.map(p=>[p,digest(readEntry(file,p))]));
  // The release manifest carries byte integrity and every packaged file for post-install verification.
  const bytes=readFileSync(file);
  return {name:meta.name,version:meta.version,filename:basename(file),sha256:digest(bytes),integrity:"sha512-"+createHash("sha512").update(bytes).digest("base64"),bytes:bytes.length,dependencies:meta.dependencies??{},peers:meta.peerDependencies??{},exports:meta.exports,files};
}
/** Exact alignment is the default; no inferred semver compatibility window. */
export function validateSet(packs) {
  assert.equal(packs.length,names.length,"incomplete fixed set");
  const version=packs[0].version;
  assert(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version),"invalid version");
  assert.deepEqual(packs.map(x=>x.name).sort(),[...names].sort(),"wrong fixed set members");
  for(const p of packs){
    assert.equal(p.version,version,"fixed set version mismatch");
    assert(/^[-a-zA-Z0-9_.]+\.tgz$/.test(p.filename)&&/^[a-f0-9]{64}$/.test(p.sha256),"unsafe manifest");
    for(const [name,v] of Object.entries(p.dependencies))if(names.includes(name))assert.equal(v,version,"fixed set dependency mismatch");
  }
  assert.equal(new Set(packs.map(p=>p.filename)).size,packs.length,"fixed set duplicate archive");
  return {version,packages:names.map(n=>packs.find(p=>p.name===n))};
}

export function verifyArtifact(pack,file) {
  assert(existsSync(file),"missing artifact: "+pack.name);
  assert(lstatSync(file).isFile()&&realpathSync(file)===file,"not regular artifact: "+pack.name);
  assert.equal(digest(readFileSync(file)),pack.sha256,"artifact integrity mismatch: "+pack.name);
}
export function verifyStagedSet(manifest,dir) {
  validateSet(manifest.packages);
  for(const p of manifest.packages)verifyArtifact(p,join(dir,p.filename));
  assert.deepEqual(readdirSync(dir).sort(),manifest.packages.map(p=>p.filename).sort(),"unexpected staging content");
}
