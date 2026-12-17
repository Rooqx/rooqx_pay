/**
 * Validates suite runtime and build prerequisites before Vitest loads.
 * Failing early prevents confusing crashes from transitive Testcontainers
 * dependencies on Node <22.22 or missing dist artifacts in contract tests.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2];

function fail(lines) {
  console.error(lines.join("\n"));
  process.exit(1);
}

function checkIntegrationRuntime() {
  const [majorStr = "0", minorStr = "0"] = process.versions.node.split(".");
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const hasMinVersion = major > 22 || (major === 22 && minor >= 22);
  // Testcontainers pulls undici@8.14.1, which binds zlib.createZstdDecompress at module load.
  const hasZstd = typeof zlib.createZstdDecompress === "function";

  if (hasMinVersion && hasZstd) {
    return;
  }

  fail([
    `Unsupported Node.js runtime for the integration test harness: detected ${process.version}.`,
    "Why: locked devDependencies require Node >=22.22 (testcontainers@12.2.3) and >=22.19.0 (undici@8.14.1 with zstd).",
    "Note: @rooqx-pay/core still declares engines.node >=22.14.0 for package consumers (full matrix tracked in RQXP-4I).",
    "",
    "Select Node 24 for this repository without changing your global default:",
    "  nvm use        # reads .nvmrc (24)",
    "  fnm use        # reads .nvmrc (24)",
    '  N_PREFIX="$HOME/.local/n" n 24 && PATH="$HOME/.local/n/bin:$PATH" pnpm test:integration'
  ]);
}

function checkContractsBuild() {
  // Contract tests import public package exports (such as @rooqx-pay/core/queue/qstash),
  // which resolve to built files under packages/core/dist/.
  const requiredArtifacts = [
    "packages/core/dist/index.js",
    "packages/core/dist/index.cjs",
    "packages/core/dist/queue/qstash.js",
    "packages/core/dist/queue/qstash.cjs"
  ];
  const missing = requiredArtifacts.filter(
    (relPath) => !existsSync(resolve(repoRoot, relPath))
  );

  if (missing.length === 0) {
    return;
  }

  fail([
    "Missing built @rooqx-pay/core artifacts required by offline contract tests:",
    ...missing.map((relPath) => `  - ${relPath}`),
    "",
    "Build the workspace packages first:",
    "  pnpm build"
  ]);
}

if (mode === "integration") {
  checkIntegrationRuntime();
} else if (mode === "contracts") {
  checkContractsBuild();
} else {
  fail([
    `Unknown test runtime check mode: ${mode ?? "(none)"}.`,
    "Usage: node scripts/check-test-runtime.mjs <integration|contracts>"
  ]);
}
