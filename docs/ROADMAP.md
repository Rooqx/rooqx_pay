# v1 execution roadmap

[ADR-001](adr/ADR-001.md) defines the order. This revision is the detailed gate list. The only completed implementation stage is the Slice 0 scaffold. Require a reviewed exit report before starting the next slice. A design change alone closes no implementation check.

## Gates

| Slice | Build | Evidence required to exit |
| --- | --- | --- |
| 0 · Reset and guardrails | Preserve archive, MIT, monorepo, import rules, Changesets, package checks and PostgreSQL harness. | [Historical verification](verification/SLICE-0-VERIFICATION.md) and green clean-install scaffold CI. |
| 1 · Financial primitives | [RFC-001](rfc/RFC-001.md) and [RFC-003](rfc/RFC-003.md). Bootstrap migration 001, account and order identity, scoped relations, vault, attempts, receipts, operation claims, exact money, credit lots, settlement and refund reservation primitive. | T01–T09 on PostgreSQL 16. Concurrent and interrupted installers, role restrictions, cross-owner denials, one checkout winner, 100 spends, conflicting reservations, expiry during waits, rotation and stale workers. Review actual schema and triggers. |
| 2 · Provider evidence and delivery | [RFC-002](rfc/RFC-002.md), [RFC-005](rfc/RFC-005.md) and repair primitives from [RFC-004](rfc/RFC-004.md). Raw handlers, adapters, inbox, one-time settlement, verified receipts and PostgreSQL outbox. Add BullMQ after the poller works. | T10–T17. Offline fixtures for all rails, lost reply tests, signature migration, currency vectors, idempotent consumer and Redis outage. Run initial scheduler and provider tests with controlled workers. Complete official sandbox proof per capability before enabling it. |
| 3 · Billing and reconciliation | Subscription revisions, local and native trials, occurrence history, entitlements, full and item refunds, assessments, adjustments, protected pull and cron, fair recovery, cleanup and indexes. | T18–T26 plus rerun T10–T17 against the complete integration. Verify long provider outages, period edges, cases, 429 pressure, missed callbacks and stale lease recovery. Measure drain capacity. |
| 4 · Checkout and distribution | [RFC-006](rfc/RFC-006.md), [store integration](ECOMMERCE.md), both dashboards, scoped credentials, CLI and alias, agent guidance, Next.js playground, standalone image. | T27–T32 and ECO-01–06. Verify all presentations, admin denial and reauthentication, generated examples, headless init and doctor, package recovery, container isolation, privacy and restoration. |

Use the [scenario catalog](verification/ACCEPTANCE.md) and [control register](verification/CONTROLS.md). Resolve the 16 pre-implementation decisions before dependent work. Demonstrate the 14 production requirements and record disposition for the three v1 recommendations. Every slice keeps earlier tests green. Release only measured [runtime combinations](OPERATIONS.md#f31) and [provider capabilities](verification/PROVIDERS.md). Each deployment also owns its [market assessment](PRIVACY.md).

## Deferred scope

- Centralized multi-project management and project routing. Each app gets an independent installation and optional single-app wrapper.
- Dedicated QStash integration. The existing export stays an unavailable placeholder. Standalone outbound third-party webhook hosting is outside this product boundary.
- Advanced analytics, custom reports, team administration, external KMS, scheduled automatic key rotation and advanced vault policies.
- Marketplace splits, escrow, seller payouts, wallet transfers, custody and redeemable balances. Reassess the regulatory perimeter before expanding.
- Hybrid recurring credit grants, rollover rules, custom collection clocks and unsupported proration.
- Payout or bank statement reconciliation, alternative storage engines such as MySQL or SQLite/Turso and ORM schema generation.
- Built-in VAT or tax calculation, inventory, shipping, returns processing and a commerce storefront. A store can supply approved tax, shipping and item allocations for payment and refunds.
- Inline payment popups and direct card collection. Keep card entry provider-hosted.
