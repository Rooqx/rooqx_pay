# Implementation tracker (`RQXP-0A` through `RQXP-R3`)

Authoritative task ledger for [ROADMAP.md](../ROADMAP.md) execution. Only the coordinator updates this file during integration. Workers submit handoff summaries instead of editing this file concurrently.

## Skill key legend

Use the listed primary skills on each task, plus **`V`** (`incremental-implementation`) when delivering multi-file steps, **`K`** (`code-review-and-quality`) alongside **`R`** during independent review, and **`C`** (`code-simplification`) only after behavior is verified.

| Key | Skill | Key | Skill |
| --- | --- | --- | --- |
| `A` | `rooqx-architecture` | `V` | `incremental-implementation` |
| `M` | `rooqx-financial-correctness` | `T` | `test-driven-development` |
| `P` | `rooqx-provider-integration` | `I` | `api-and-interface-design` |
| `H` | `rooqx-security` | `S` | `security-and-hardening` |
| `Q` | `rooqx-testing` | `D` | `debugging-and-error-recovery` |
| `R` | `rooqx-review` | `C` | `code-simplification` |
| — | — | `K` | `code-review-and-quality` |

## Scheduling and dependency rules

- **States**: `waiting`, `in_progress`, `awaiting_review`, `changes_requested`, `integrated`, `blocked`.
- **Sequential groups (`01`–`33`)**: Each group depends on the previous group's reviewed, integrated result. Do not dispatch `RQXP-1A` (Group `02`) until `RQXP-0A` (Group `01`) passes independent review and is integrated.
- **Same-group parallelism**: Rows sharing a group may run concurrently (up to 4 total sessions) only after shared interfaces are approved, a single `base` SHA is frozen, and the coordinator assigns disjoint exclusive write paths (planning areas below are boundaries, not final file lists).
- **Key ordering anchors**: Row `003` (`1B.2`) freezes typed errors and shared foundation types before `004`–`006`; row `013` (`1G`) builds local credit primitives before `014` (`1F`) integrates checkout; slice boundary gates require a reviewed exit report after Groups `11` (Slice 1), `16` (Slice 2), `24` (Slice 3), and `30` (Slice 4).
- **Trace references**: `F*` and `T*` map to [CONTROLS.md](../verification/CONTROLS.md) and [ACCEPTANCE.md](../verification/ACCEPTANCE.md); `ECO-*` maps to [ECOMMERCE.md](../ECOMMERCE.md#additional-acceptance-cases).

## Planned tasks (48 rows)

| No. | ID | Group | Assignment | Primary area | Skills | Trace | Owner | State | Branch | Base | Head | Review | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 001 | RQXP-0A | 01 | Agent instructions and handoffs | AGENTS.md + .agents/skills + docs/implementation | A R Q | F28 F29 | implementation-agent | awaiting_review | chore/rqxp-0a-agent-readiness | 24e3a2af989ba598de0fc823df51031e3134d579 | see branch HEAD | open | [0A-VERIFICATION.md](0A-VERIFICATION.md) |
| 002 | RQXP-1A | 02 | Test harness and CI | core/test harness + vitest.config.ts + CI + workspace scripts | T Q A | F29 | unassigned | waiting | — | — | — | — | — |
| 003 | RQXP-1B.2 | 03 | Typed errors and shared contracts | foundation/errors.ts + shared foundation types | I A T | F22 F27 | unassigned | waiting | — | — | — | — | — |
| 004 | RQXP-1B.1 | 04 | Exact money primitives | foundation/money.ts | T M I | F08 F15 | unassigned | waiting | — | — | — | — | — |
| 005 | RQXP-1B.3 | 04 | Logging and redaction | foundation/logger.ts | S H T | F22 F30 | unassigned | waiting | — | — | — | — | — |
| 006 | RQXP-1B.5 | 04 | Reference generation | foundation/reference.ts | T P A | F01 F15 | unassigned | waiting | — | — | — | — | — |
| 007 | RQXP-1B.4 | 05 | Validated configuration | foundation/config.ts | I S H | F20 F28 | unassigned | waiting | — | — | — | — | — |
| 008 | RQXP-1C.1 | 06 | PostgreSQL connections and transactions | infra/database client + codecs + transaction API | M A Q | F08 F31 | unassigned | waiting | — | — | — | — | — |
| 009 | RQXP-1C.2 | 07 | Installer and migration locking | infra/database/migrations runner | M H Q | F26 T09 | unassigned | waiting | — | — | — | — | — |
| 010 | RQXP-1C.3 | 08 | Migration 001 and role boundaries | infra/database/migrations schema + grants + database types | M H Q | F05 F23 F26 T07 T09 | unassigned | waiting | — | — | — | — | — |
| 011 | RQXP-1D | 09 | Customers, merchant bindings and vault | domain/customers + infra/vault | H S Q | F05 F20 T07 T08 | unassigned | waiting | — | — | — | — | — |
| 012 | RQXP-1E | 09 | Durable command identity | orchestration/idempotency | M T Q | F03 T02 | unassigned | waiting | — | — | — | — | — |
| 013 | RQXP-1G | 09 | Signed credit lots and spending | domain/credits | M T Q | F06 F07 F08 T04 T05 | unassigned | waiting | — | — | — | — | — |
| 014 | RQXP-1F | 10 | Order, attempt and settlement | domain/checkout + payments + settlement | M A Q | F01 F04 F11 F17 T01 T02 | unassigned | waiting | — | — | — | — | — |
| 015 | RQXP-1H | 11 | Refund reservations and Slice 1 review | domain/refunds primitives + Slice 1 verification | M Q R | F02 F07 F29 T01–T09 | unassigned | waiting | — | — | — | — | — |
| 016 | RQXP-2A | 12 | Provider contract, router and transport | infra/providers shared files + fixture contracts | P I H | F13 F14 F15 T13 | unassigned | waiting | — | — | — | — | — |
| 017 | RQXP-2B | 13 | Paystack adapter | infra/providers/paystack | P T H | F02 F13 F15 T12 T15 | unassigned | waiting | — | — | — | — | — |
| 018 | RQXP-2C | 13 | Stripe adapter | infra/providers/stripe | P T H | F02 F14 F15 T12 T13 | unassigned | waiting | — | — | — | — | — |
| 019 | RQXP-2D | 13 | Flutterwave v3 adapter | infra/providers/flutterwave | P T H | F02 F15 F16 T12 T13 | unassigned | waiting | — | — | — | — | — |
| 020 | RQXP-2E | 14 | Raw webhook routes and durable inbox | interfaces/http webhook handlers + orchestration/webhooks | P H T | F16 T14 T16 | unassigned | waiting | — | — | — | — | — |
| 021 | RQXP-2F | 14 | PostgreSQL hook delivery | orchestration/hooks | M T Q | F17 T10 T17 | unassigned | waiting | — | — | — | — | — |
| 022 | RQXP-2G | 14 | Shared repair worker | orchestration/reconciliation claims + runner | M Q D | F18 F19 T11 T16 | unassigned | waiting | — | — | — | — | — |
| 023 | RQXP-2H | 15 | Optional BullMQ integration | infra/queue/bullmq + optional queue wiring | A Q T | F17 T17 | unassigned | waiting | — | — | — | — | — |
| 024 | RQXP-2I | 16 | Provider integration and Slice 2 review | integration wiring + Slice 2 verification | P Q R | F15 F16 F17 F29 T10–T17 | unassigned | waiting | — | — | — | — | — |
| 025 | RQXP-3A | 17 | Versioned plans and billing identities | domain/subscriptions plans + occurrences | M P I | F09 T19 T22 | unassigned | waiting | — | — | — | — | — |
| 026 | RQXP-3B | 18 | Trials, extensions and conversion | domain/subscriptions trials | M P T | F09 F10 F14 T20 T23 | unassigned | waiting | — | — | — | — | — |
| 027 | RQXP-3C | 19 | Renewals and cancellations | domain/subscriptions lifecycle | M P T | F09 F10 F13 T19 T21 T22 | unassigned | waiting | — | — | — | — | — |
| 028 | RQXP-3D | 20 | Entitlement decisions | domain/entitlements | M T I | F10 F11 T20 T21 | unassigned | waiting | — | — | — | — | — |
| 029 | RQXP-3E | 20 | Full, partial and item refunds | domain/refunds + refund integration tests | M P Q | F02 F07 T03 T06 T12 ECO-05 | unassigned | waiting | — | — | — | — | — |
| 030 | RQXP-3F | 21 | Disputes and outside adjustments | domain/payments cases + settlement corrections | M H Q | F04 F12 T18 T24 | unassigned | waiting | — | — | — | — | — |
| 031 | RQXP-3G | 22 | Status and scheduled recovery | interfaces/http status + cron + reconciliation service | H M Q | F18 F19 T11 T26 | unassigned | waiting | — | — | — | — | — |
| 032 | RQXP-3H | 23 | Fair scheduling and query capacity | reconciliation scheduling + measured index migrations | Q D M | F19 F30 F33 T25 T26 | unassigned | waiting | — | — | — | — | — |
| 033 | RQXP-3I | 23 | Retention and rights operations | privacy services + reconciliation cleanup module | H S Q | F22 F24 T30 | unassigned | waiting | — | — | — | — | — |
| 034 | RQXP-3J | 24 | Billing integration and Slice 3 review | billing composition + Slice 3 verification | M Q R | F29 F30 T10–T26 | unassigned | waiting | — | — | — | — | — |
| 035 | RQXP-4A | 25 | SDK and public integration surface | interfaces/sdk + core entry points + shared HTTP exports | I A H | F27 F28 | unassigned | waiting | — | — | — | — | — |
| 036 | RQXP-4B | 26 | Hosted, redirect and custom checkout | interfaces/hosted-checkout + checkout route module | I H Q | F01 F22 F27 T27 T29 | unassigned | waiting | — | — | — | — | — |
| 037 | RQXP-4C | 26 | Shared administration API | interfaces/admin + admin route module | H S Q | F20 F21 F22 T28 T29 | unassigned | waiting | — | — | — | — | — |
| 038 | RQXP-4D | 27 | Embedded dashboard | packages/dashboard | I H Q | F21 F28 T28 | unassigned | waiting | — | — | — | — | — |
| 039 | RQXP-4E | 27 | CLI and package alias | packages/cli commands + packages/rqxp | I A Q | F26 F28 F32 T31 | unassigned | waiting | — | — | — | — | — |
| 040 | RQXP-4F | 28 | Standalone dashboard and container | apps/standalone + Docker + Compose + .env.example | H S Q | F21 F25 F31 T28 T29 | unassigned | waiting | — | — | — | — | — |
| 041 | RQXP-4G | 28 | Merchant-facing agent guidance | packages/cli/skill + guidance templates | I A R | F27 F28 T31 | unassigned | waiting | — | — | — | — | — |
| 042 | RQXP-4H | 28 | Store and playground flows | apps/playground + merchant example tests | M I Q | F11 F27 T27 ECO-01–ECO-06 | unassigned | waiting | — | — | — | — | — |
| 043 | RQXP-4I | 29 | Runtime and package compatibility | consumer fixtures + compatibility CI | A Q D | F28 F31 F32 T31 | unassigned | waiting | — | — | — | — | — |
| 044 | RQXP-4J | 29 | Privacy and restore rehearsal | recovery fixtures + operational verification | H M Q | F20 F24 F30 T30 T32 | unassigned | waiting | — | — | — | — | — |
| 045 | RQXP-4K | 30 | Integrated product and Slice 4 review | end-to-end suites + Slice 4 verification | R H Q | F21 F29 F31 T27–T32 ECO-01–ECO-06 | unassigned | waiting | — | — | — | — | — |
| 046 | RQXP-R1 | 31 | Independent release review | release evidence + audit disposition | R H Q | F01–F33 T01–T32 ECO-01–ECO-06 | unassigned | waiting | — | — | — | — | — |
| 047 | RQXP-R2 | 32 | Package release rehearsal | release workflow + package manifest + support policy | S A Q | F25 F31 F32 T31 | unassigned | waiting | — | — | — | — | — |
| 048 | RQXP-R3 | 33 | Pilot and launch decision | pilot plan + signed decision record | R M H | F24 F30 F32 T32 | unassigned | waiting | — | — | — | — | — |

## Group integration record

| Group | Depends on | Tasks | Slice gate | Frozen Base | Integration Commit | Combined Checks | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | Slice 0 (`24e3a2af`) | `RQXP-0A` | Milestone 0A review | `24e3a2af989ba598de0fc823df51031e3134d579` | pending | pending | awaiting_review |
| 02 | Group 01 | `RQXP-1A` | — | — | — | — | waiting |
| 03 | Group 02 | `RQXP-1B.2` | — | — | — | — | waiting |
| 04 | Group 03 | `RQXP-1B.1`, `RQXP-1B.3`, `RQXP-1B.5` | — | — | — | — | waiting |
| 05 | Group 04 | `RQXP-1B.4` | — | — | — | — | waiting |
| 06 | Group 05 | `RQXP-1C.1` | — | — | — | — | waiting |
| 07 | Group 06 | `RQXP-1C.2` | — | — | — | — | waiting |
| 08 | Group 07 | `RQXP-1C.3` | — | — | — | — | waiting |
| 09 | Group 08 | `RQXP-1D`, `RQXP-1E`, `RQXP-1G` | — | — | — | — | waiting |
| 10 | Group 09 | `RQXP-1F` | — | — | — | — | waiting |
| 11 | Group 10 | `RQXP-1H` | Slice 1 exit report | — | — | — | waiting |
| 12 | Group 11 + Slice 1 exit | `RQXP-2A` | — | — | — | — | waiting |
| 13 | Group 12 | `RQXP-2B`, `RQXP-2C`, `RQXP-2D` | — | — | — | — | waiting |
| 14 | Group 13 | `RQXP-2E`, `RQXP-2F`, `RQXP-2G` | — | — | — | — | waiting |
| 15 | Group 14 | `RQXP-2H` | — | — | — | — | waiting |
| 16 | Group 15 | `RQXP-2I` | Slice 2 exit report | — | — | — | waiting |
| 17 | Group 16 + Slice 2 exit | `RQXP-3A` | — | — | — | — | waiting |
| 18 | Group 17 | `RQXP-3B` | — | — | — | — | waiting |
| 19 | Group 18 | `RQXP-3C` | — | — | — | — | waiting |
| 20 | Group 19 | `RQXP-3D`, `RQXP-3E` | — | — | — | — | waiting |
| 21 | Group 20 | `RQXP-3F` | — | — | — | — | waiting |
| 22 | Group 21 | `RQXP-3G` | — | — | — | — | waiting |
| 23 | Group 22 | `RQXP-3H`, `RQXP-3I` | — | — | — | — | waiting |
| 24 | Group 23 | `RQXP-3J` | Slice 3 exit report | — | — | — | waiting |
| 25 | Group 24 + Slice 3 exit | `RQXP-4A` | — | — | — | — | waiting |
| 26 | Group 25 | `RQXP-4B`, `RQXP-4C` | — | — | — | — | waiting |
| 27 | Group 26 | `RQXP-4D`, `RQXP-4E` | — | — | — | — | waiting |
| 28 | Group 27 | `RQXP-4F`, `RQXP-4G`, `RQXP-4H` | — | — | — | — | waiting |
| 29 | Group 28 | `RQXP-4I`, `RQXP-4J` | — | — | — | — | waiting |
| 30 | Group 29 | `RQXP-4K` | Slice 4 exit report | — | — | — | waiting |
| 31 | Group 30 + Slice 4 exit | `RQXP-R1` | Release review | — | — | — | waiting |
| 32 | Group 31 | `RQXP-R2` | Package rehearsal | — | — | — | waiting |
| 33 | Group 32 | `RQXP-R3` | Launch sign-off | — | — | — | waiting |
