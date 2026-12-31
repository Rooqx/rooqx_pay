import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const source = resolve(import.meta.dirname, "run.sh");

function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), "rqxp043-runner-test-"));
  try {
    const checkout = join(root, "checkout"), bin = join(root, "bin");
    const evidence = join(root, "evidence"), store = join(root, "store"), trace = join(root, "calls");
    mkdirSync(join(checkout, "tests/compatibility"), { recursive: true });
    mkdirSync(bin);
    copyFileSync(source, join(checkout, "tests/compatibility/run.sh"));
    // These executable doubles test admission and command ordering, never package or PG behavior.
    for (const name of ["node", "pnpm", "git", "docker"]) {
      writeFileSync(join(bin, name), `#!/bin/bash
printf '%s %s\\n' '${name}' "$*" >> "$TRACE"
case "${name} $1" in
  "pnpm install") exit "${"$"}{INSTALL_RC:-0}";;
  "pnpm build") exit "${"$"}{BUILD_RC:-0}";;
  "git config") echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;;
  "docker info") exit 77;;
  "node --version") echo v24.24.0;;
  "pnpm --version") echo 11.25.0;;
esac
exit 0
`, { mode: 0o700 });
    }
    const execute = (extra={}) => {
      const env = {...process.env, TRACE: trace, PATH: bin+":"+process.env.PATH, RQXP043_EVIDENCE: evidence, RQXP043_STORE: store, RQXP043_BASE: "a".repeat(40), RQXP043_OFFLINE: "1", ...extra};
      const result = spawnSync("bash", [join(checkout, "tests/compatibility/run.sh")], {cwd: checkout, env, encoding:"utf8"});
      assert.ifError(result.error);
      return {result, calls: existsSync(trace) ? readFileSync(trace,"utf8") : ""};
    };
    run({root, checkout, evidence, store, execute});
  } finally { rmSync(root, {recursive:true, force:true}); }
}

const postInstall = ["build", "lint", "architecture", "publint", "attw", "test:unit", "test:contracts", "test:integration"];
const blocked = (evidence,gate) => {
  assert.equal(readFileSync(join(evidence,gate+".exit"),"utf8").trim(),"77");
  assert.match(readFileSync(join(evidence,gate+".blocked"),"utf8"),/blocked/i);
};
test("a failed frozen install blocks every dependency command without implicit installation", () => fixture(({execute, evidence}) => {
  const {result, calls} = execute({INSTALL_RC:"42"});
  assert.notEqual(result.status,0);
  assert.equal(readFileSync(join(evidence,"install.exit"),"utf8").trim(),"42");
  for (const cmd of postInstall) assert(!calls.includes("pnpm "+cmd+"\n"), calls);
  assert(!calls.includes("node tests/compatibility/matrix.mjs"),calls);
  for (const gate of ["build","lint","architecture","publint","attw","unit","contracts","matrix","full-integration"]) blocked(evidence,gate);
  assert(calls.includes("node --test"),"independent pure tests must run");
  assert(calls.includes("git diff --check"),"independent diff diagnostic must run");
  assert(calls.includes("docker info"),"independent Docker availability check must run");
}));

test("a failed build blocks build dependents including stale packs", () => fixture(({execute,evidence}) => {
  const {result,calls}=execute({BUILD_RC:"43"});
  assert.notEqual(result.status,0);
  assert.equal(readFileSync(join(evidence,"build.exit"),"utf8").trim(),"43");
  for(const cmd of ["lint","publint","attw","test:contracts","test:integration"]) assert(!calls.includes("pnpm "+cmd+"\n"),calls);
  assert(!calls.includes("node tests/compatibility/matrix.mjs"),calls);
  for(const gate of ["lint","publint","attw","contracts","matrix","full-integration"]) blocked(evidence,gate);
  assert(calls.includes("pnpm architecture"),"independent architecture diagnostics must run after install");
  assert(calls.includes("pnpm test:unit"),"independent unit tests must run after install");
}));

test("resolved paths must be disjoint and external, rejected before writing or running commands", () => {
  const cases = [
    ({checkout,evidence,store}) => ({RQXP043_EVIDENCE:checkout,RQXP043_STORE:store}),
    ({checkout,evidence,store}) => ({RQXP043_EVIDENCE:checkout+"/../checkout/inside",RQXP043_STORE:store}),
    ({checkout,root,store}) => { symlinkSync(checkout,join(root,"link"),"dir"); return {RQXP043_EVIDENCE:join(root,"link","inside"),RQXP043_STORE:store}; },
    ({root,evidence,store}) => ({RQXP043_EVIDENCE:evidence,RQXP043_STORE:evidence+"/nested"}),
    ({root,evidence,store}) => ({RQXP043_EVIDENCE:evidence,RQXP043_STORE:evidence}),
    ({root,evidence,store}) => ({RQXP043_EVIDENCE:root,RQXP043_STORE:store})
  ];
  for(const make of cases) fixture(ctx => {
    const {result,calls}=ctx.execute(make(ctx));
    assert.equal(result.status,2,result.stdout+result.stderr);
    assert.equal(calls,"","invalid paths must fail before invoking any gate");
    assert(!existsSync(join(ctx.checkout,"inside")),"must not create a directory in checkout");
  });
});

test("stale evidence is rejected before it can admit a dependent command", () => fixture(({execute,evidence}) => {
  mkdirSync(evidence);writeFileSync(join(evidence,"install.status"),"passed\n");
  const {result,calls}=execute();
  assert.equal(result.status,2);
  assert.match(result.stderr,/fresh empty evidence/);
  assert.equal(calls,"");
}));
