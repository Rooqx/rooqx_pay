# Engineering control register

**16 December 2026 · design baseline.** Covers 270 engineering controls and [57 provider checks](PROVIDERS.md) for **327 total**. Use the original IDs when adding evidence. Ratings refer to [the audited revision](https://github.com/Rooqx/rooqx_pay/tree/db10d5431e15696b610825a4654abf503f6988b6). Documentation revisions do not prove implementation.

| Baseline | Engineering | Providers | Treatment |
| --- | ---: | ---: | --- |
| Pass | 36 | 9 | Preserve the requirement and add regression evidence. |
| Partial | 174 | 38 | Implement the missing portions and verify the full criterion. |
| Fail | 23 | 6 | Replace conflicting behavior and add a negative regression. |
| Missing | 20 | 3 | Implement and test the stated contract. |
| Unverifiable | 6 | 1 | Collect measured or sandbox evidence before claiming support. |
| Deferred | 9 | 0 | Keep outside the v1 surface. Reopen on scope change. |
| N/A | 2 | 0 | Reassess if the product boundary changes. |

## Finding index

Each linked section contains its decision and acceptance test. The gate states when the decision or proof is needed. Every implementation remains **open**. The [scenario catalog](ACCEPTANCE.md#scenario-catalog) exercises shared failure modes. Also run each finding's specific acceptance test, including where several findings share one scenario.

| Finding | Severity | Gate | Required change | Related scenarios |
| --- | --- | --- | --- | --- |
| [F01](../rfc/RFC-003.md#f01) | Critical | Before implementation | Claim the checkout before network I/O | T01 |
| [F02](../rfc/RFC-003.md#f02) | Critical | Before implementation | Give each refund a provider-specific recovery rule | T03, T12 |
| [F03](../rfc/RFC-003.md#f03) | High | Before implementation | Separate business identity, replay cache and worker lease | T02, T12 |
| [F04](../rfc/RFC-003.md#f04) | High | Before implementation | Separate checkout expiry from payment finality | T18 |
| [F05](../rfc/RFC-001.md#f05) | High | Before implementation | Enforce ownership on the relationships that move value | T07, T14 |
| [F06](../rfc/RFC-001.md#f06) | High | Before implementation | Specify a credit subledger for non-transferable units | T04, T06 |
| [F07](../rfc/RFC-001.md#f07) | High | Before implementation | Reverse purchased units proportionally on confirmed refunds | T06 |
| [F08](../rfc/RFC-001.md#f08) | High | Before implementation | Publish one transaction and arithmetic contract | T04, T05 |
| [F09](../rfc/RFC-001.md#f09) | High | Before implementation | Bind subscriptions to immutable terms and verified billing periods | T19, T22, T23 |
| [F10](../rfc/RFC-001.md#f10) | High | Before implementation | Give subscription access an explicit end | T20, T21 |
| [F11](../rfc/RFC-001.md#f11) | High | Before implementation | Complete one-time purchases in the settlement transaction | T27 |
| [F12](../rfc/RFC-001.md#f12) | High | Before implementation | Represent disputes and outside adjustments explicitly | T24 |
| [F13](../rfc/RFC-005.md#f13) | High | Before production | Make Paystack signing migration and failed renewals explicit | T15, T19 |
| [F14](../rfc/RFC-005.md#f14) | High | Before production | Split Stripe evidence by payment, trial and renewal | T19, T20 |
| [F15](../rfc/RFC-005.md#f15) | High | Before production | Validate provider capabilities and money before sending | T13, T14 |
| [F16](../rfc/RFC-002.md#f16) | High | Before production | Persist verified notifications, then reconcile the actual resource | T10, T14, T16 |
| [F17](../rfc/RFC-002.md#f17) | High | Before implementation | Make PostgreSQL responsible for delivery even when BullMQ is enabled | T10, T17 |
| [F18](../rfc/RFC-004.md#f18) | High | Before production | Authenticate scheduled recovery and monitor its heartbeat | T11, T18 |
| [F19](../rfc/RFC-004.md#f19) | High | Before production | Bound and fairly schedule recovery work | T25, T26 |
| [F20](../rfc/RFC-001.md#f20) | High | Before implementation | Separate merchant identity from every version of its secrets | T08, T15 |
| [F21](../rfc/RFC-006.md#f21) | High | Before production | Authorize each admin action and record an accountable actor | T28 |
| [F22](../rfc/RFC-006.md#f22) | High | Before production | Keep reusable checkout links and sensitive data out of diagnostics | T29 |
| [F23](../rfc/RFC-001.md#f23) | High | Before implementation | Enforce append-only financial history within a clear trust boundary | T07, T32 |
| [F24](../PRIVACY.md#f24) | High | Before production | Ship a global deployment and privacy checklist | T30 |
| [F25](../OPERATIONS.md#f25) | Medium | Recommended for v1 | Minimize the database and container environment | T29 |
| [F26](../rfc/RFC-001.md#f26) | High | Before implementation | Bootstrap migration locking before ordinary tables exist | T09, T31 |
| [F27](../rfc/RFC-006.md#f27) | High | Before production | Give the host one safe purchase integration | T27, T29 |
| [F28](../rfc/RFC-006.md#f28) | Medium | Recommended for v1 | Make the public vocabulary executable | T31 |
| [F29](ACCEPTANCE.md#f29) | High | Before production | Require evidence for the actual financial claims | T01–T32 |
| [F30](../OPERATIONS.md#f30) | High | Before production | Make recovery measurable and rehearsable | T11, T24, T32 |
| [F31](../OPERATIONS.md#f31) | Medium | Before production | Publish a tested support matrix for runtimes and drivers | T09, T31 |
| [F32](../OPERATIONS.md#f32) | Medium | Before production | Make releases verifiable and recoverable | T31 |
| [F33](../rfc/RFC-004.md#f33) | Medium | Recommended for v1 | Bound database work before adding infrastructure | T25 |

## Engineering checks

The last column points to the implementation contract and representative tests. For a prior pass, preserve the cited behavior in regression coverage. For deferred or inapplicable capabilities, verify that v1 exposes no usable path. Each row requires a result against its own criterion. A shared scenario alone cannot close all linked rows.

### Architecture and module depth

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| ARC-01 | Four layers and one settlement boundary are explicit | Pass | Retain · [Architecture](../../ARCHITECTURE.md) |
| ARC-02 | Domain logic stays independent of the host UI | Pass | Retain · [Architecture](../../ARCHITECTURE.md) |
| ARC-03 | Settlement writers need enforceable ownership and regression tests | Partial | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| ARC-04 | Dependency direction and cycles have CI rules | Pass | Retain · [Architecture](../../ARCHITECTURE.md) |
| ARC-05 | Provider contracts isolate transport from payment decisions | Pass | Retain · [F15](../rfc/RFC-005.md#f15) |
| ARC-06 | Extending a provider requires richer capability checks | Partial | [F15](../rfc/RFC-005.md#f15) · T13, T14 |
| ARC-07 | Additional database adapters remain deferred | Deferred | [Scope boundary](../ROADMAP.md#deferred-scope) |
| ARC-08 | Framework independence needs a supported runtime matrix | Partial | [F31](../OPERATIONS.md#f31) · T09, T31 |
| ARC-09 | One core package keeps required concepts together | Pass | Retain · [Architecture](../../ARCHITECTURE.md) |
| ARC-10 | Provider and database outages need documented service degradation | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| ARC-11 | Long-lived contracts must preserve historical plan meaning | Partial | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| ARC-12 | Each installation serves one app across both dashboard modes | Pass | Retain · [Architecture](../../ARCHITECTURE.md) |
| ARC-13 | The ADR evaluates package, licensing and reset alternatives | Pass | Retain · [Decision](../adr/ADR-001.md) |
| ARC-14 | Count decisions a host must make to complete a safe purchase | Partial | [F27](../rfc/RFC-006.md#f27) · T27, T29 |

### Financial correctness and data integrity

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| FIN-01 | Exact arithmetic includes aggregates, conversion and rounding | Partial | [F08](../rfc/RFC-001.md#f08) · T04, T05 |
| FIN-02 | Currency units, channel limits and provider-specific scaling | Partial | [F15](../rfc/RFC-005.md#f15) · T13, T14 |
| FIN-03 | Durable idempotency beyond response expiry | Fail | [F03](../rfc/RFC-003.md#f03) · T02, T12 |
| FIN-04 | One payable checkout across parallel starts | Fail | [F01](../rfc/RFC-003.md#f01) · T01 |
| FIN-05 | State, fulfillment, history and dispatch commit together | Partial | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| FIN-06 | Provider I/O stays outside database transactions | Pass | Retain · [F08](../rfc/RFC-001.md#f08) |
| FIN-07 | Ledger structure agrees with the accounting claim | Fail | [F06](../rfc/RFC-001.md#f06) · T04, T06 |
| FIN-08 | Cached or derived balances reconstruct from entries | Partial | [F06](../rfc/RFC-001.md#f06) · T04, T06 |
| FIN-09 | Concurrent writes obey the same lock and retry policy | Partial | [F08](../rfc/RFC-001.md#f08) · T04, T05 |
| FIN-10 | Full and partial refunds produce bounded compensations | Partial | [F07](../rfc/RFC-001.md#f07) · T06 |
| FIN-11 | Disputes, reversals and chargebacks have a case lifecycle | Missing | [F12](../rfc/RFC-001.md#f12) · T24 |
| FIN-12 | Reconciliation includes absent callbacks and stalled operations | Partial | [F18](../rfc/RFC-004.md#f18) · T11, T18 |
| FIN-13 | Historical events resist mutation under the runtime role | Fail | [F23](../rfc/RFC-001.md#f23) · T07, T32 |
| FIN-14 | One source of truth distinguishes attempts and orders | Partial | [F04](../rfc/RFC-003.md#f04) · T18 |
| FIN-15 | Unknown external outcomes cannot cause blind resubmission | Fail | [F02](../rfc/RFC-003.md#f02) · T03, T12 |
| FIN-16 | Pending, processing and attention refunds reserve capacity | Pass | Retain · [F02](../rfc/RFC-003.md#f02) |
| FIN-17 | Captured totals, currency and linked refunds agree | Partial | [F05](../rfc/RFC-001.md#f05) · T07, T14 |
| FIN-18 | Fees and net values preserve settlement currency semantics | Partial | [F15](../rfc/RFC-005.md#f15) · T13, T14 |
| FIN-19 | Bank statement and payout file matching | Deferred | [Scope boundary](../ROADMAP.md#deferred-scope) |
| FIN-20 | Custodial or transferable wallet accounting | N/A | [Scope boundary](../ROADMAP.md#deferred-scope) |

### Security and trust boundaries

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| SEC-01 | Trust boundary inventory covers browser, provider and operator | Partial | [F22](../rfc/RFC-006.md#f22) · T29 |
| SEC-02 | Authentication, authorization, revocation and administrative roles | Partial | [F21](../rfc/RFC-006.md#f21) · T28 |
| SEC-03 | Resource ownership across customer and merchant links | Fail | [F05](../rfc/RFC-001.md#f05) · T07, T14 |
| SEC-04 | API credentials are separate from webhook secrets | Partial | [F20](../rfc/RFC-001.md#f20) · T08, T15 |
| SEC-05 | Encrypted secrets, TLS and authenticated context | Partial | [F20](../rfc/RFC-001.md#f20) · T08, T15 |
| SEC-06 | Secret replacement, emergency revocation and backup recovery | Fail | [F20](../rfc/RFC-001.md#f20) · T08, T15 |
| SEC-07 | Current signature formats for all supported accounts | Fail | [F13](../rfc/RFC-005.md#f13) · T15, T19 |
| SEC-08 | Replay and duplicate defenses include business effects | Partial | [F16](../rfc/RFC-002.md#f16) · T10, T14, T16 |
| SEC-09 | Input schemas cover mutually exclusive modes and metadata size | Partial | [F27](../rfc/RFC-006.md#f27) · T27, T29 |
| SEC-10 | Hosted checkout ignores posted prices and plans | Pass | Retain · [Interfaces](../rfc/RFC-006.md) |
| SEC-11 | Sensitive data minimized across every destination | Partial | [F22](../rfc/RFC-006.md#f22) · T29 |
| SEC-12 | Redact tokens, credentials and PII from errors and traces | Partial | [F22](../rfc/RFC-006.md#f22) · T29 |
| SEC-13 | Bound work per principal, request, account and provider | Partial | [F19](../rfc/RFC-004.md#f19) · T25, T26 |
| SEC-14 | Shared dashboard services enforce permissions on every write | Partial | [F21](../rfc/RFC-006.md#f21) · T28 |
| SEC-15 | Unconfigured deployed administration defaults to denial | Pass | Retain · [Interfaces](../rfc/RFC-006.md) |
| SEC-16 | Release provenance and supply-chain controls | Partial | [F32](../OPERATIONS.md#f32) · T31 |
| SEC-17 | Installation, customer and account isolation | Partial | [F05](../rfc/RFC-001.md#f05) · T07, T14 |
| SEC-18 | Privileged actions have protected audit records | Partial | [F23](../rfc/RFC-001.md#f23) · T07, T32 |
| SEC-19 | Browser callbacks cannot authorize a host action | Fail | [F27](../rfc/RFC-006.md#f27) · T27, T29 |
| SEC-20 | Test and live separation includes every relationship | Partial | [F05](../rfc/RFC-001.md#f05) · T07, T14 |
| SEC-21 | Checkout uses output escaping, CSP, framing and cache controls | Pass | Retain · [Interfaces](../rfc/RFC-006.md) |
| SEC-22 | Same-origin and extra-header checks cover admin writes | Pass | Retain · [Interfaces](../rfc/RFC-006.md) |
| SEC-23 | Handoff and return origins checked at use time | Partial | [F22](../rfc/RFC-006.md#f22) · T29 |
| SEC-24 | Database service receives only required variables | Partial | [F25](../OPERATIONS.md#f25) · T29 |
| SEC-25 | Vault context and nonce handling survive rotation | Partial | [F20](../rfc/RFC-001.md#f20) · T08, T15 |
| SEC-26 | Per-session invalidation and proxy-aware rate controls | Partial | [F21](../rfc/RFC-006.md#f21) · T28 |
| SEC-27 | External KMS, scheduled key rotation and team administration | Deferred | [Scope boundary](../ROADMAP.md#deferred-scope) |

### Subscription lifecycle

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| SUB-01 | Map every supported external state or preserve unknown | Partial | [F10](../rfc/RFC-001.md#f10) · T20, T21 |
| SUB-02 | Initial activation requires appropriate evidence | Partial | [F14](../rfc/RFC-005.md#f14) · T19, T20 |
| SUB-03 | Independent renewal records and idempotent provisioning | Fail | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| SUB-04 | Failure handling matches provider dunning behavior | Partial | [F13](../rfc/RFC-005.md#f13) · T15, T19 |
| SUB-05 | Grace stops at explicit cancellation | Fail | [F10](../rfc/RFC-001.md#f10) · T20, T21 |
| SUB-06 | Collection retry schedules remain provider-owned | Pass | Retain · [F09](../rfc/RFC-001.md#f09) |
| SUB-07 | Upgrades preserve old terms and one economic result | Partial | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| SUB-08 | Mid-cycle plan changes and proration are supported or explicitly rejected | Missing | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| SUB-09 | Immediate and period-end cancellation separated by provider | Partial | [F10](../rfc/RFC-001.md#f10) · T20, T21 |
| SUB-10 | Expiry at exact period boundaries and missing dates | Partial | [F10](../rfc/RFC-001.md#f10) · T20, T21 |
| SUB-11 | Card-first and cardless trials have independent activation rules | Partial | [F14](../rfc/RFC-005.md#f14) · T19, T20 |
| SUB-12 | Native trial extensions recover from ambiguous calls | Partial | [F10](../rfc/RFC-001.md#f10) · T20, T21 |
| SUB-13 | Reactivation after terminal or paused status | Partial | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| SUB-14 | Partial uniqueness limits concurrent subscriptions per plan | Pass | Retain · [F09](../rfc/RFC-001.md#f09) |
| SUB-15 | Calendar boundaries, UTC periods and billing anchor changes | Partial | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| SUB-16 | External plan changes and manual cancellation discovery | Partial | [F12](../rfc/RFC-001.md#f12) · T24 |
| SUB-17 | Historical price and feature rules survive deployment | Fail | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| SUB-18 | Multiple paid provider subscriptions for one local slot require compensation | Partial | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| SUB-19 | Record consent, renewal reminders and cancellation evidence | Partial | [F24](../PRIVACY.md#f24) · T30 |

### Entitlements and credits

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| ENT-01 | Local, deterministic feature decisions | Partial | [F10](../rfc/RFC-001.md#f10) · T20, T21 |
| ENT-02 | Source-specific grant and revoke lifecycle | Partial | [F11](../rfc/RFC-001.md#f11) · T27 |
| ENT-03 | One-time access and order receipt semantics | Fail | [F11](../rfc/RFC-001.md#f11) · T27 |
| ENT-04 | Subscription access ends at a policy-defined time | Partial | [F10](../rfc/RFC-001.md#f10) · T20, T21 |
| ENT-05 | Credit spend locks the customer and drains eligible lots | Pass | Retain · [F06](../rfc/RFC-001.md#f06) |
| ENT-06 | Business retries cannot consume the same credits twice | Partial | [F03](../rfc/RFC-003.md#f03) · T02, T12 |
| ENT-07 | Concurrency spans grants, refunds, spend and expiry | Partial | [F08](../rfc/RFC-001.md#f08) · T04, T05 |
| ENT-08 | Expiry reconciles availability to historical entries | Partial | [F06](../rfc/RFC-001.md#f06) · T04, T06 |
| ENT-09 | Renewal top-ups or monthly rollover grants | Deferred | [Scope boundary](../ROADMAP.md#deferred-scope) |
| ENT-10 | Lots cannot store negative or excessive remaining units | Pass | Retain · [F06](../rfc/RFC-001.md#f06) |
| ENT-11 | Refund and clawback policy handles spent units | Fail | [F07](../rfc/RFC-001.md#f07) · T06 |
| ENT-12 | Unique checkout credit allocation | Partial | [F05](../rfc/RFC-001.md#f05) · T07, T14 |
| ENT-13 | Feature changes and multiple grant sources remain consistent | Partial | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| ENT-14 | Define feature limits or explicitly limit v1 to boolean access | Partial | [F11](../rfc/RFC-001.md#f11) · T27 |
| ENT-15 | Reconstruct lot balances and access after restore | Partial | [F06](../rfc/RFC-001.md#f06) · T04, T06 |
| ENT-16 | Adjustments and shortfalls retain unique evidence | Partial | [F07](../rfc/RFC-001.md#f07) · T06 |

### Webhooks, outbox and background work

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| EVT-01 | Duplicate envelopes and duplicate facts converge | Partial | [F16](../rfc/RFC-002.md#f16) · T10, T14, T16 |
| EVT-02 | Out-of-order and tied events use authoritative state | Partial | [F16](../rfc/RFC-002.md#f16) · T10, T14, T16 |
| EVT-03 | Delayed or missing deliveries trigger a pull | Partial | [F18](../rfc/RFC-004.md#f18) · T11, T18 |
| EVT-04 | Durable inbox supports interrupted processing | Partial | [F16](../rfc/RFC-002.md#f16) · T10, T14, T16 |
| EVT-05 | Entity-specific dedupe works without optional fields | Partial | [F16](../rfc/RFC-002.md#f16) · T10, T14, T16 |
| EVT-06 | Acknowledgement policy is consistent across dispatch modes | Fail | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| EVT-07 | Backoff is bounded and respects provider limits | Partial | [F19](../rfc/RFC-004.md#f19) · T25, T26 |
| EVT-08 | Hook dead-letter state and admin retry are specified | Pass | Retain · [Events](../rfc/RFC-002.md) |
| EVT-09 | Failed and pending callbacks both recover | Partial | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| EVT-10 | Replay is scoped and audited | Partial | [F16](../rfc/RFC-002.md#f16) · T10, T14, T16 |
| EVT-11 | Background jobs operate within deadlines | Partial | [F19](../rfc/RFC-004.md#f19) · T25, T26 |
| EVT-12 | Optional queue outage preserves PostgreSQL authority | Partial | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| EVT-13 | Worker concurrency is fenced by job identity | Partial | [F19](../rfc/RFC-004.md#f19) · T25, T26 |
| EVT-14 | Transactional outbox has a unique source and receipt | Partial | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| EVT-15 | Cron contract works with named scheduling providers | Fail | [F18](../rfc/RFC-004.md#f18) · T11, T18 |
| EVT-16 | Recovery covers crash between commit and ACK | Partial | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| EVT-17 | Event schema evolution is pinned and tested | Partial | [F14](../rfc/RFC-005.md#f14) · T19, T20 |
| EVT-18 | Raw body size, environment and invalid envelopes checked | Pass | Retain · [Events](../rfc/RFC-002.md) |
| EVT-19 | Dedicated QStash delivery | Deferred | [Scope boundary](../ROADMAP.md#deferred-scope) |
| EVT-20 | Third-party outbound webhook service | N/A | [Scope boundary](../ROADMAP.md#deferred-scope) |

### Database and persistence

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| DB-01 | DDL bootstrap and schema override agree | Partial | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
| DB-02 | Composite foreign keys enforce complete scope | Fail | [F05](../rfc/RFC-001.md#f05) · T07, T14 |
| DB-03 | Economic uniqueness covers external resource identities | Partial | [F05](../rfc/RFC-001.md#f05) · T07, T14 |
| DB-04 | Indexes reflect hot reads, recovery and cleanup | Partial | [F33](../rfc/RFC-004.md#f33) · T25 |
| DB-05 | Isolation and aggregate snapshots are explicit | Partial | [F08](../rfc/RFC-001.md#f08) · T04, T05 |
| DB-06 | Lock order matches every write path | Partial | [F08](../rfc/RFC-001.md#f08) · T04, T05 |
| DB-07 | Concurrent mutation outcomes are deterministic | Partial | [F08](../rfc/RFC-001.md#f08) · T04, T05 |
| DB-08 | Deadlock and serialization retries are bounded | Partial | [F08](../rfc/RFC-001.md#f08) · T04, T05 |
| DB-09 | Alternative SQL engine consistency | Deferred | [Scope boundary](../ROADMAP.md#deferred-scope) |
| DB-10 | Fresh install and concurrent migration safety | Fail | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
| DB-11 | Forward and backward compatibility during rolling updates | Missing | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
| DB-12 | Record-specific retention and legal holds | Partial | [F24](../PRIVACY.md#f24) · T30 |
| DB-13 | Restore order and point-in-time recovery rehearsal | Missing | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| DB-14 | High-cardinality query performance | Unverifiable | [F33](../rfc/RFC-004.md#f33) · T25 |
| DB-15 | Database outage and point-in-time repair | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| DB-16 | Connection caps and pool ownership | Partial | [F31](../OPERATIONS.md#f31) · T09, T31 |
| DB-17 | Serverless pooler and transaction compatibility | Partial | [F31](../OPERATIONS.md#f31) · T09, T31 |
| DB-18 | Runtime, migration and reporting role separation | Partial | [F23](../rfc/RFC-001.md#f23) · T07, T32 |
| DB-19 | Trigger definitions attached to intended tables | Fail | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
| DB-20 | UTC cutoffs remain correct after lock waits | Partial | [F08](../rfc/RFC-001.md#f08) · T04, T05 |

### Scalability and performance

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| SCL-01 | Horizontal scale with bounded duplicate work | Partial | [F19](../rfc/RFC-004.md#f19) · T25, T26 |
| SCL-02 | Reconciliation lease uses durable database state | Pass | Retain · [F19](../rfc/RFC-004.md#f19) |
| SCL-03 | Measured sustained payment throughput | Unverifiable | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| SCL-04 | Measured webhook burst handling | Unverifiable | [F19](../rfc/RFC-004.md#f19) · T25, T26 |
| SCL-05 | Hot customer, backlog and database contention | Partial | [F33](../rfc/RFC-004.md#f33) · T25 |
| SCL-06 | Provider throttling and worker backpressure | Partial | [F19](../rfc/RFC-004.md#f19) · T25, T26 |
| SCL-07 | Caching preserves paid access boundaries | Partial | [F10](../rfc/RFC-001.md#f10) · T20, T21 |
| SCL-08 | Policy and cached price invalidation | Partial | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| SCL-09 | Distributed lease fencing and resumption | Partial | [F19](../rfc/RFC-004.md#f19) · T25, T26 |
| SCL-10 | Time, memory and network budgets | Partial | [F19](../rfc/RFC-004.md#f19) · T25, T26 |
| SCL-11 | Pool sizes across concurrent instances | Partial | [F31](../OPERATIONS.md#f31) · T09, T31 |
| SCL-12 | N+1 query behavior under real workloads | Unverifiable | [F33](../rfc/RFC-004.md#f33) · T25 |
| SCL-13 | Cursor pagination for customer and event histories | Partial | [F33](../rfc/RFC-004.md#f33) · T25 |
| SCL-14 | Background worker scale without mandatory Redis | Partial | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| SCL-15 | Serverless cold starts and runtime constraints | Partial | [F31](../OPERATIONS.md#f31) · T09, T31 |
| SCL-16 | Latency objectives tied to representative capacity tests | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |

### Reliability and disaster recovery

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| REL-01 | Provider downtime cannot exhaust financial truth | Partial | [F18](../rfc/RFC-004.md#f18) · T11, T18 |
| REL-02 | Timeouts preserve refund reservations | Partial | [F02](../rfc/RFC-003.md#f02) · T03, T12 |
| REL-03 | Partial failures between database and queue | Partial | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| REL-04 | Database unavailable during an incoming callback | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| REL-05 | Queue unavailable after durable processing | Partial | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| REL-06 | Process crashes and stale work recovery | Partial | [F03](../rfc/RFC-003.md#f03) · T02, T12 |
| REL-07 | Incomplete transactions become actionable exceptions | Partial | [F04](../rfc/RFC-003.md#f04) · T18 |
| REL-08 | Every outbound retry has proved semantics | Partial | [F02](../rfc/RFC-003.md#f02) · T03, T12 |
| REL-09 | Detect and repair provider versus local drift | Partial | [F12](../rfc/RFC-001.md#f12) · T24 |
| REL-10 | Scheduled recovery has working authentication | Partial | [F18](../rfc/RFC-004.md#f18) · T11, T18 |
| REL-11 | Graceful degradation and incident controls | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| REL-12 | Disaster recovery and reconciliation after restore | Missing | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| REL-13 | Recovery time and data loss objectives | Missing | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| REL-14 | Manual repair has evidence and authorization | Partial | [F04](../rfc/RFC-003.md#f04) · T18 |
| REL-15 | Rolling upgrades and safe rollback | Partial | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
| REL-16 | Long outages and backlog fairness | Partial | [F19](../rfc/RFC-004.md#f19) · T25, T26 |

### Observability and operations

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| OPS-01 | Structured transaction logs with bounded fields | Pass | Retain · [F30](../OPERATIONS.md#f30) |
| OPS-02 | Financial and privileged audit history | Partial | [F23](../rfc/RFC-001.md#f23) · T07, T32 |
| OPS-03 | Correlation and entity identifiers | Pass | Retain · [F30](../OPERATIONS.md#f30) |
| OPS-04 | Tracing across hosted checkout, provider and worker | Missing | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| OPS-05 | Payment success and failure counters by operation | Missing | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| OPS-06 | Webhook lag, errors and processing latency | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| OPS-07 | Queue depth, age, retries and dead letters | Partial | [F17](../rfc/RFC-002.md#f17) · T10, T17 |
| OPS-08 | Last successful sweep and stale-work alarm | Partial | [F18](../rfc/RFC-004.md#f18) · T11, T18 |
| OPS-09 | Discrepancy classification and resolution ownership | Partial | [F12](../rfc/RFC-001.md#f12) · T24 |
| OPS-10 | Both dashboards expose essential operational diagnostics | Pass | Retain · [F21](../rfc/RFC-006.md#f21) |
| OPS-11 | Incident, notification and escalation procedures | Missing | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| OPS-12 | Production diagnostics and redacted support packages | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| OPS-13 | Separate readiness from process liveness | Partial | [F31](../OPERATIONS.md#f31) · T09, T31 |
| OPS-14 | Service objectives and capacity-based alerts | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| OPS-15 | Advanced reporting | Deferred | [Scope boundary](../ROADMAP.md#deferred-scope) |

### Global compliance and privacy

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| PRV-01 | PCI scope and SAQ eligibility language | Fail | [F24](../PRIVACY.md#f24) · T30 |
| PRV-02 | Card capture delegated to hosted providers | Pass | Retain · [Hosted capture](../PRIVACY.md) |
| PRV-03 | PII inventory and masked diagnostic views | Partial | [F22](../rfc/RFC-006.md#f22) · T29 |
| PRV-04 | EEA and UK rights, lawful basis and transfers | Partial | [F24](../PRIVACY.md#f24) · T30 |
| PRV-05 | Nigerian NDPA and GAID applicability | Partial | [F24](../PRIVACY.md#f24) · T30 |
| PRV-06 | Data minimization across raw and normalized payloads | Partial | [F22](../rfc/RFC-006.md#f22) · T29 |
| PRV-07 | Retention, access, correction and erasure procedures | Partial | [F24](../PRIVACY.md#f24) · T30 |
| PRV-08 | Financial holds and retention periods by record class | Partial | [F24](../PRIVACY.md#f24) · T30 |
| PRV-09 | Recurring charge consent and cancellation evidence | Missing | [F24](../PRIVACY.md#f24) · T30 |
| PRV-10 | Processor, provider and merchant role allocation | Partial | [F24](../PRIVACY.md#f24) · T30 |
| PRV-11 | Merchant onboarding and regional availability checks | Partial | [F24](../PRIVACY.md#f24) · T30 |
| PRV-12 | Regulatory perimeter for credits and future money movement | Partial | [F24](../PRIVACY.md#f24) · T30 |
| PRV-13 | Shared responsibility and per-market launch record | Missing | [F24](../PRIVACY.md#f24) · T30 |
| PRV-14 | Cross-border transfer and localization inventory | Missing | [F24](../PRIVACY.md#f24) · T30 |
| PRV-15 | Privacy breach assessment and notification procedure | Missing | [F24](../PRIVACY.md#f24) · T30 |
| PRV-16 | Restored backups respect prior erasure | Missing | [F24](../PRIVACY.md#f24) · T30 |
| PRV-17 | Regional applicability outside Europe and Nigeria | Missing | [F24](../PRIVACY.md#f24) · T30 |
| PRV-18 | Built-in sales tax or VAT computation | Deferred | [Scope boundary](../ROADMAP.md#deferred-scope) |

### Developer experience and safe defaults

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| DX-01 | Five-minute installation with a fresh developer | Unverifiable | [F28](../rfc/RFC-006.md#f28) · T31 |
| DX-02 | Single declarative factory with environment credentials | Pass | Retain · [Public API](../PRD.md) |
| DX-03 | Defaults guide new developers toward safe usage | Partial | [F27](../rfc/RFC-006.md#f27) · T27, T29 |
| DX-04 | TypeScript modes reject invalid combinations | Partial | [F27](../rfc/RFC-006.md#f27) · T27, T29 |
| DX-05 | Consistent component and command names | Fail | [F28](../rfc/RFC-006.md#f28) · T31 |
| DX-06 | Configuration and capability validation | Partial | [F15](../rfc/RFC-005.md#f15) · T13, T14 |
| DX-07 | Typed and redacted provider errors | Pass | Retain · [F15](../rfc/RFC-005.md#f15) |
| DX-08 | Framework examples match tested runtimes | Partial | [F31](../OPERATIONS.md#f31) · T09, T31 |
| DX-09 | Database integration includes first deployment | Partial | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
| DX-10 | Scaffold quickstart explains intentionally unavailable commands | Pass | Retain · [Setup](../../README.md) |
| DX-11 | Repeatable provider sandbox setup | Partial | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| DX-12 | Public examples and API documentation agree | Partial | [F28](../rfc/RFC-006.md#f28) · T31 |
| DX-13 | One handler mount minimizes boilerplate | Pass | Retain · [Public API](../PRD.md) |
| DX-14 | Basic checkout hides advanced coordination details | Partial | [F27](../rfc/RFC-006.md#f27) · T27, T29 |
| DX-15 | Escape hatches preserve provider eligibility and price checks | Partial | [F15](../rfc/RFC-005.md#f15) · T13, T14 |
| DX-16 | Prevent accidental client-side fulfillment | Partial | [F27](../rfc/RFC-006.md#f27) · T27, T29 |
| DX-17 | Upgrade guides and compatibility policy | Partial | [F32](../OPERATIONS.md#f32) · T31 |
| DX-18 | Safe troubleshooting and error recovery | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| DX-19 | Code generated by agents follows the same server trust model | Partial | [F27](../rfc/RFC-006.md#f27) · T27, T29 |

### Open-source sustainability

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| OSS-01 | Package graph and workspace boundaries | Pass | Retain · [Packages](../adr/ADR-001.md) |
| OSS-02 | Explicit package subpath exports | Pass | Retain · [Packages](../adr/ADR-001.md) |
| OSS-03 | Versioning and release policy beyond the fixed group | Partial | [F32](../OPERATIONS.md#f32) · T31 |
| OSS-04 | Breaking changes and migration guidance | Missing | [F32](../OPERATIONS.md#f32) · T31 |
| OSS-05 | Pinning, lockfile review and exceptions | Partial | [F32](../OPERATIONS.md#f32) · T31 |
| OSS-06 | Release automation handles partial publication | Partial | [F32](../OPERATIONS.md#f32) · T31 |
| OSS-07 | Trusted publishing and package provenance | Partial | [F32](../OPERATIONS.md#f32) · T31 |
| OSS-08 | Contributor onboarding, review and ownership rules | Partial | [F32](../OPERATIONS.md#f32) · T31 |
| OSS-09 | MIT licensing of the repository | Pass | Retain · [Packages](../adr/ADR-001.md) |
| OSS-10 | Private vulnerability reporting and response policy | Missing | [F32](../OPERATIONS.md#f32) · T31 |
| OSS-11 | Provider adapter contract and contribution tests | Partial | [F15](../rfc/RFC-005.md#f15) · T13, T14 |
| OSS-12 | Backward compatibility during deployment | Partial | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
| OSS-13 | Deprecation and supported-version window | Missing | [F32](../OPERATIONS.md#f32) · T31 |
| OSS-14 | Operational ownership of updates and dependency drift | Partial | [F32](../OPERATIONS.md#f32) · T31 |
| OSS-15 | Bounded v1 package surface | Pass | Retain · [Packages](../adr/ADR-001.md) |
| OSS-16 | Existing QStash export remains an unavailable placeholder | Deferred | [Scope boundary](../ROADMAP.md#deferred-scope) |

### Verification and testing

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| TST-01 | Unit coverage of state machines and codecs | Partial | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| TST-02 | PostgreSQL 16 connectivity smoke test in CI | Pass | Retain · [F29](ACCEPTANCE.md#f29) |
| TST-03 | End-to-end browser and CLI flows | Partial | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| TST-04 | Provider contract fixtures and sandbox confirmation | Partial | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| TST-05 | Financial invariants and ledger reconstruction | Partial | [F06](../rfc/RFC-001.md#f06) · T04, T06 |
| TST-06 | Property-based model and randomized event ordering | Missing | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| TST-07 | Planned concurrency tests for deductions and refunds | Pass | Retain · [F29](ACCEPTANCE.md#f29) |
| TST-08 | Webhook replay and missing identifiers | Partial | [F16](../rfc/RFC-002.md#f16) · T10, T14, T16 |
| TST-09 | Failure injection at external commit boundaries | Partial | [F02](../rfc/RFC-003.md#f02) · T03, T12 |
| TST-10 | Load, endurance and backlog tests | Missing | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| TST-11 | Empty, interrupted and concurrent migrations | Partial | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
| TST-12 | Admin permissions, vault and privacy tests | Partial | [F21](../rfc/RFC-006.md#f21) · T28 |
| TST-13 | Regression tests for every confirmed finding | Partial | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| TST-14 | Three-provider sandbox evidence before support claims | Partial | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| TST-15 | Cross-provider outcome equivalence | Partial | [F15](../rfc/RFC-005.md#f15) · T13, T14 |
| TST-16 | Recovery drill and reconciliation verification | Partial | [F30](../OPERATIONS.md#f30) · T11, T24, T32 |
| TST-17 | Implementation preserves invariants under real concurrency | Unverifiable | [F29](ACCEPTANCE.md#f29) · T01–T32 |

### Specifications and implementation readiness

| ID | Criterion | Baseline | Contract and verification |
| --- | --- | --- | --- |
| DOC-01 | PRD marks the superseded delivery order and matches the index | Partial | [F28](../rfc/RFC-006.md#f28) · T31 |
| DOC-02 | RFC coverage for full billing lifecycle | Partial | [F09](../rfc/RFC-001.md#f09) · T19, T22, T23 |
| DOC-03 | Architecture decision and status recorded | Pass | Retain · [Index](../README.md) |
| DOC-04 | Architecture promises match enforced checks | Partial | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| DOC-05 | Conflicting accounting descriptions resolved | Fail | [F06](../rfc/RFC-001.md#f06) · T04, T06 |
| DOC-06 | Evolution of database and migration decisions | Partial | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
| DOC-07 | Business rules cover exceptions and partial refunds | Partial | [F07](../rfc/RFC-001.md#f07) · T06 |
| DOC-08 | Terminal outcomes have precise meaning | Partial | [F04](../rfc/RFC-003.md#f04) · T18 |
| DOC-09 | Recovery behavior specified after lost responses | Partial | [F02](../rfc/RFC-003.md#f02) · T03, T12 |
| DOC-10 | Vocabulary and identifiers agree across documents | Fail | [F28](../rfc/RFC-006.md#f28) · T31 |
| DOC-11 | All subscription transitions are defined | Partial | [F10](../rfc/RFC-001.md#f10) · T20, T21 |
| DOC-12 | Normalized provider inputs and outputs are versioned | Partial | [F14](../rfc/RFC-005.md#f14) · T19, T20 |
| DOC-13 | Performance and runtime promises have evidence | Partial | [F31](../OPERATIONS.md#f31) · T09, T31 |
| DOC-14 | Requirements trace to tests and release evidence | Partial | [F29](ACCEPTANCE.md#f29) · T01–T32 |
| DOC-15 | Scaffold commands align with future examples | Partial | [F28](../rfc/RFC-006.md#f28) · T31 |
| DOC-16 | Explicit v1 boundaries and later roadmap | Pass | Retain · [Index](../README.md) |
| DOC-17 | Implementation can start from an unambiguous first migration | Partial | [F26](../rfc/RFC-001.md#f26) · T09, T31 |
