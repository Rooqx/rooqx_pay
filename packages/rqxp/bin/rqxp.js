#!/usr/bin/env node
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
try {
  const require = createRequire(import.meta.url);
  const local = JSON.parse(readFileSync(new URL("../package.json",import.meta.url),"utf8"));
  const cli = JSON.parse(readFileSync(join(dirname(dirname(require.resolve("@rooqx-pay/cli"))),"package.json"),"utf8"));
  if (local.name !== "rqxp" || local.version !== cli.version || cli.name !== "@rooqx-pay/cli") throw Error();
  const { runCli } = await import("@rooqx-pay/cli");
  process.exitCode = await runCli(process.argv.slice(2));
} catch {
  const message = "CLI installation is incomplete or incompatible.";
  if (process.argv.includes("--json")) console.log(JSON.stringify({ok:false,code:"VERSION_MISMATCH",message}));
  else console.error(message);
  process.exitCode = 1;
}
