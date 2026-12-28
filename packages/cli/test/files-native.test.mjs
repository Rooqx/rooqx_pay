import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exercise actual dependency-free TypeScript source on Node 24 without pretending
// to have built or packed the package. Resolve only its extensionless relative imports.
globalThis.CLI_VERSION="0.0.0";
const hooks=registerHooks({resolve(specifier,context,next){
  if(specifier.startsWith(".")&&!/\.[a-z]+$/i.test(specifier)&&context.parentURL?.includes("/packages/cli/src/commands/"))
    return next(specifier+".ts",context);
  return next(specifier,context);
}});
const {plan,apply,hash}=await import("../src/commands/files.ts");
hooks.deregister();
function workspace(work){
  const root=mkdtempSync(join(tmpdir(),"rqxp-files-native-"));
  try {work(root);}finally{rmSync(root,{recursive:true,force:true});}
}
test("complete batch preflight prevents partial writes after a planned create conflicts",()=>workspace(root=>{
  const planned=plan(root,[{path:"first.ts",content:"first"},{path:"second.ts",content:"second"}]);
  writeFileSync(join(root,"second.ts"),"local");
  assert.throws(()=>apply(root,planned),e=>e.code==="LOCAL_CONFLICT");
  assert.equal(existsSync(join(root,"first.ts")),false);
  assert.equal(readFileSync(join(root,"second.ts"),"utf8"),"local");
}));
test("unchanged path edited after planning also blocks all writes",()=>workspace(root=>{
  writeFileSync(join(root,"old.ts"),"old");
  const planned=plan(root,[{path:"new.ts",content:"new"},{path:"old.ts",content:"old"}]);
  writeFileSync(join(root,"old.ts"),"edited");
  assert.throws(()=>apply(root,planned),e=>e.code==="LOCAL_CONFLICT");
  assert.equal(existsSync(join(root,"new.ts")),false);
  assert.equal(readFileSync(join(root,"old.ts"),"utf8"),"edited");
}));
test("changed previous hash blocks an update and earlier create",()=>workspace(root=>{
  writeFileSync(join(root,"old.ts"),"old");
  const planned=plan(root,[{path:"new.ts",content:"new"},{path:"old.ts",content:"next",previous:hash("old")}]);
  writeFileSync(join(root,"old.ts"),"edited");
  assert.throws(()=>apply(root,planned),e=>e.code==="LOCAL_CONFLICT");
  assert.equal(existsSync(join(root,"new.ts")),false);
}));
test("publish complete create and approved update, clean rerun and no temp files",()=>workspace(root=>{
  const changes=[{path:"nested/first.ts",content:"first"},{path:"second.ts",content:"second"}];
  apply(root,plan(root,changes));
  assert.equal(readFileSync(join(root,"nested/first.ts"),"utf8"),"first");
  assert.deepEqual(readdirSync(join(root,"nested")),["first.ts"]);
  assert.deepEqual(readdirSync(root).sort(),["nested","second.ts"]);
  const update={path:"second.ts",content:"changed",previous:hash("second")};
  apply(root,plan(root,[update]));
  assert.equal(readFileSync(join(root,"second.ts"),"utf8"),"changed");
  assert.equal(plan(root,[update])[0].action,"unchanged");
  assert.deepEqual(readdirSync(root).sort(),["nested","second.ts"]);
}));
