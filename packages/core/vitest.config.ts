import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Empty suites must exit nonzero so misconfigured discovery patterns fail CI.
    passWithNoTests: false,
    // Integration files manage disposable PostgreSQL containers sequentially.
    fileParallelism: false,
    // Keep unit, offline contract, and real PostgreSQL 16 suites independently discoverable.
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/unit/**/*.test.ts"],
          environment: "node",
          testTimeout: 10_000,
          hookTimeout: 10_000
        }
      },
      {
        test: {
          name: "contracts",
          include: ["test/contracts/**/*.test.ts"],
          environment: "node",
          testTimeout: 10_000,
          hookTimeout: 10_000
        }
      },
      {
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
          environment: "node",
          testTimeout: 60_000,
          hookTimeout: 180_000
        }
      }
    ]
  }
});
