# Verification and release evidence

**All T01–T32 and ECO-01–ECO-06 scenarios are pending.** Use the original [Slice 0 report](SLICE-0-VERIFICATION.md) only for scaffold evidence. The [control register](CONTROLS.md) and [provider matrix](PROVIDERS.md) define per-check requirements.

## F29

**Require evidence for the actual financial claims**

Keep the current smoke checks. Make the transaction interface incapable of receiving network transports. Align direct-call checks with the adapter method list and add negative tests for architecture boundaries. Test with independent PostgreSQL 16 connections, controlled interleavings, generated operation sequences and deliberate stops at each durable boundary. Include the refund reservation primitive in Slice 1, even though full refund handling lands later.

Add versioned provider fixtures, separately gated official sandbox tests, browser coverage of all presentation modes, package-install examples and recovery drills. Keep credentials out of untrusted PR jobs. Run offline fixtures on every PR and recorded sandbox verification before advertising each supported capability. A provider limitation becomes an explicit unsupported or unverified combination.

**Acceptance test**

Record evidence against all 32 audit scenarios and each applicable provider cell. An unexecuted test remains unverified. A failing financial invariant blocks release even when build and type checks pass.

## Execution protocol

1. Preserve the Slice 0 gate. On a clean checkout run `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm lint`, `pnpm architecture`, `pnpm publint`, `pnpm attw` and `pnpm test:integration` with Docker. Today the real PostgreSQL smoke test establishes connectivity only.
2. For Slice 1 instantiate a fresh PostgreSQL 16 container per isolated suite. Apply the actual installer concurrently, inspect catalog constraints, triggers, grants and indexes, test schema overrides, and connect as restricted runtime and reporting users. Use independent connections, explicit barriers, forced lock waits and recorded random seeds. Never infer a transaction outcome from an HTTP timeout.
3. Compare property-generated command sequences and reordered events with a serial reference model. Assert no negative lots, exact replayed balances, unique effects, correct reservation totals, bounded coverage, scope preservation and a disposition for every capture. Stop processes before and after claims, remote sends, local commits, acknowledgements, queue submission and host commits. Include database outage, lease loss and stale completions.
4. Test imports, forbidden framework dependencies, cycles, transaction capabilities and settlement access with intentionally invalid fixtures. Validate all public modes, CLI help, generated starter, config, dashboard props, typed results and redaction. Measure clean-install setup time and count decisions the merchant makes.
5. For each [provider cell](PROVIDERS.md), configure a separate official test account, environment and webhook endpoint. Pin versions, seed known prices and references, use provider test instruments and record a sanitized request, response, webhook and final lookup. Replay offline in untrusted CI. Run credentialed sandbox jobs only on trusted revisions. Unsupported cases must reject before mutation. An untestable capability stays disabled.
6. Test Chromium and WebKit checkout including CSP, back navigation, disabled JavaScript, invalid origin and return URLs. Exercise both dashboards, direct Admin API, CLI, serverless recovery and the [store scenarios](../ECOMMERCE.md#additional-acceptance-cases). Complete [restore, capacity and release rehearsals](../OPERATIONS.md). Keep protected evidence in a restricted store.

## Scenario catalog

The slice identifies the first planned exercise. Use controlled doubles for a dependency arriving in a later slice, then repeat the test against the complete integration. A simulation cannot close a provider or production gate.

| ID | Slice | Exercise | Required result | Primary rule |
| --- | --- | --- | --- | --- |
| T01 | 1 | Two browser tabs start before the first provider URL is saved | One attempt owns initialization. Later callers see pending or the same URL. | [F01](../rfc/RFC-003.md#f01) |
| T02 | 1 | A credit request is interrupted immediately after local commit | Same operation returns its prior outcome, even after reclaim and response-cache eviction. | [F03](../rfc/RFC-003.md#f03) |
| T03 | 1 | Two workers request 60 each against 100, then a prior refund changes state | At most 100 reserved or completed. Release only on verified rejection, exactly once. | [F02](../rfc/RFC-003.md#f02) |
| T04 | 1 | 100 parallel ten-unit spends compete for 250 credits in three lots | Exactly 25 succeed. No negatives. Group totals reconstruct all balances. | [F08](../rfc/RFC-001.md#f08) |
| T05 | 1 | A promotional lot expires during a row-lock wait | Use the documented eligibility instant. Compare concurrent debit and clawback to a serial result. | [F08](../rfc/RFC-001.md#f08) |
| T06 | 1 | Two partial refunds, an already spent lot and duplicate confirmation | Never claw back more than the opted-in target. Record a zero-effect assessment without a zero ledger entry. | [F07](../rfc/RFC-001.md#f07) |
| T07 | 1 | Test and live IDs, two customers and two provider accounts intersect | Every financial relationship preserves scope and ownership under the database constraints. | [F05](../rfc/RFC-001.md#f05) |
| T08 | 1 | Master rotation stops halfway and a prior encrypted backup is restored | All required versions decrypt only in their authorized context. Recovery does not reactivate compromised keys. | [F20](../rfc/RFC-001.md#f20) |
| T09 | 1 | Two installers launch on an empty pooled database | One complete schema version and default seed. Both end safely or one exits clearly. | [F26](../rfc/RFC-001.md#f26) |
| T10 | 2 | A successful payment arrives through webhook, return and cron together | One finalization, one grant, one event identity and one durable delivery per hook. | [F17](../rfc/RFC-002.md#f17) |
| T11 | 2 | A customer closes the tab and all provider notifications are missed | The scheduler alone discovers success by a supported reference or flags an unresolved exception. | [F18](../rfc/RFC-004.md#f18) |
| T12 | 2 | A provider accepts a refund, the process dies and another caller retries | No duplicate POST without proved replay semantics. Paystack 409 triggers lookup. Ambiguous v3 case stays reserved. | [F02](../rfc/RFC-003.md#f02) |
| T13 | 2 | A provider supplies a large numeric ID or nonrepresentable amount | Adjacent IDs remain distinct and unsupported values fail before side effects. | [F15](../rfc/RFC-005.md#f15) |
| T14 | 2 | An external response has a different amount, reference, account, environment or currency | No grant. Preserve minimal evidence, notify and route resolution through the same coordinator. | [F05](../rfc/RFC-001.md#f05) |
| T15 | 2 | An existing deployment switches to Paystack signing-secret delivery | Accept verified current and planned overlap signatures. Reject stale, invalid and disabled legacy forms. | [F13](../rfc/RFC-005.md#f13) |
| T16 | 2 | An event lands before the create response and shares a timestamp with another fact | Durable orphan resolution binds the correct entity without stale demotion. | [F16](../rfc/RFC-002.md#f16) |
| T17 | 2 | The process stops between financial commit and dispatch or Redis is down | PostgreSQL picks up pending work and a retried consumer commits one host-side effect. | [F17](../rfc/RFC-002.md#f17) |
| T18 | 3 | A provider is unreachable for six hours, then a valid payment arrives after local cancellation | Outage does not prove failure. A late capture gets a resolution and a visible audit trail. | [F04](../rfc/RFC-003.md#f04) |
| T19 | 3 | Webhook replay delivers a renewal failure after a later invoice success | One occurrence per distinct bill. Preserve each real charge. Access follows verified coverage and never regresses from stale evidence. | [F09](../rfc/RFC-001.md#f09) |
| T20 | 3 | A card-first trial receives a zero-dollar paid invoice then loses its first renewal notification | Recognize a confirmed trial without a fake purchase. Sweep the trial and transition on authoritative evidence. | [F14](../rfc/RFC-005.md#f14) |
| T21 | 3 | An active record lacks an end or a cancellation is scheduled at period end | Missing dates enter repair and bounded policy. No extra grace on intentional cancellation. | [F10](../rfc/RFC-001.md#f10) |
| T22 | 3 | An old subscriber renews after a price change or a month-end leap-year boundary | The recorded revision and provider billing interval determine the amount and feature entitlement. | [F09](../rfc/RFC-001.md#f09) |
| T23 | 3 | Two paid upgrades race against the same local trial | One active plan. A second capture gets an operator-visible resolution even if the unique insert fails. | [F09](../rfc/RFC-001.md#f09) |
| T24 | 3 | An operator issues an external refund during an open dispute | One case per provider ID. Prevent inconsistent double adjustments and display the response deadline. | [F12](../rfc/RFC-001.md#f12) |
| T25 | 3 | An invocation overruns the lease during 429s and a second worker starts | Stale owner cannot release the new lease or commit obsolete results. Each work class progresses. | [F19](../rfc/RFC-004.md#f19) |
| T26 | 3 | Four tabs poll while verification takes ten seconds | Three-second admission spacing is distinguished from in-flight exclusion. Apply a bounded single-flight lease where needed. | [F19](../rfc/RFC-004.md#f19) |
| T27 | 4 | A one-time product is purchased with public status polling and a repeated hook | One authenticated order receives one receipt. Browser polling grants no independent access. | [F11](../rfc/RFC-001.md#f11) |
| T28 | 4 | Unconfigured production, preview, local live credentials and both configured dashboards | No anonymous financial actions. Matching permissions, actor evidence, reason and CSRF checks. | [F21](../rfc/RFC-006.md#f21) |
| T29 | 4 | A synthetic secret is present during an exception and diagnostic export | No plaintext exposure in logs, traces, replay cache, queue, dashboard or database container. | [F22](../rfc/RFC-006.md#f22) |
| T30 | 4 | An erasure request is followed by legal hold, release and restore | Protected financial facts survive. Eligible identifiers remain scrubbed even after restoration. | [F24](../PRIVACY.md#f24) |
| T31 | 4 | A clean installation and a partial package upgrade are tested on supported hosts | Documented package commands work at pinned versions. Mixed versions are safe or rejected before writes. | [F32](../OPERATIONS.md#f32) |
| T32 | 4 | Restore from a prior backup while the provider has newer successful payments | Outbound actions remain paused through comparison. Replay only missing effects, then record measured recovery objectives. | [F30](../OPERATIONS.md#f30) |

## Evidence record

Create a dated report in this directory per slice. Include commit, package and database versions, runner, workload or seed, configuration without secrets, control and finding IDs, scenario, expected and actual outcome, run link, redacted evidence location, reviewer and follow-up owner. Record pass, fail, blocked, unsupported or not run per item. For a deferral, include its scope and reopening trigger. For a waiver outside financial invariants, assign owner, reason, expiry and compensating control. Keep the original baseline unchanged.

Only reviewed implementation evidence closes a finding. Reopen affected checks on an adapter version, migration, consent, topology, queue, secret or public API change. Require no unresolved critical money, authorization or isolation failures before release.
