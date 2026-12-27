import { defineConfig } from "tsup";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

export default defineConfig({
  entry: {
  "index": "src/index.ts"
},
  format: ["esm", "cjs"],
  dts: true,
  shims: true,
  define: { CLI_VERSION: JSON.stringify(version) },
  clean: true,
  sourcemap: true,
  target: "es2022",
  splitting: false,
  treeshake: true
});
