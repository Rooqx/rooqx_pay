import { defineConfig } from "tsup";
import { readFileSync } from "node:fs";
const {version}=JSON.parse(readFileSync(new URL("./package.json",import.meta.url),"utf8")) as {version:string};

export default defineConfig({
  entry: {
  "index": "src/index.ts",
  "operations": "src/interfaces/operations/index.ts",
  "types": "src/types.ts",
  "stripe": "src/infra/providers/stripe/index.ts",
  "paystack": "src/infra/providers/paystack/index.ts",
  "flutterwave": "src/infra/providers/flutterwave/index.ts",
  "queue/bullmq": "src/infra/queue/bullmq/index.ts",
  "queue/qstash": "src/infra/queue/qstash/index.ts"
},
  format: ["esm", "cjs"],
  define: { CORE_OPERATIONS_VERSION: JSON.stringify(version) },
  dts: true,
  clean: true,
  sourcemap: true,
  target: "es2022",
  splitting: false,
  // Preserve the Node-only protocol, notably the lazy built-in node:sqlite
  // import used when the installed operations authority is initialized.
  removeNodeProtocol: false,
  treeshake: true
});
