import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
  "index": "src/index.ts",
  "types": "src/types.ts",
  "stripe": "src/infra/providers/stripe/index.ts",
  "paystack": "src/infra/providers/paystack/index.ts",
  "flutterwave": "src/infra/providers/flutterwave/index.ts",
  "queue/bullmq": "src/infra/queue/bullmq/index.ts",
  "queue/qstash": "src/infra/queue/qstash/index.ts"
},
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "es2022",
  splitting: false,
  treeshake: true
});
