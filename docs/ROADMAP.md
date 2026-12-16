# v1.0 execution roadmap (Slice 0–4)

Source of truth: [ADR-001 §7](adr/ADR-001.md). See the [documentation index](README.md) for the complete specification set.

Each slice is vertically testable and enforces a hard **Exit Gate** before moving on—ensuring UI is never built atop an unproven financial ledger.

| Slice | Scope & Linked Specs | Hard Exit Gate (Must Pass in CI) |
| :---- | :---- | :---- |
| **Slice 0: Reset & Guardrails** | Run `gitleaks` on legacy repo; tag `archive/nestjs-v0`; reset `main` with MIT `LICENSE`, root `README.md` (local setup guide), `ARCHITECTURE.md`, `pnpm`/Turborepo, `.dependency-cruiser.cjs`, Changesets, Testcontainers Postgres 16 harness, and `publint`/`attw`. | `pnpm build`, `pnpm lint`, `dependency-cruiser`, and `publint`/`attw` pass green on clean repo scaffold. |
| **Slice 1: Financial Core, Vault & Idempotency** | RFC-001 \+ RFC-003: `foundation/`, `infra/database/` (Migration `001`, 20 tables, `BIGINT` safe-int codec, UUIDv7), `infra/vault/` (`SecretVault` HKDF \+ AAD), `domain/customers`, `domain/payments`, `domain/credits`, `domain/settlement`, `orchestration/idempotency`. | Real Postgres 16 suite passes: 100-way parallel `credits.deduct()`, parallel `$60+$60` over-refund race, composite FK test/live isolation rejection, Vault AAD tamper failure, and 61-second `resource_id` crash recovery. |
| **Slice 2: Multi-Rail Adapters, Webhooks & Outbox** | RFC-002 \+ RFC-005: `infra/providers/` (Stripe, Paystack, Flutterwave v3 via native `fetch()` \+ Zod), `orchestration/webhooks/`, `orchestration/hooks/` (`hook_deliveries`, default PostgreSQL dispatcher, then optional `/queue/bullmq`), `interfaces/http/` (`nextHandler`, `honoHandler`, `nodeHandler`). | Offline contract fixture tests pass for all 3 rails (including `UGX`/`ISK`/`XOF` 100x scaling, Flutterwave `completed` vs `completed-*`, partial-refund dedupe, `express.json()` guard, and dual-key `.env` rotation). |
| **Slice 3: Subscriptions, Trials, Refunds & Self-Healing** | RFC-004 \+ RFC-005: `domain/subscriptions/` (immutable plan sync, cardless trials, `extendTrial()`), `domain/entitlements/` (time-aware grace window), `domain/refunds/` (Paystack `retryRefund` \+ PII redaction), Pull-on-Return (`/sessions/:token/status` 3s atomic guard), Serverless Cron Reconciler (`job_leases`, 70% landing runway, 30-day payload scrub). | Concurrent trial-upgrade uniqueness, multi-tab 3s single-caller election, PgBouncer-safe `job_leases` contention, and overdue subscription/trial sweep tests pass on Postgres 16\. |
| **Slice 4: Checkout Page, Dashboard, CLI, Skill & Playground** | RFC-006: Zero-JS Hosted Checkout Page (dynamic `form-action` CSP \+ stateless HMAC CSRF), fail-closed Admin API (3-condition dev allowlist, HKDF cookie, Postgres login lockout), `<RooqxPayDashboard />` (embedded and standalone with scoped credential management), `npx rqxp` CLI \+ `packages/rqxp`, `.agents/skills/rooqx-pay/SKILL.md`, `apps/playground`, `apps/standalone` single-app Docker image. | End-to-end Playwright test in `apps/playground` passes Chrome CSP redirect check, fail-closed prod admin `403`, zero-ngrok `localhost` checkout \-\> credits \-\> `onPaymentSucceeded`, and headless `npx rqxp init --yes && npx rqxp doctor --json`. |

## Post-v1 roadmap

The following explicitly deferred work is recorded in the linked source specifications and the approved scope revision to ADR-001; no dates or sequencing are implied.

- Centralized multi-project standalone operation and project-specific routing — post-v1 ([ADR-001 §3](adr/ADR-001.md)). Each app retains an independent installation and default project.
- Dedicated QStash integration — post-v1 ([RFC-002 §3](rfc/RFC-002.md)). PostgreSQL outbox plus optional BullMQ remain in v1.
- Advanced analytics, custom reporting, administrative team management, external KMS, automated scheduled key rotation and advanced vault policies — post-v1 ([RFC-006 §3](rfc/RFC-006.md)). Embedded and standalone dashboards with scoped, optional credentials remain in v1.

- Marketplace splits, seller subaccount payouts, P2P wallet transfers and custody ledgers — post-v1 plugins ([PRD §3](PRD.md), [RFC-005 §3](rfc/RFC-005.md)).
- Hybrid credit subscriptions (recurring credit grants on subscription renewal) — post-v1 ([PRD §3](PRD.md), [RFC-001 §3](rfc/RFC-001.md)).
- Bank-statement settlement and payout file reconciliation (CSV/MT940) — post-v1 ([RFC-004 §3](rfc/RFC-004.md)).
- MySQL and SQLite/Turso storage adapters — v2, behind an internal StorageAdapter contract ([PRD §3](PRD.md)).
- Tax/VAT calculation remains provider-owned or a future integration ([PRD §3](PRD.md)).

The accepted ADR-001 build order supersedes the earlier phased plan in the PRD. Do not begin the next slice until the current slice's exit gate has passed and been reviewed.
