# Rooqx Pay documentation

The source of truth for Rooqx Pay v1.0: product intent, accepted architecture, technical specifications, delivery order and verification evidence.

## Start here

| Document | Purpose |
| --- | --- |
| [Product Requirements Document (PRD)](PRD.md) | What we are building, for whom, and the boundaries of v1.0. |
| [Architecture overview](../ARCHITECTURE.md) | One-page system map, import rules and end-to-end payment trace. |
| [ADR-001 — Architecture reset and execution plan](adr/ADR-001.md) | Accepted monorepo topology, architecture decisions and Slice 0–4 execution order. |
| [Delivery roadmap](ROADMAP.md) | Implementation sequence, hard exit gates and explicitly deferred post-v1 scope. |
| [Slice 0 verification report](verification/SLICE-0-VERIFICATION.md) | Secret scanning, archive provenance and scaffold verification results. |

Read the PRD for the product context, then ADR-001 for the accepted technical direction. The ADR's execution plan supersedes the PRD's earlier delivery sequence. Use the relevant RFC below when implementing a slice; do not begin the next slice before its predecessor's exit gate passes.

## Approved v1 scope revision (2026-12-16)

The [PRD](PRD.md) and [ADR-001](adr/ADR-001.md) record independent single-application installs, both dashboard modes, the scoped optional encrypted vault, PostgreSQL outbox and optional BullMQ. QStash integration, centralized multi-project operation and advanced admin/vault features are deferred. Reconciliation uses `RQXP_CRON_SECRET`.

The original imported specification versions are preserved in [the pre-revision commit](https://github.com/Rooqx/rooqx_pay/tree/e47a95cc58c9fc2f1a4ce3e7d1b6c138ff75ff2d/docs). Slice 0 verification checksums refer to those original exports. The scope revision does not resolve the separate engineering audit findings.

## Technical specifications (RFCs)

| RFC | Scope |
| --- | --- |
| [RFC-001](rfc/RFC-001.md) | Core data model, Secret Vault, locking and credit ledger. |
| [RFC-002](rfc/RFC-002.md) | Webhooks, raw-body signature verification and developer hooks. |
| [RFC-003](rfc/RFC-003.md) | Multi-layer idempotency and crash recovery. |
| [RFC-004](rfc/RFC-004.md) | Pull-on-return and serverless reconciliation. |
| [RFC-005](rfc/RFC-005.md) | Stripe, Paystack and Flutterwave provider adapters. |
| [RFC-006](rfc/RFC-006.md) | Hosted checkout, fail-closed admin dashboard, CLI and AI agent skill. |

## Architecture decisions (ADRs)

| Decision | Status |
| --- | --- |
| [ADR-001 — Architecture reset, monorepo topology and execution plan](adr/ADR-001.md) | Accepted |

## Reading order by implementation slice

| Slice | Required reading |
| --- | --- |
| 0 — Reset and guardrails | [ADR-001](adr/ADR-001.md), [architecture overview](../ARCHITECTURE.md) |
| 1 — Financial core, vault and idempotency | [RFC-001](rfc/RFC-001.md), [RFC-003](rfc/RFC-003.md) |
| 2 — Provider rails, webhooks and outbox | [RFC-002](rfc/RFC-002.md), [RFC-005](rfc/RFC-005.md) |
| 3 — Subscriptions, trials, refunds and reconciliation | [RFC-004](rfc/RFC-004.md), [RFC-005](rfc/RFC-005.md) |
| 4 — Checkout, dashboard, CLI and skill | [RFC-006](rfc/RFC-006.md) |

The [roadmap](ROADMAP.md) defines the exact scope and exit gate for each slice.

## Directory conventions

```text
docs/
├── README.md                         # Documentation index (this file)
├── PRD.md                            # Product requirements
├── ROADMAP.md                        # Delivery plan and exit gates
├── adr/
│   └── ADR-001.md                    # Accepted architecture decision
├── rfc/
│   ├── RFC-001.md
│   ├── RFC-002.md
│   ├── RFC-003.md
│   ├── RFC-004.md
│   ├── RFC-005.md
│   └── RFC-006.md
└── verification/
    └── SLICE-0-VERIFICATION.md        # Exit-gate evidence
```

- Preserve the original imported PRD, RFCs and ADRs in Git history; substantive changes require an explicit revision or superseding decision.
- Assign new RFCs and ADRs the next unused zero-padded identifier in their respective directories. Record status, context, decisions, constraints and relevant links in the document itself.
- Keep the roadmap aligned with accepted architecture decisions, and record exit-gate results in `verification/`. Use relative links for repository-local documents.
- If specifications conflict, document the discrepancy and seek an accepted decision rather than silently changing a financial invariant.
