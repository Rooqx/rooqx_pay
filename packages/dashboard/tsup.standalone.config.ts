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
  treeshake: false,
  external: ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "@rooqx-pay/core/types"],
  banner: {js: '"use client";'},
  esbuildOptions(options) { options.inject = ["src/standalone/transport.ts"]; }
});
