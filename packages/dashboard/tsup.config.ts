import { copyFile } from "node:fs/promises";
import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts" },
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "es2022",
  splitting: false,
  treeshake: false,
  external: ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "@rooqx-pay/core/types"],
  banner: { js: '"use client";' },
  async onSuccess() {
    await copyFile("src/components/styles.css", "dist/styles.css");
  }
});
