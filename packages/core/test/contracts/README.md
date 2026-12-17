# Offline contract tests

Deterministic contract tests against `@rooqx-pay/core` public entry points and synthetic fixtures.

- **Command**: `pnpm test:contracts` (from repo root) or `pnpm --filter @rooqx-pay/core test:contracts`
- **Prerequisite**: Run `pnpm build` first so public subpath exports under `packages/core/dist/` exist (`check-test-runtime.mjs` fails fast if artifacts are missing)
- **Discovery**: `packages/core/test/contracts/**/*.test.ts`
- **Constraints**: Offline only — no Docker, no live provider API calls, no real credentials, and `passWithNoTests: false` (an empty suite must fail CI)
