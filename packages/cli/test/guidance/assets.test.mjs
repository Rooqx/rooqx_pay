import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const skill=fileURLToPath(new URL("../../skill/",import.meta.url));
const version=JSON.parse(readFileSync(new URL("../../../core/package.json",import.meta.url))).version;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");

test("versioned inventory is reproducible, bounded and covers every reference",()=>{
  const bytes=readFileSync(join(skill,"manifest.json"));
  const manifest=JSON.parse(bytes);
  assert.ok(bytes.length<=256_000&&lstatSync(join(skill,"manifest.json")).isFile());
  assert.deepEqual(Object.keys(manifest),["coreVersion","files"]);
  assert.equal(manifest.coreVersion,version);
  const names=["SKILL.md",...readdirSync(join(skill,"references")).filter(n=>n!==".gitkeep").sort().map(n=>"references/"+n)];
  assert.ok(names.length>1&&names.length<=100);
  const files={};
  for(const name of names){
    assert.match(name,/^(SKILL\.md|references\/[A-Za-z0-9][A-Za-z0-9_.-]*\.md)$/);
    const path=join(skill,name),stat=lstatSync(path);
    assert.ok(stat.isFile()&&stat.size<=1_000_000);
    const raw=readFileSync(path),content=new TextDecoder("utf-8",{fatal:true}).decode(raw);
    assert.equal(digest(raw),digest(content));
    assert.doesNotMatch(content,/\/(?:home|workspace|Users)\/|(?:sk_live_|sk_test_|-----BEGIN [A-Z ]*PRIVATE KEY-----)/);
    files[name]=digest(raw);
    console.log(name,raw.length,files[name]);
  }
  assert.deepEqual(manifest,{coreVersion:version,files});
  assert.equal(bytes.toString(),JSON.stringify({coreVersion:version,files},null,2)+"\n");
  const main=readFileSync(join(skill,"SKILL.md"),"utf8");
  assert.match(main,/name: rooqx-pay\n/);
  assert.ok(main.includes('version: "'+version+'"'));
  for(const name of names.slice(1))assert.ok(main.includes("]("+name+")"),name+" is not discoverable");
});
