import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "./release.mjs";

/** All maintained fenced examples in these package-facing docs must be classified. */
export function inventory(repo) {
  const subjects=["README.md","packages/cli/README.md","packages/dashboard/README.md","packages/core/README.md","packages/rqxp/README.md","packages/cli/skill/SKILL.md"];
  for(const f of readdirSync(join(repo,"packages/cli/skill/references")).sort()) if(f.endsWith(".md"))subjects.push("packages/cli/skill/references/"+f);
  const rows=[];
  for(const path of subjects) {
    let body;
    try{body=readFileSync(join(repo,path),"utf8");}catch(e){if(e.code==="ENOENT"&&["packages/core/README.md","packages/rqxp/README.md"].includes(path))continue;throw e;}
    let index=0;
    for(const m of body.matchAll(/^\x60\x60\x60([^\n]*)\n([\s\S]*?)^\x60\x60\x60[ \t]*$/gm)) {
      const lang=m[1].trim(),text=m[2],id=path+"#"+(++index);
      let kind;
      if(["ts","tsx","typescript"].includes(lang))kind="compile";
      else if(lang==="sh"&&text.trim().split("\n").every(l=>l.startsWith("pnpm exec rqxp ")||l.startsWith("pnpm exec rooqx-pay ")))kind="local-command";
      else if(id==="README.md#1"||id==="README.md#2"||id==="packages/dashboard/README.md#2")kind="workspace-setup";
      else if(id==="packages/cli/README.md#1")kind="operator-private-placeholders";
      else if(id==="packages/cli/skill/references/receipts.md#2")kind="host-sql-pseudocode";
      else throw Error("unclassified maintained example: "+id);
      rows.push({id,language:lang,kind,sha256:digest(text),text});
    }
  }
  return rows;
}
export function materializeSnippets(rows,cwd) {
  return rows.filter(x=>x.kind==="compile").map((x,i)=>{
    const file=join(cwd,`snippet-${i}.${x.language==="tsx"?"tsx":"ts"}`);
    writeFileSync(file,x.text);return file;
  });
}
export function compareInventory(rows,expected) {
  // Documentation changes require deliberate test coverage review, not automatic snapshot update.
  assert.deepEqual(rows.map(({text,...row})=>row),expected,"maintained example inventory drift");
}
