# Unit tests

Pure, isolated unit tests for `@rooqx-pay/core`.

- **Command**: `pnpm test:unit` (from repo root) or `pnpm --filter @rooqx-pay/core test:unit`
- **Discovery**: `packages/core/test/unit/**/*.test.ts` (copying this layout to a new `.test.ts` file is enough for discovery)
- **Constraints**: No Docker, no live network calls, no provider credentials, and `passWithNoTests: false` (an empty suite must fail CI). Harness lifecycle checks using controlled JS doubles live here rather than `test/integration/` so doubles can never satisfy the PostgreSQL gate.
