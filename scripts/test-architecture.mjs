/**
 * Exercises dependency-cruiser (.dependency-cruiser.cjs) and scripts/check-architecture.mjs
 * against disposable valid and invalid fixture trees outside production paths.
 * Asserts the expected rule ID or diagnostic message so missing tools or broken fixtures cannot pass.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const depcruiseBin = resolve(repoRoot, "node_modules/dependency-cruiser/bin/dependency-cruiser.mjs");
const depcruiseConfig = resolve(repoRoot, ".dependency-cruiser.cjs");
const checkArchScript = resolve(repoRoot, "scripts/check-architecture.mjs");
const tsconfigBase = resolve(repoRoot, "tsconfig.base.json");

for (const requiredFile of [depcruiseBin, depcruiseConfig, checkArchScript, tsconfigBase]) {
  assert.ok(existsSync(requiredFile), `Missing required architecture check file: ${requiredFile}`);
}

const rfc005NetworkCalls = [
  "verifyCredentials",
  "initializeCheckout",
  "verifyPayment",
  "createRefund",
  "getRefund",
  "retryRefund",
  "listBanks",
  "syncPlan",
  "getSubscription",
  "cancelSubscription",
  "extendTrial"
];

const legacyAndGenericCalls = [
  "fetch",
  "request",
  "initializePayment",
  "refundPayment",
  "createSubscription"
];

/** Writes a valid baseline fixture tree and optionally overlays probe files. */
function withFixture(filesToWrite, fn) {
  const dir = mkdtempSync(join(tmpdir(), "rooqx-arch-probe-"));
  try {
    copyFileSync(tsconfigBase, join(dir, "tsconfig.base.json"));

    const baselineFiles = {
      "packages/core/package.json": JSON.stringify({
        name: "@rooqx-pay/core",
        type: "module",
        exports: {
          ".": "./src/index.ts",
          "./types": "./src/types.ts"
        }
      }),
      "packages/dashboard/package.json": JSON.stringify({
        name: "@rooqx-pay/dashboard",
        type: "module",
        exports: {
          ".": "./src/index.ts"
        }
      }),
      "packages/core/src/types.ts": "export type ProviderId = 'stripe' | 'paystack' | 'flutterwave';\nexport const runtimeMarker = 'core-types';\n",
      "packages/core/src/foundation/ok.ts": "export const foundationReady = true;\n",
      "packages/core/src/infra/ok.ts": "import { foundationReady } from '../foundation/ok';\nexport const infraReady = foundationReady;\n",
      "packages/core/src/domain/settlement/internal.ts": "export function markPaymentSucceeded(): string { return 'settled'; }\n",
      "packages/core/src/domain/settlement/index.ts": "import { markPaymentSucceeded } from './internal';\nexport function settle(): string { return markPaymentSucceeded(); }\n",
      "packages/core/src/domain/ok.ts": "import { infraReady } from '../infra/ok';\nexport const domainReady = infraReady;\n",
      "packages/core/src/orchestration/ok.ts": [
        "import { domainReady } from '../domain/ok';",
        "import { settle } from '../domain/settlement/index';",
        "export const orchestrationReady = domainReady && settle() === 'settled';",
        "function parseAndVerifyWebhook(raw: string): string { return raw; }",
        "function verifyCredentials(): void {}",
        "function initializeCheckout(): void {}",
        "function verifyPayment(): void {}",
        "function createRefund(): void {}",
        "function getRefund(): void {}",
        "function retryRefund(): void {}",
        "function listBanks(): void {}",
        "function syncPlan(): void {}",
        "function getSubscription(): void {}",
        "function cancelSubscription(): void {}",
        "function extendTrial(): void {}",
        "function fetch(_url: string): void {}",
        "function request(_url: string): void {}",
        "const provider = {",
        "  getRefund(): void {},",
        "  parseAndVerifyWebhook(raw: string): string { return raw; }",
        "};",
        "const db = {",
        "  transaction(cb: () => void) { cb(); return { execute(fn: () => void) { fn(); } }; }",
        "};",
        "export function safeCallsOutsideAndParserInsideTx(): void {",
        "  verifyCredentials(); initializeCheckout(); verifyPayment();",
        "  createRefund(); getRefund(); retryRefund(); listBanks();",
        "  syncPlan(); getSubscription(); cancelSubscription(); extendTrial();",
        "  provider['getRefund']();",
        "  fetch('https://example.invalid'); request('https://example.invalid');",
        "  db.transaction(() => { parseAndVerifyWebhook('payload'); provider['parseAndVerifyWebhook']('payload'); });",
        "  db.transaction(() => {}).execute(() => { parseAndVerifyWebhook('payload'); provider['parseAndVerifyWebhook']('payload'); });",
        "}"
      ].join("\n") + "\n",
      "packages/core/src/interfaces/ok.ts": "import express from 'express';\nimport { orchestrationReady } from '../orchestration/ok';\nexport const appReady = Boolean(express) && orchestrationReady;\n",
      "packages/core/src/index.ts": "export { appReady } from './interfaces/ok';\n",
      "packages/dashboard/src/index.ts": "import type { ProviderId } from '@rooqx-pay/core/types';\nexport type DashboardProvider = ProviderId;\n",
      "node_modules/express/package.json": JSON.stringify({ name: "express", main: "index.js" }),
      "node_modules/express/index.js": "export default function express() { return {}; }\n",
      "node_modules/synthetic-types-pkg/package.json": JSON.stringify({
        name: "synthetic-types-pkg",
        type: "module",
        main: "index.js",
        types: "index.d.ts"
      }),
      "node_modules/synthetic-types-pkg/index.js": "export const externalValue = 42;\n",
      "node_modules/synthetic-types-pkg/index.d.ts": "export interface ExternalThing { ok: boolean; }\nexport declare const externalValue: number;\n",
      ...filesToWrite
    };

    for (const [relPath, content] of Object.entries(baselineFiles)) {
      if (/\.[cm]?tsx?$/.test(relPath)) {
        // Ensure fixture syntax errors never masquerade as architecture rejections.
        const parsed = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
        assert.equal(
          parsed.parseDiagnostics.length,
          0,
          `Fixture syntax error in ${relPath}: ${parsed.parseDiagnostics.map((d) => d.messageText).join("; ")}`
        );
      }
      const fullPath = join(dir, relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf8");
    }

    // Mirror pnpm workspace package links so dependency-cruiser resolves @rooqx-pay/* to packages/*.
    const scopeDir = join(dir, "node_modules/@rooqx-pay");
    mkdirSync(scopeDir, { recursive: true });
    symlinkSync(join(dir, "packages/core"), join(scopeDir, "core"), "dir");
    symlinkSync(join(dir, "packages/dashboard"), join(scopeDir, "dashboard"), "dir");

    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runDepCruise(cwd, outputType = "json") {
  const args = [depcruiseBin, "--config", depcruiseConfig];
  if (outputType !== "err") {
    args.push("--output-type", outputType);
  }
  args.push("packages");
  const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8" });
  if (result.error) {
    throw result.error;
  }
  assert.notEqual(result.status, null, `dependency-cruiser terminated by signal: ${result.stderr}`);
  if (outputType !== "json") {
    return { status: result.status, violations: [], stdout: result.stdout, stderr: result.stderr };
  }
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `Failed to parse dependency-cruiser JSON (status ${result.status}): ${error}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
    );
  }
  const violations = report?.summary?.violations ?? [];
  return { status: result.status, violations, stdout: result.stdout, stderr: result.stderr };
}

function runCheckArch(cwd) {
  const result = spawnSync(process.execPath, [checkArchScript], { cwd, encoding: "utf8" });
  if (result.error) {
    throw result.error;
  }
  assert.notEqual(result.status, null, `check-architecture.mjs terminated by signal: ${result.stderr}`);
  return result;
}

function assertDepCruisePasses(cwd, label) {
  const errRun = runDepCruise(cwd, "err");
  assert.equal(
    errRun.status,
    0,
    `${label}: expected dependency-cruiser exit 0, got ${errRun.status}:\n${errRun.stdout}\n${errRun.stderr}`
  );
  const { violations } = runDepCruise(cwd, "json");
  assert.equal(violations.length, 0, `${label}: unexpected violations: ${JSON.stringify(violations)}`);
}

function assertDepCruiseViolates(cwd, expectedRule, label) {
  // Check both default err mode (proves nonzero exit code) and json mode (proves exact rule ID and resolved imports).
  const errRun = runDepCruise(cwd, "err");
  assert.notEqual(
    errRun.status,
    0,
    `${label}: expected dependency-cruiser default runner to exit nonzero for ${expectedRule}`
  );
  const { violations } = runDepCruise(cwd, "json");
  const unresolved = violations.filter((v) => v.rule?.name === "no-unresolved");
  assert.equal(
    unresolved.length,
    0,
    `${label}: fixture had unresolved imports (broken fixture cannot prove rule): ${JSON.stringify(unresolved)}`
  );
  assert.ok(
    violations.some((v) => v.rule?.name === expectedRule && v.rule?.severity === "error"),
    `${label}: expected error rule "${expectedRule}", got ${JSON.stringify(violations.map((v) => v.rule?.name))}`
  );
}

function assertCheckArchPasses(cwd, label) {
  const result = runCheckArch(cwd);
  assert.equal(
    result.status,
    0,
    `${label}: expected check-architecture.mjs exit 0, got ${result.status}\nstderr: ${result.stderr}`
  );
  assert.match(result.stdout, /Source architecture guardrails passed\./, `${label}: unexpected stdout`);
}

function assertCheckArchViolates(cwd, expectedFile, expectedMessage, label) {
  const result = runCheckArch(cwd);
  assert.equal(result.status, 1, `${label}: expected check-architecture.mjs exit 1, got ${result.status}`);
  assert.ok(
    result.stderr.includes(`${expectedFile}:`) && result.stderr.includes(expectedMessage),
    `${label}: expected "${expectedFile}: ... ${expectedMessage}" in stderr, got:\n${result.stderr}`
  );
}

let probeCount = 0;

// 1. Valid baseline: downward layers, type-only dashboard import, safe calls outside tx, local parser inside tx.
withFixture({}, (dir) => {
  assertDepCruisePasses(dir, "valid baseline");
  assertCheckArchPasses(dir, "valid baseline");
  probeCount += 1;
});

// 2. Upward import from lower layer.
withFixture(
  {
    "packages/core/src/foundation/bad-upward.ts": "import { domainReady } from '../domain/ok';\nexport const bad = domainReady;\n"
  },
  (dir) => {
    assertDepCruiseViolates(dir, "no-upward-from-foundation", "upward import");
    probeCount += 1;
  }
);

// 3. Circular dependency.
withFixture(
  {
    "packages/core/src/domain/cycle-a.ts": "import { cycleB } from './cycle-b';\nexport const cycleA = () => cycleB();\n",
    "packages/core/src/domain/cycle-b.ts": "import { cycleA } from './cycle-a';\nexport const cycleB = () => cycleA();\n"
  },
  (dir) => {
    assertDepCruiseViolates(dir, "no-circular", "circular dependency");
    probeCount += 1;
  }
);

// 4. Forbidden framework import in core layers 1-3.
// Note: .dependency-cruiser.cjs excludes node_modules/, so bare package imports (express, @rooqx-pay/*, synthetic-types-pkg)
// are enforced by scripts/check-architecture.mjs, while dependency-cruiser enforces relative graph edges.
withFixture(
  {
    "packages/core/src/domain/bad-framework.ts": "import express from 'express';\nexport const badExpress = express;\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/core/src/domain/bad-framework.ts",
      "Framework imports are forbidden in core layers 1–3.",
      "framework in domain"
    );
    probeCount += 1;
  }
);

// 5. Dashboard runtime import from @rooqx-pay/core or relative core/types paths.
// Package specifiers and relative value imports from core/src/types are enforced by check-architecture.mjs;
// relative runtime imports into core/src/index are enforced by both checkers.
withFixture(
  {
    "packages/dashboard/src/bad-runtime.ts": "import { appReady } from '@rooqx-pay/core';\nexport const bad = appReady;\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/dashboard/src/bad-runtime.ts",
      "Dashboard may import only types from @rooqx-pay/core/types.",
      "dashboard runtime import"
    );
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/dashboard/src/bad-relative-core.ts": "import { appReady } from '../../core/src/index';\nexport const bad = appReady;\n"
  },
  (dir) => {
    assertDepCruiseViolates(dir, "dashboard-core-types-only", "dashboard relative core import");
    assertCheckArchViolates(
      dir,
      "packages/dashboard/src/bad-relative-core.ts",
      "Dashboard may import only types from @rooqx-pay/core/types.",
      "dashboard relative core import"
    );
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/dashboard/src/value.ts": "import { runtimeMarker } from '../../core/src/types';\nexport const bad = runtimeMarker;\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/dashboard/src/value.ts",
      "Dashboard may import only types from @rooqx-pay/core/types.",
      "dashboard relative value import from core/src/types"
    );
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/dashboard/src/bad-value-types.ts": "import { runtimeMarker } from '@rooqx-pay/core/types';\nexport const bad = runtimeMarker;\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/dashboard/src/bad-value-types.ts",
      "Dashboard may import only types from @rooqx-pay/core/types.",
      "dashboard value import from /types"
    );
    probeCount += 1;
  }
);

// 6. Settlement boundary violation (direct internal import and protected write call outside domain/settlement/).
withFixture(
  {
    "packages/core/src/orchestration/bad-settlement-import.ts": "import { markPaymentSucceeded } from '../domain/settlement/internal';\nexport const bad = markPaymentSucceeded();\n"
  },
  (dir) => {
    assertDepCruiseViolates(dir, "settlement-write-boundary", "settlement internal import");
    assertCheckArchViolates(
      dir,
      "packages/core/src/orchestration/bad-settlement-import.ts",
      "Settlement writes must stay inside domain/settlement/.",
      "settlement write call"
    );
    probeCount += 1;
  }
);

// 7. Additional dependency-cruiser / AST rules: types zero deps (relative + node_modules), dashboard isolation, self-import.
withFixture(
  {
    "packages/core/src/types.ts": "import { foundationReady } from './foundation/ok';\nexport const badTypeDep = foundationReady;\n"
  },
  (dir) => {
    assertDepCruiseViolates(dir, "types-zero-dependencies", "types zero dependencies");
    assertCheckArchViolates(
      dir,
      "packages/core/src/types.ts",
      "packages/core/src/types.ts must have zero dependencies.",
      "types relative dependency"
    );
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/core/src/types.ts": "export type { ExternalThing } from 'synthetic-types-pkg';\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/core/src/types.ts",
      "packages/core/src/types.ts must have zero dependencies.",
      "types re-export type from node_modules"
    );
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/core/src/types.ts": "export { externalValue } from 'synthetic-types-pkg';\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/core/src/types.ts",
      "packages/core/src/types.ts must have zero dependencies.",
      "types re-export value from node_modules"
    );
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/core/src/interfaces/bad-dashboard.ts": "import '@rooqx-pay/dashboard';\nexport const bad = true;\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/core/src/interfaces/bad-dashboard.ts",
      "Core cannot depend on dashboard.",
      "core depends on dashboard"
    );
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/core/src/interfaces/bad-relative-dashboard.ts": "import '../../../dashboard/src/index';\nexport const bad = true;\n"
  },
  (dir) => {
    assertDepCruiseViolates(dir, "core-independent-of-dashboard", "core relative dashboard import");
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/core/src/domain/bad-self-import.ts": "import { appReady } from '@rooqx-pay/core';\nexport const bad = appReady;\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/core/src/domain/bad-self-import.ts",
      "Core internals must use relative imports",
      "core self import"
    );
    probeCount += 1;
  }
);

// 8. Direct HTTP and RFC-005 provider calls inside transaction() and transaction().execute() callbacks.
for (const methodName of [...rfc005NetworkCalls, ...legacyAndGenericCalls]) {
  const txContent = [
    `function ${methodName}(): void {}`,
    "const db = { transaction(cb: () => void) { cb(); } };",
    `export function badTx(): void { db.transaction(() => { ${methodName}(); }); }`
  ].join("\n") + "\n";

  withFixture(
    { "packages/core/src/orchestration/bad-tx-call.ts": txContent },
    (dir) => {
      assertCheckArchViolates(
        dir,
        "packages/core/src/orchestration/bad-tx-call.ts",
        "Direct provider or HTTP call inside a transaction callback.",
        `tx call ${methodName}`
      );
      probeCount += 1;
    }
  );
}

// Verify chained db.transaction().execute(...) form and statically named element access (provider["getRefund"]()).
withFixture(
  {
    "packages/core/src/orchestration/bad-tx-execute.ts": [
      "function initializeCheckout(): void {}",
      "const db = { transaction() { return { execute(cb: () => void) { cb(); } }; } };",
      "export function badExecute(): void { db.transaction().execute(() => { initializeCheckout(); }); }"
    ].join("\n") + "\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/core/src/orchestration/bad-tx-execute.ts",
      "Direct provider or HTTP call inside a transaction callback.",
      "db.transaction().execute(initializeCheckout)"
    );
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/core/src/orchestration/bad-tx-bracket.ts": [
      "const provider = { getRefund(): void {} };",
      "const db = { transaction(cb: () => void) { cb(); } };",
      "export function badBracketTx(): void { db.transaction(() => { provider['getRefund'](); }); }"
    ].join("\n") + "\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/core/src/orchestration/bad-tx-bracket.ts",
      "Direct provider or HTTP call inside a transaction callback.",
      "db.transaction(provider['getRefund']())"
    );
    probeCount += 1;
  }
);

withFixture(
  {
    "packages/core/src/orchestration/bad-tx-execute-bracket.ts": [
      "const provider = { getRefund(): void {} };",
      "const db = { transaction() { return { execute(cb: () => void) { cb(); } }; } };",
      "export function badBracketExecute(): void { db.transaction().execute(() => { provider['getRefund'](); }); }"
    ].join("\n") + "\n"
  },
  (dir) => {
    assertCheckArchViolates(
      dir,
      "packages/core/src/orchestration/bad-tx-execute-bracket.ts",
      "Direct provider or HTTP call inside a transaction callback.",
      "db.transaction().execute(provider['getRefund']())"
    );
    probeCount += 1;
  }
);

console.log(`Architecture regression probes passed (${probeCount} fixture checks).`);
