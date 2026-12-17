# PostgreSQL 16 integration tests

Real PostgreSQL 16 tests backed by disposable Testcontainers instances.

- **Command**: `pnpm test:integration` (from repo root) or `pnpm --filter @rooqx-pay/core test:integration`
- **Prerequisites**: Running Docker daemon and Node.js `>=22.22.0` (`24` in `.nvmrc`) for `testcontainers@12.2.3` / `undici@8.14.1`
- **Discovery**: `packages/core/test/integration/**/*.test.ts`
- **Constraints**: Real `postgres:16` only (never mock or point at an application database, and keep controlled-double lifecycle tests under `test/unit/` so doubles can never satisfy this gate), dynamic container ports, explicit teardown via `harness.stop()` even on test failure, and `passWithNoTests: false` (an empty suite must fail CI)
