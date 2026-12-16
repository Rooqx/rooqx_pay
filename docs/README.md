# Rooqx Pay documentation

**16 December 2026 · v1 design revision.** The [repository](../README.md) is at Slice 0. This specification incorporates the audit decisions and defines implementation tests. Payment processing, migrations and dashboard actions remain pending.

## Where to start

| Task | Read |
| --- | --- |
| Understand the five SDK namespaces and product boundaries | [Product requirements](PRD.md) |
| Sell a physical or digital product | [Store integration, example amounts and receipt handling](ECOMMERCE.md) |
| Understand module boundaries and trade-offs | [Architecture](../ARCHITECTURE.md) and [ADR-001](adr/ADR-001.md) |
| Plan an implementation slice | [Roadmap and exit gates](ROADMAP.md) |
| Operate or release a deployment | [Operations](OPERATIONS.md) and [privacy and market review](PRIVACY.md) |
| Trace an audit item | [33 findings and 270 engineering controls](verification/CONTROLS.md), [57 provider checks](verification/PROVIDERS.md) and [32 scenarios](verification/ACCEPTANCE.md) |
| Inspect current scaffold evidence | [Slice 0 verification](verification/SLICE-0-VERIFICATION.md) |

## Technical contracts

| Specification | Primary responsibility |
| --- | --- |
| [RFC-001](rfc/RFC-001.md) | Relational model, settlement, access, credit lots, roles, credentials and migration design. |
| [RFC-002](rfc/RFC-002.md) | Authenticated intake, durable processing and recoverable developer hooks. |
| [RFC-003](rfc/RFC-003.md) | Business command identity, checkout claims, refund reservations and uncertain outcomes. |
| [RFC-004](rfc/RFC-004.md) | Browser status, scheduled recovery, fairness, deadlines and measurement. |
| [RFC-005](rfc/RFC-005.md) | Stripe, Paystack and Flutterwave v3 capabilities, money, evidence and lost responses. |
| [RFC-006](rfc/RFC-006.md) | Hosted checkout, both dashboards, configuration, CLI and generated guidance. |

## Revision history and conventions

The [original imported documents](https://github.com/Rooqx/rooqx_pay/tree/e47a95cc58c9fc2f1a4ce3e7d1b6c138ff75ff2d/docs) are preserved in Git history. Slice 0 checksums refer to those exports. The [audited baseline](https://github.com/Rooqx/rooqx_pay/tree/db10d5431e15696b610825a4654abf503f6988b6/docs) records the independent-installation scope revision. The current revision retains both dashboards, the optional vault, PostgreSQL delivery with optional BullMQ and `RQXP_CRON_SECRET`.

Keep the PRD authoritative for product behavior, ADR-001 for architecture, the roadmap for sequencing and the owning RFC for each detailed protocol. Resolve contradictions with an explicit revision or superseding decision before implementing the disputed invariant. Use the next unused zero-padded identifier for new RFCs and ADRs, include status, context and rationale, and link related documents using relative paths. Keep gate reports in `verification/` separate from proposed tests.
