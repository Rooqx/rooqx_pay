---
name: rooqx-testing
description: Maps Rooqx Pay changes to F01–F33, T01–T32, PRV-01S–19F, and ECO-01–ECO-06 verification obligations; enforces real PostgreSQL 16 concurrency tests, independent connections, explicit race barriers, crash injection, offline fixtures, and separately authorized sandbox proof. Use when planning, writing, or evaluating tests and verification reports.
---

# Rooqx Pay Testing and Evidence

Every behavioral claim requires executed evidence mapped to the project catalogs; scaffold and documentation checks never prove payment correctness.

## Inputs

- [ACCEPTANCE.md](../../../docs/verification/ACCEPTANCE.md) (`F29`, `Execution protocol`, `T01`–`T32`)
- [PROVIDERS.md](../../../docs/verification/PROVIDERS.md) (`PRV-01S`–`PRV-19F`)
- [CONTROLS.md](../../../docs/verification/CONTROLS.md) (`F01`–`F33`, `TST-01`–`TST-17`)
- [ECOMMERCE.md](../../../docs/ECOMMERCE.md) (`ECO-01`–`ECO-06`), [OPERATIONS.md](../../../docs/OPERATIONS.md) (`F30`–`F32`)
- Current harness: [packages/core/vitest.config.ts](../../../packages/core/vitest.config.ts), [packages/core/test/integration/postgres.ts](../../../packages/core/test/integration/postgres.ts)

## Procedure

1. **Map every change to required IDs**:
   - Identify all touched `F01`–`F33` findings, `T01`–`T32` scenarios, `PRV-*` rail cells, and `ECO-01`–`ECO-06` store scenarios before writing tests.
   - Preserve existing regression coverage for any baseline `Pass` controls touched by your slice.
2. **Enforce real PostgreSQL 16 for DB, lock, role, and migration claims**:
   - Use isolated Testcontainers PostgreSQL 16 instances (`postgres:16`); never mock SQL transactions, advisory locks, unique indexes, or role privileges to claim `F05`, `F08`, `F23`, or `F26` pass.
   - Test migrations concurrently on an empty DB, with an interrupted installer, non-default validated schemas, and restricted runtime/reporting roles (`T07`, `T09`).
3. **Exercise real concurrency with barriers and crash points**:
   - Use multiple independent `pg` connections and explicit synchronization barriers (`Promise.all` + deferred latches/advisory lock waits) rather than `setTimeout` guesses.
   - Test lock-wait expiry crossings (`T05`), 100-way competing deductions (`T04`), 100-way checkout starts (`F01`), conflicting refund reservations (`T03`), and deliberate stops before/after claims, HTTP sends, local commits, ACKs, queue enqueues, and host commits (`T01`–`T03`, `T17`, `ECO-04`).
   - Add property-based sequences with recorded random seeds compared against a serial reference model (`TST-06`).
4. **Separate offline fixtures from authorized sandbox proof**:
   - Keep `packages/core/test/contracts/` deterministic and offline with synthetic payloads and keys for every PR.
   - Run credentialed provider sandbox tests only under separate authorization on trusted revisions, capturing sanitized request, response, webhook, and final lookup evidence per `PRV-*` cell.
5. **Report evidence honestly**:
   - Record exact commands, versions, seeds, pass/fail/blocked/not-run status, and exact scope. Distinguish today's PostgreSQL connectivity smoke check from Slice 1–4 financial proof.

## Failure cases

- Using in-memory mocks or single-connection sequential calls to claim concurrency, lock-order, or privilege safety.
- Writing timing-sensitive `sleep()` tests instead of deterministic barrier/latch coordination.
- Skipping negative boundary tests (`architecture` negative probes, expired capabilities, `409` idempotency conflicts, cross-scope foreign keys).
- Putting live or sandbox credentials in PR-triggered workflows or test files.

## Required evidence

- Mapping table of changed files -> `F*` / `T*` / `PRV*` / `ECO*` IDs -> executed test paths and command output.
- Executed `pnpm build`, `pnpm lint`, `pnpm architecture`, `pnpm publint`, `pnpm attw`, unit/contract suites (when added in `1A+`), and Docker-backed `pnpm test:integration`.

## When to pause

- Docker/PostgreSQL 16 is unavailable for a DB-dependent claim (mark `Blocked`, never fake a pass), or a test requires live sandbox credentials that are not authorized for the session.
