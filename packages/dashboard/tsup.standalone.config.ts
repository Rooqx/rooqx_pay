import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/standalone/index.ts" },
  outDir: "dist/standalone",
  format: ["esm", "cjs"],
  target: "es2022",
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
  treeshake: true
});
