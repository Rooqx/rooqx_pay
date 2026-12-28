#!/usr/bin/env node
try {
  const { runCli } = await import("../dist/index.js");
  process.exitCode = await runCli(process.argv.slice(2));
} catch {
  const message = "CLI installation is incomplete or incompatible.";
  if (process.argv.includes("--json")) console.log(JSON.stringify({ok:false,code:"VERSION_MISMATCH",message}));
  else console.error(message);
  process.exitCode = 1;
}
