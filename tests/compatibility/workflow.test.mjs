import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
const workflow = readFileSync(resolve(import.meta.dirname,"../../.github/workflows/compatibility.yml"),"utf8");

// A deliberately narrow context validator for this single-job workflow.
// The complete job env is before steps; runner context is unavailable there.
function validate(source) {
  const lines=source.split("\n"), begin=lines.indexOf("    env:"), end=lines.indexOf("    steps:");
  assert(begin>=0 && end>begin,"unexpected job layout; review workflow validator");
  for(const line of lines.slice(begin+1,end)) {
    for(const expression of line.matchAll(/\$\{\{\s*(.*?)\s*\}\}/g)) {
      const contexts=[...expression[1].matchAll(/\b([a-z][a-z0-9_]*)\.[a-zA-Z_]/g)].map(m=>m[1]);
      // Only github.event paths are needed here. Other expressions must be reviewed.
      assert(!contexts.includes("runner"),"runner context is invalid in job env");
      assert.match(expression[1],/^github\.event\.[\w.]+(?:\s*\|\|\s*github\.event\.[\w.]+)?$/,"review any new job-env context");
    }
  }
  const steps=lines.slice(end+1).join("\n");
  assert.match(steps,/RQXP043_STORE=%s\\n.*"\$RUNNER_TEMP\/rqxp043-store".*"\$GITHUB_ENV"/);
  assert.match(steps,/RQXP043_EVIDENCE=%s\\n.*"\$RUNNER_TEMP\/rqxp043-evidence".*"\$GITHUB_ENV"/);
  assert.match(steps,/\$\{\{\s*runner\.temp\s*\}\}\/rqxp043-evidence\//);
  assert.match(steps,/!\$\{\{\s*runner\.temp\s*\}\}\/rqxp043-evidence\/\*\*\/\*\.raw/);
}
test("workflow job env contains only available contexts and upload paths agree",()=>validate(workflow));
test("job-level runner.temp negative control is rejected",()=>assert.throws(()=>validate(workflow.replace("    env:\n","    env:\n      RQXP043_EVIDENCE: ${{ runner.temp }}/rqxp043-evidence\n")),/runner context/));
