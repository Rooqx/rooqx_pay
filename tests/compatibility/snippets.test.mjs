import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inventory, compareInventory } from "./snippets.mjs";
import { child } from "./release.mjs";
const root=fileURLToPath(new URL("../..",import.meta.url));
const expected=JSON.parse(readFileSync(new URL("./fixtures/snippet-inventory.json",import.meta.url)));
test("maintained examples are classified, stale inventory is rejected, child nonzero propagates",()=>{
  const actual=inventory(root);
  compareInventory(actual,expected);
  assert(actual.some(x=>x.kind==="compile")&&actual.some(x=>x.kind==="local-command"));
  assert.throws(()=>compareInventory(actual.map((x,i)=>i===0?{...x,sha256:"stale"}:x),expected),/drift/);
  assert.throws(()=>child(process.execPath,["-e","process.exit(17)"]),/child failed \(17\)/);
});
