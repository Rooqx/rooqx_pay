// Installed launcher attestation, not a shim: the actual CLI's Node process
// records its executable identity before normal entrypoint evaluation.
const { appendFileSync } = require("node:fs");
if (!process.env.RQXP043_CLI_RECEIPT) throw Error("private runtime receipt path required");
appendFileSync(process.env.RQXP043_CLI_RECEIPT, JSON.stringify({
  runtime: process.version,
  executable: process.execPath,
  entry: process.argv[1],
})+"\n", {mode:0o600});
