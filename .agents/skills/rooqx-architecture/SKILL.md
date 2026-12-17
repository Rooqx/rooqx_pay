---
name: rooqx-architecture
description: Enforces Rooqx Pay's four-layer downward dependency graph, deep five-namespace SDK boundaries, single settlement writer, shared interface ownership, and static plus behavioral verification. Use when creating or modifying modules, package exports, cross-layer imports, shared types, or workspace boundaries.
---

# Rooqx Pay Architecture

Keep billing embedded in one TypeScript application with deep modules and strict downward dependencies.

## Inputs

- Assigned task paths, frozen base SHA, and target package (`core`, `dashboard`, `cli`, `rqxp`, `standalone`, `playground`)
- [ARCHITECTURE.md](../../../ARCHITECTURE.md), [ADR-001](../../../docs/adr/ADR-001.md), [PRD](../../../docs/PRD.md), [ROADMAP](../../../docs/ROADMAP.md)
- Static rules: [.dependency-cruiser.cjs](../../../.dependency-cruiser.cjs), [scripts/check-architecture.mjs](../../../scripts/check-architecture.mjs)
- Controls: `ARC-01`–`ARC-14`, `OSS-01`–`OSS-16`, `F27`, `F28`, `F29` in [CONTROLS.md](../../../docs/verification/CONTROLS.md)

## Procedure

1. **Preserve product topology and depth**: Keep `@rooqx-pay/core` as one install with explicit subpath exports (`.`, `./types`, `./stripe`, `./paystack`, `./flutterwave`, `./queue/bullmq`, `./queue/qstash` placeholder). Keep callers supplying business intent and an authorized customer across the five namespaces (`checkout`, `credits`, `subscriptions`, `entitlements`, `refunds`).
2. **Enforce downward-only layers**:
   - Layer 4 (`interfaces/`) -> may import Layers 1–3; handles auth, parsing, HTML, and HTTP; never decides prices or writes settlement directly.
   - Layer 3 (`orchestration/`) -> may import Layers 1–2; owns idempotency claims, inbox, hooks, reconciliation leases, and provider HTTP outside DB locks.
   - Layer 2 (`domain/`) -> may import Layer 1 only; owns state machines, lock protocols, credits, refunds, subscriptions, entitlements, and settlement.
   - Layer 1 (`foundation/`, `infra/`) -> `foundation/` stays zero-I/O; `infra/` handles DB, vault, queue, and provider adapters. Never leak provider wire schemas above `infra/providers/`.
3. **Protect shared interfaces and package isolation**:
   - `packages/core/src/types.ts` must have zero imports/dependencies (`types-zero-dependencies`).
   - Core internals must use relative imports (never `@rooqx-pay/core/*` self-imports) and never import `@rooqx-pay/dashboard`.
   - `@rooqx-pay/dashboard` may import type-only symbols from `@rooqx-pay/core/types` (`dashboard-core-types-only`).
   - Keep `express`, `next`, `react`, `react-dom`, and `@nestjs/*` out of core layers 1–3.
   - Coordinate changes to `types.ts`, `foundation/errors.ts`, `package.json`, `pnpm-lock.yaml`, and `packages/core/src/index.ts` through the single designated owner.
4. **Enforce the settlement-only write boundary**:
   - Only `packages/core/src/domain/settlement/` may recognize captures, issue `purchase_receipts`, create checkout `entitlement_grants` or purchased `credit_buckets`, or advance paid subscription coverage.
   - Other modules may import only `domain/settlement/index.ts`.
   - Never pass network/HTTP transport objects into a database transaction callback.
5. **Know what static checks do not prove**: `.dependency-cruiser.cjs` and `check-architecture.mjs` guard imports, cycles, framework deps, and named call sites; they cannot prove absence of transitive I/O, canonical lock order, role isolation, or crash recovery. Pair static checks with negative boundary fixtures and PostgreSQL 16 tests.

## Failure cases

- Importing `domain/` or `orchestration/` from `foundation/` or `infra/`, or importing `interfaces/` from lower layers.
- Bypassing `domain/settlement/index.ts` to mark a payment `succeeded`, insert a `purchase_receipts` row, or mint checkout credits/grants in `interfaces/http`, `webhooks`, or `hosted-checkout`.
- Performing provider HTTP or `fetch` inside `.transaction(...)` or holding a row lock across network calls.
- Adding a runtime dependency to `packages/core/src/types.ts`, importing runtime code from `@rooqx-pay/core` inside `@rooqx-pay/dashboard`, or exposing `apps/standalone` / `packages/cli` logic that diverges from `core`.
- Implementing deferred v1 non-goals (`QStash` active transport, multi-project routing, MySQL/SQLite, wallet transfers, inline card capture).

## Required evidence

- Clean `pnpm build`, `pnpm lint`, `pnpm architecture`, `pnpm publint`, and `pnpm attw`.
- Negative tests proving disallowed imports, non-type dashboard imports, direct HTTP inside transactions, and out-of-bound settlement writes fail ([ACCEPTANCE.md#f29](../../../docs/verification/ACCEPTANCE.md#f29)).
- Traceability to affected `ARC-*`, `OSS-*`, and `F27`–`F29` items.

## When to pause

- A task requires editing a shared contract, manifest, or entry point owned by another group or outside your exclusive write scope.
- A requirement appears to cross the deferred scope boundary in [ROADMAP.md](../../../docs/ROADMAP.md#deferred-scope) or conflicts with [ADR-001](../../../docs/adr/ADR-001.md).
