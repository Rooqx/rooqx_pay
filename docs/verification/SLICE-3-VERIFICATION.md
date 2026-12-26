# Slice 3 engineering verification · Task 034 / RQXP-3J · Post-merge exit verification

**23 December 2026 — post-merge verification on PR #25; exit BLOCKED, not an approval. Earlier revision-specific history is preserved below.**

## Immutable inputs and plan

The supplied manifest, pack, tree, commit chain, strict fsck and clean starting index were checked. Slice 2 anchor is `539a0add9dd2501f575aea64dea7167e059daa96`. Frozen Task 034 input is `090196a71131c35f650532d2a4ca9383d3e8d61d`, tree `244339a0f81ae68b028ab70fc558d1ade6da4e86`. The seven main commits are:

- `ebbe69295b6fac22e5d4310c5ed495ca2b39900a` — RQXP-025 · Version subscription plans and record verified billing occurrences (#18)
- `50a3f1ca2688765d1135bf599508931fbd8e9640` — RQXP-026 · Add subscription trials, extensions and verified paid conversion (#19)
- `8e09c2fbc4fa69b1bd4f97404af4fd174de897d6` — feat(core): handle subscription renewals, cancellations and recovery (RQXP-027) (#20)
- `255bbdddd310fd65ee867a682485636fa01649d9` — feat(core): enforce entitlements and reconcile scoped refunds (RQXP-028, RQXP-029) (#21)
- `3abb98440de3c51bbd8b2e901350c887d0e09cb9` — feat(core): reconcile disputes, outside refunds and purchase holds (RQXP-030) (#22)
- `6cfe3723b28616538900649c3dd0116ff162784b` — feat(core): add scoped status and authenticated scheduled recovery (RQXP-031) (#23)
- `090196a71131c35f650532d2a4ca9383d3e8d61d` — feat(core): integrate fair recovery and scoped privacy operations (Group 23) (#24)

The supplied PR #24 main record states all nine gates passed on the frozen input (648 unit, 16 contracts, 573 integration, three optional Redis skips). That is historical main CI, not this candidate. The earlier direct git remote query failed certificate verification; no TLS bypass. Correction 02 read-only linked GitHub fetch of main returned the exact frozen SHA; branch search for rqxp-3j and open PR search returned no matches. Searches do not prove all refs. Coordinator must recheck main and competing work before any integration.

Plan: (1) trace existing payment, refund, cases, subscription, hooks, privacy and health paths; (2) reproduce absent default subscription worker; (3) wire domain recovery under existing job and resource authority, verify scope and retry state; (4) exercise receipt/occurrence/coverage and replay through runtime, then run workspace and real DB suites; (5) assess gaps and package exact delta, stop for review.

## Integration delta and known limits

- Existing payment checkout/session coordinator handles webhook/return/scheduled payment, refund coordinator handles scoped refund observation if supplied, and qualified case history handles account listings and case-specific rereads. Existing durable hook poller and optional accelerator, recovery authentication, privacy restore/cleanup and shared job lease remain. No independent scheduler or settlement writes. Existing legacy processor/reader fixtures remain accepted.
- Default subscription work calls the actual domain recovery, including local cancellation boundaries and pending cancellation verification. Host supplies a read-only qualified subscription reader (including optional cancellation verifier), not a repair processor. Canonical account/remote subscription, current credential metadata and domain ownership are checked; shared account and resource admissions are held across transport and domain commit, job fenced at every commit. A stale job or credential cannot commit the returned observation. Account 429 cooldown is saved before release; late noncooperative transport leases are left to expire. Local boundary maintenance does not require a transport.
- Signed subscription/invoice hints use stored local account/customer/subscription mapping, preserve unknown-outcome cooldown, carry an exact invoice identity to the qualified reader, and do not create money from a notification. Orphans retry. The trusted internal coordinator now applies the authoritative read inside completeInboxTx under the same inbox, job, account and resource fences. An expired claim, failed acknowledgement update or lost generation rolls back the entire financial transaction. Hints never force a scheduled due-now checkpoint; an exact terminal invoice remains eligible for its own qualified read. Genuine terminal captures flow through existing surplus/quarantine and audited case settlement without resurrecting coverage. Only consistent lookup-source evidence is accepted automatically; contradictory or unsupported terminal evidence remains durable verification review. Host still owns authentic API-specific reads (including endpoint, version, exact provider IDs, customer and immutable bill intent); no new provider capability is enabled.
- Subscription access is derived from verified paid coverage and immutable plan revision, not a fabricated one-time grant. One receipt and exact principal per charge; the domain remains authoritative. Backlog uses the subscription domain due predicates, independent of the discovery lane and resource eligibility. No schema, public SDK exports, CI, lockfile, historical controls or tracker changes.
- Remaining gaps: the signed Stripe invoice ingress is now exercised through the runtime and restricted installed cleanup worker. Paystack/Flutterwave subscription-specific host readers remain unqualified; native trial first collection, competing prebound upgrades and refund/dispute overlap now have synthetic installed composition evidence in Correction 02. Cardless cross-account conversion remains direct-domain only. No new real provider-specific host reader/credential provisioning, or qualification for automatic external adjustment notification import (qualified history handles account scans and per-case lookup; unsupported or unqualified intake is rejected or held for review). No proof of complete cross-rail webhook histories or exhausted invoice replay under prolonged pressure. Pending cancellation verification has a composed lost-reply and leased-backlog regression. Visibility and readiness are separate: due pending commands remain counted once per subscription with preserved oldest age during active peer ownership. Account contention can cause deferred/unavailable subscription work. Contended inbox rows now durably rotate behind other eligible work without moving due age or spending attempts. A bounded continuing-arrival sample is included; sustained fairness at representative scale requires measurement. Legacy direct domain callers are not automatically upgraded to shared runtime admission. These are not waivers.
- Existing cleanup worker requires trusted installed privacy authority (legacy cleanup seam is retained for tests). Host must fence writers/exports during restore as in Group 23; physical recovery rehearsal is Task 044. No new public endpoints. No remote mutation, credential request, live provider, deployment or Group 25.

## Verification environment and red/green

Node 24.24.0, pnpm 11.25.0, telemetry disabled, PostgreSQL 16.16 supplemental native loopback/trust with dynamic ports, private clusters and fsync disabled (test only; not proof of physical durability). No Docker executable; standard Testcontainers reports “Could not find a working container runtime strategy”. Official integration is blocked, never substituted by native. Redis executable unavailable; three opt-in BullMQ cases not qualified. Seeds use synthetic generated UUIDv7 and test-only provider identifiers; deterministic persisted timestamps in previous cases and local DB clock for boundary tests. Runtime role is restricted; schema owner installs migration 004 and independent journal fixture. No real identities or credentials.

Red: original tree with new cancellation test, disposable native checkout, one failure (expected healed 1, got 0). Green: focused candidate tests in `packages/core/test/integration/slice3-runtime.test.ts`:
1. “normal host sweep runs local subscription cancellation without a supplied processor” — local state canceled, healed=1 without a supplied subscription processor.
2. “qualified subscription read pins original account and persists retry pressure without financial effects” — one qualified call with original subscription ID, API credential version 1; 60s retry, second sweep zero additional reads, unchanged receipt count.
3. “scheduled authoritative renewal commits exactly one receipt, occurrence and delivery” — successful scheduled normalized domain evidence, exact 1000 USD minor units and capture ID, one receipt/paid occurrence, paid interval persisted, entitlement read has feature, no one-time grant manufactured; postcommit invoice notification replay calls reader with same invoice and leaves stable monetary and delivery rows, inbox processed. Hook dispatch keys unique.
Intermediate runs are preserved: 429 fixture initially competed with intentionally seeded due payment on same account; isolated that admission with future payment/refund/case deadlines. The first paid renewal run incorrectly expected a one-time entitlement grant row; corrected assertion to actual subscription coverage and feature read (no domain bypass). Focused final source three tests passed. Native full-suite and final official gate logs, exact candidate commit/tree, cleanup confirmation and exit codes are in the accompanying HANDOFF.md and evidence directory; report does not self-certify.


## Correction 01 · independent findings and regression evidence

Restored the exact previous candidate `437ee271f44ebe9eff998d90f44d0ccaa0765992`, tree `ef59b57d585f1971280f99c4cb9de90e6645a3cd`, against the frozen main; manifest, bundle, patch bytes, index tree, report bytes and strict fsck verified. No changes to historical controls or public surface. Red command, in independent native scratch: `node_modules/.bin/vitest run --project integration reviewer34 reviewer-atomic reviewer-health reviewer-source` — 5 failed, 2 passed (4 files). Identical probes after correction together with four Group 23 reviewer files: `node_modules/.bin/vitest run --project integration reviewer34 reviewer-atomic reviewer-health reviewer-source independent- reviewer-pending` — 15/15 passed, 8 files. Probe copies remain outside Git.

| Finding | Reproduced | Correction and observed invariant |
|---|---|---|
| C1/F16 | Old inbox generation committed payment, receipt and delivery after takeover | Financial application and guarded inbox completion in one transaction. Stale generation produced zero payments, receipts and deliveries; successor remains claimed. Permanent fault tests cover takeover, expiry during customer row lock wait, trigger-suppressed update and expiry during completion. They assert no paid-window movement or monetary/delivery/case changes; successor retry settles once; signed re-delivery leaves snapshot invariant. An additional real PostgreSQL fault wrapper forwards COMMIT then drops its reply only for the transaction updating the inbox to processed: the sweep reports partial failure, the committed inbox and one receipt/capture remain durable, exact sender re-delivery and a distinct replay event create no further effect. |
| C2/T18 | Canceled invoice received zero reads and zero payments | Exact invoice read admitted despite terminal sub state; prior cancellation retained, one genuine capture and assigned case, no coverage/receipt. Permanent tests cover canceled and expired, duplicate, second distinct capture, wrong invoice, missing evidence and no feature. No general scheduler terminal eligibility change. |
| C3/T19 | Replay created third scheduled read and unresolved state | Remove due-now wakeup; inbox has own checkpoint and actual future/unknown-outcome subscription checkpoint preserved. Probe saw two reads (scheduled and hinted), no third, no error and stable checkpoint. Permanent signed replay preserves money, coverage and deliveries. A second signed test repeats the exact event after a lost sender acknowledgement, preserves the paid snapshot after a stale failure, then books a distinct adjacent future invoice without prematurely extending current paid coverage. Cross-process concurrent races remain partial; actual post-COMMIT acknowledgement loss is tested separately. |
| C4/F30 | Count/oldest fell to zero while command leased | Due and ready cancellation timestamps separated using same scoped aggregate. Independent count/oldest unchanged. Live peer command not re-claimed; after expiry real original-account read-only verification completes cancellation, backlog drops only upon resolution, wrong scope remains zero. |
| C5/F16 | Lookup-bill + review-capture settled; webhook source did not | Automatic reader demands both billing and capture/failure source lookup, scoped identity and credentials. All three independent source cases passed, review and webhook zero receipts/captures, valid lookup one. Manual authorized domain path unchanged. Permanent signed Stripe invoice test checks invalid capture and failure provenance, valid capture/replay, contradictory immutable plan and unsupported signed event review. |

Permanent regression command: `node_modules/.bin/vitest run --project integration slice3-corrections` (disposable native PostgreSQL 16). Original three `slice3-runtime` tests retained. Named C1–C5 cases use actual signed Stripe notification adapter and runtime; provider lookup responses remain synthetic trusted host facts. Installed cleanup uses restricted worker, an explicit ready test epoch and real migration procedures; this is not a physical restore test. Existing full installed privacy/journal/restore regression remains separate. Official gate results, native exact-source sharding, skips and intermediate failures are in HANDOFF.md/logs. No change in authorized provider capabilities.

## Correction 02 · independent findings, added composition evidence and review

Exact Correction 01 candidate `04b16a123aaa2b5a4e7b119871e5622f4a73ddb3`, tree `d255880f2fd40793b25d97fafbde79d1fd36bb13`, one parent frozen main. The kit SHA-256 manifest, prior bundle, full and incremental patch equality, index tree, staged diff, report bytes and strict Git integrity all passed before editing. Plan: reproduce both independent failures; fix command discovery and unsent inbox rotation; retain C1–C5; run remaining feasible composed trials/upgrades/cases and mixed capacity; review scope and all gates; return one consolidated local commit.

| Finding / mapping | Red on restored candidate | Correction and observed invariant |
|---|---|---|
| C6 / F10 F19 F30, T21 T25 | `independent341`: local canceled, due health remaining 0 / oldest null, sends 1, verification reads 0, pending command never completed. | Scoped aggregate of due commands grouped once per owner/subscription; active samples retain ordinary eligibility and a command-driven terminal-only branch discovers cancellation work with ordinary provider/local due fields null. Health counts even a live command lease, selection only after expiry. One read-only verified revocation, no resend, completed; terminal access remains absent. Permanent cases cover canceled/expired, future checkpoint, wrong environment, restart, completed/review, scope mismatch, generation takeover and a real customer-lock wait crossing command-lease expiry (rollback, then successor completes). Original account and currently qualified API credential are pinned for read and fenced at completion; stored cancel target has no original dispatch credential version, so no assertion of historical credential persistence is made. |
| C7 / F16 F19 F30, T17 T25 T26 | `independent341`: five sweeps deferred once; old generation 5; younger generation 0 and no read until peer expiry. | On unsent contention preserve attempts, created/due timestamps, last error and original expired-claim deadline; update only fair ordering metadata with DB time, retain incremented generation; release only a live owner. Existing alternating missing/dated lanes stay intact, sort each by max(due, last admission), one bounded admission deferral per class per sweep. The independent ready invoice processed during live peer lease (one payment, receipt); later blocked row remained recoverable. Active/terminal contention, competing jobs, restart, stale release, peer takeover during account admission, shared 429 cooldown and genuine provider failures tested. Deadline deferrals are still deadline; refusal before read is unavailable without spending retry; actual provider error follows existing retry/review rules. |
| C5 / F09 F14, T20 T23 | New composed native trial red: first collection succeeded, but distinct signed replay changed the durable paid occurrence to review (no new receipt); direct tests had not exposed installed routing. | Both scheduled and hint composition route captures anchored to the immutable first-conversion period through existing trial settlement, not the later renewal path; subsequent periods retain renewal authority. Scoped customer lock and canonical immutable conversion event, original order/plan/item validation remain. T20 real native trial confirmation, missed first collection, paid replay and stale failure; one receipt, payment, paid occurrence, exact coverage. T23 two independently approved prebound native upgrades, concurrent signed ingress and competing sweeps, original grant authority: both captures 2000/3000 USD minor units, one paid and one review occurrence, one receipt, one assigned surplus case, exactly one conversion event, feature from selected revision. |
| C5 / F12, T24 | Prior report lacked actual installed external refund/dispute overlap. | Actual installed credit purchase via qualified return observer, qualified history page imports open dispute and confirmed outside refund, 100 available → 75 held / 0 available, one 25-minor refund and one assessment, exact page replay after restart, independently claimed case read confirms win → 75 available / 0 held. Original receipt unchanged; 76-minor reservation rejected, 75 accepted. Signed unqualified dispute denied, refund hint without configured refund reader retained for review, neither is money authority. A page alone cannot advance an existing disputed revision; the fixture uses the documented case-specific lookup. |
| C5 / F30, T25 T26 | Prior sparse samples and single five-class sweep did not prove ongoing arrivals. | Five rounds of installed mixed work, concurrent signed arrivals and independent DB transactions, live peer workload, healthy independent purchases, expired local trials, hooks and restricted cleanup, explicit coverage review and bounded shared budget. See measured sample below. |

Test commands in native scratch (only launcher differs): `node_modules/.bin/vitest run --project integration independent341` red 2/2 failed then green 2/2 passed; independent control command adds `reviewer34 reviewer-atomic reviewer-health reviewer-source independent- reviewer-pending`. Permanent tests are in `slice3-corrections.test.ts`, named C6, C7, T20, T23, T24, F30 (plus original C1–C5). The native trial replay red log and all fixture-setup failures retained separately. Exact gate outputs and suite counts in HANDOFF.md. No independent probes, native launcher, capacity diagnostic, migrations, manifests, CI, tracker or public exports committed. See `evidence/logs/` and `evidence/probes/`. No real provider or production credentials used.

## F01–F33 controls

Evidence below refers to permanent repository suites (paths relative to packages/core/test), inherited historical reports and the new focused suite. “Evidence” means local synthetic coverage, not release approval. The original control ratings remain unchanged. T01–T26 details below; official container gate and independent review remain open.

| Control | Evidence / applicability | Remaining owner |
|---|---|---|
| F01 | T01 settlement/idempotency; earlier Slice 1; no browser E2E | checkout owner, Slice 4 |
| F02 | T03/T12 refund-reservations, provider adapters; unknown capacity held | refund/provider owner |
| F03 | T02/T12 idempotency and refund-reservations; durable identity vs cache; joint credit crash partial | credit owner |
| F04 | T18 payment-cases/settlement; late capture after cancellation retained | payments owner |
| F05 | T07/T14 initial-schema-roles, settlement and webhook rail runtime; scope FKs | security/DB owner |
| F06 | T04 credit-lots and credit-exit; reconstruct exact ledger | credit owner |
| F07 | T06 credit-lots/refund-reservations and payment-cases; bounded compensations | refund owner |
| F08 | T04/T05 independent transactions and lock barriers; no network under locks | DB reviewer |
| F09 | T19/T22/T23 subscription-billing/lifecycle, slice3-runtime; direct domain + synthetic prebound upgrade race; cross-account/cardless host path partial | billing owner |
| F10 | T20/T21 entitlements/lifecycle and new runtime; explicit boundaries | billing owner |
| F11 | T10/17 settlement/hooks; ECO later integration | checkout owner |
| F12 | T24 payment-cases, case-history lead31, composed qualified overlap, case-specific win and credit hold | case/provider owner |
| F13 | T15 Paystack signature unit fixtures and renewal evidence; merchant keys unqualified | provider owner |
| F14 | T20 confirmed native trial, scheduled first collection, signed replay/stale failure; offline Stripe evidence only | provider/billing owner |
| F15 | T13/T14 lossless, endpoint fixtures, exact correlation; unsupported values blocked | provider owner |
| F16 | T10/T16 inbox/rail-runtime; signed Stripe invoice replay and inbox/domain atomicity; other rails partial | webhook owner |
| F17 | T10/T17 delivery and runtime; optional Redis skip | hook/host owner |
| F18 | T11 lead31 and authenticated recovery routes; staging scheduler not run | host owner |
| F19 | T25/T26 capacity-sweep/repair-contention, new qualified subscription admissions; composed all-five-class sweeps and bounded continuing arrivals; representative sustained workload pending | recovery owner |
| F20 | T08 customers-vault/vault-exit, current credential version; actual key permissions unqualified | vault/provider owner |
| F21 | T28 deferred admin authorization; cron auth already retained | Task 035+ admin owner |
| F22 | T29 minimal normalized envelope and prior privacy tests; diagnostic UI/release deferred | privacy/UI owner |
| F23 | T07 initial-schema roles and immutable records; migration 004 retained | DB/security owner |
| F24 | Group 23 installed roles/privacy/journal controls; T30 physical external-copy recovery later | privacy/operator/legal owner |
| F25 | DB scoped roles and synthetic native network; production container hardening deferred | operations owner |
| F26 | T09 migrations, owner-integration-migration and initial-schema; concurrent install | DB owner |
| F27 | T27/ECO host integration later; receipt/hook primitives retained | Slice 4 host owner |
| F28 | public vocabulary/SDK and CLI later; no new public exports | Slice 4 owner |
| F29 | all mandatory gates attempted; official PG16 Docker blocked, native supplement and partial composed scenarios | coordinator/independent reviewer |
| F30 | recovery health/capacity, C02 1k/1m recheck and bounded mixed arrivals; sustained drain, staging and physical recovery blocked/unverified | operations/Task 044 |
| F31 | Node24 + PG16.16 local only, complete runtime matrix deferred | release owner |
| F32 | package build/publint/ATTW local; installation/upgrade/release rehearsal later | release owner |
| F33 | 1000-row capacity tests and million-row sample; exact new subscription backlog predicate needs production-scale validation | DB/capacity owner |

## Acceptance trace T01–T32

Commands: `pnpm test:unit`, `pnpm test:contracts`, `pnpm test:integration` (official Docker blocked); supplemental `pnpm exec vitest run --project integration --shard i/6` in isolated launcher-only fallback. File/test names below are runnable filters; final per-shard file names/counts and observations in evidence. Direct means an existing domain or runtime test; partial means not all requested interleavings or integration paths demonstrated. No claim of live qualification.

| Scenario | Direct evidence and invariant | Disposition / follow-up |
|---|---|---|
| T01 | settlement.test.ts and idempotency.test.ts: concurrent start, one initialization owner, replay | Direct PG regression; browser tabs later. |
| T02 | idempotency.test.ts lost COMMIT reply, credit-lots.test.ts lots | Partial combined credit interruption; credit owner. |
| T03 | refund-reservations.test.ts “earlier reservation confirms while a new writer waits”; 60 confirmed + 40 pending = 100 | Direct PG cap, no blind release. |
| T04 | credit-exit.test.ts / credit-lots.test.ts: 100 parallel spends, at most 25, totals reconstruct | Direct PG. |
| T05 | credit-lots.test.ts: expiry while lock waits, serial result | Direct PG. |
| T06 | credit-lots.test.ts / credit-exit.test.ts: repeated partial clawbacks, no extra postings | Direct PG. |
| T07 | initial-schema-roles.test.ts, initial-schema.test.ts, customers-vault.test.ts: composite scopes, denied roles | Direct PG. |
| T08 | vault-exit.test.ts: rotation interruption, previous backup/authorized decryption | Direct native fixture; full physical restore later. |
| T09 | migrations.test.ts, initial-schema.test.ts, owner-integration-migration.test.ts: concurrent install and interrupted real DDL | Direct PG. |
| T10 | hooks/delivery.test.ts “webhook, return and cron race”; webhooks/rail-runtime.test.ts and inbox.test.ts: one receipt, event and outbox | Direct previous runtime paths rerun; new billing route has separate replay test. |
| T11 | webhooks/inbox.test.ts missed Paystack notification; repair-contention.test.ts busy rows; reconciliation/leases.test.ts closed browser | Direct PG, unknown unsupported remains visible. |
| T12 | refund-reservations.test.ts lost reply/recovery and provider adapter unit 409/v3 checks | Direct PG + offline; no duplicate POST, reservation stays held. |
| T13 | unit/infra/providers/lossless.test.ts, endpoint-fixtures.test.ts, all rail adapters | Direct offline: adjacent IDs, exact gross/unsupported amount. |
| T14 | webhooks/rail-runtime.test.ts, settlement.test.ts, inbox.test.ts and provider unit fixtures | Direct PG/offline: wrong account/customer/currency no grant; billing host mismatch needs further composition probe. |
| T15 | unit/infra/providers/paystack/signature.test.ts and unit/webhooks/rails.test.ts | Direct offline overlap, expiry, invalid/disabled legacy. |
| T16 | webhooks/inbox.test.ts orphan replay and lost ACK, reconciliation/leases.test.ts exact same-ms cursor | Direct PG for payment; new billing orphan replay partial. |
| T17 | hooks/delivery.test.ts commit without signal, host commit/lost ACK, expiry, retry | Direct PG; optional real Redis cases skipped. |
| T18 | payment-cases.test.ts “six-hour outage after local cancellation records every distinct capture as assigned surplus, never fulfillment”; audited resolution, late expiry capture | Direct domain plus signed runtime cancellation/expiry invoice at a six-hour persisted boundary, duplicate and additional distinct capture, no receipt or access, retained case and named review. |
| T19 | subscription-lifecycle.test.ts “reverse delivery across distinct invoices keeps latest paid coverage and ignores earlier failure”; distinct charges, receipts, stale failure | Direct domain + scheduled and signed invoice replay PG; exact future checkpoint and no extra read; signed stale failure and distinct adjacent invoice included; exhaustive concurrent races partial. |
| T20 | subscription-billing.test.ts “missed first collection activates exact paid coverage once and ignores older failure”; entitlements.test.ts zero-money trial | Direct domain PG plus actual installed native trial and signed zero-value notification with no capture, missed first collection through scheduled qualified lookup, paid replay and stale failure. Exact receipt, paid coverage and collection retained. |
| T21 | subscription-lifecycle.test.ts missing dates, period-end cancel, immediate revoke, lost response; entitlements.test.ts inclusive/exclusive bounds; new cancellation regression | Direct domain, composed local boundary and read-only lost-reply cancellation on original account after peer lease expiry; complete host contention matrix partial. |
| T22 | subscription-lifecycle.test.ts “renews grandfathered converted upgrade revision after later price and feature change and preserves month-end/leap-day/gap intervals”; entitlements.test.ts | Direct domain PG; old revision/period and features, new composed reader partial. |
| T23 | subscription-billing.test.ts “prebound/cardless trial serializes competing paid upgrades and preserves the losing capture” | Direct separate connections PG plus concurrent signed arrivals and competing installed sweeps for prebound native trial; losing capture retained with case, one receipt. Cardless/cross-account host qualification remains pending. |
| T24 | payment-cases.test.ts open dispute fences reserved dispatcher; outside refunds, overlap, deadline, hold, rollback, audit | Direct PG cases and installed credit purchase, qualified history overlap, exact restart replay and claimed case-specific win; held and remaining principal verified; unqualified dispute rejected, refund hint retained in review. Automatic adjustment import from notification is not qualified. |
| T25 | capacity-sweep.test.ts account 429 and stale takeover; due traversal, owner-integration-privacy cleanup fairness; new 429 regression | Direct PG old runner + new qualified subscription path, actual five-class limit-one composed sweeps, live resource contention with continuing arrivals, measured health; sustained representative capacity pending. |
| T26 | webhooks/repair-contention.test.ts “four capability aliases and cron share a ten-second read, then terminal status never verifies” | Direct PG existing payment path; new billing uses shared account/resource lease, bounded mixed five-class sweeps; C7 competing workers and shared cooldown; no full new alias stress measured. |
| T27 | settlement and existing payment status/hook primitives | Partial, full host checkout Slice 4. |
| T28 | recovery auth/lead31; full dashboards/admin not in scope | Deferred Task 035+. |
| T29 | minimal envelope and diagnostic/suppression primitives | Partial; public diagnostics later. |
| T30 | owner-integration-privacy and privacy-journal-identity; restore readiness, holds and suppression | Direct installed DB controls; external copies/physical restore Task 044. |
| T31 | package build/lint/publint/ATTW | Partial; deployment/upgrade runtime matrix later. |
| T32 | vault-exit and Group 23 journal/restore controls | Partial; actual physical recovery and comparison Task 044. |

## Provider cells

The following retains every baseline ID/topic. Evidence is offline or synthetic PG only. Source references and earlier dated official document checks are in PROVIDERS.md and SLICE-2-VERIFICATION.md (20 Dec 2026); no provider semantics changed or newly assumed here. Current credentials, endpoint/API versions, region and method must be qualified by the provider/host owner before activation. No live or authorized sandbox call was made. Each cell's applicability is the corresponding rail capability; partial/inherited means not a current live claim.

| Cell | Topic | Evidence / remaining work |
|---|---|---|
| PRV-01S | Authentication | Credential and routing fixtures, current version metadata; actual permissions unqualified. |
| PRV-02S | Checkout | Rail runtime and adapter checkout fixtures; real merchant checkout unqualified. |
| PRV-03S | Verification | Rail runtime/observation correlation, exact reference and scope; new billing reader host qualified only by contract. |
| PRV-04S | Webhook authenticity | Raw webhook and rail fixtures; actual signing key operation unqualified. |
| PRV-05S | Event meaning | Inbox and payment fact identity; signed synthetic Stripe invoice replay; other notification families partial. |
| PRV-06S | Delivery retries | Durable inbox/hook retry and orphan PG; actual provider retry schedule unmeasured. |
| PRV-07S | Mutation idempotency | Refund reservation and durable approval fixtures; no new mutation authorized. |
| PRV-08S | Subscription lifecycle | Subscription lifecycle and entitlement domain tests; original account binding; actual rail-specific API source unqualified. |
| PRV-09S | Recurring collection | Subscription-billing/lifecycle and new composed renewal fixture; missed individual remote bill history not fully established. |
| PRV-10S | Trial and cancellation | Trial/cancellation domain tests and composed local boundary; Stripe synthetic native trial replay, real rail capability requires separate qualification. |
| PRV-11S | Refunds | Refund-reservations and actual adapter fixtures; ambiguous statuses remain reserved; live refund unqualified. |
| PRV-12S | Disputes | Payment-cases, qualified history and lead31; unsupported listing/revisit explicit review; no provider dispute workflow qualified. |
| PRV-13S | Supported currencies | Routing and endpoint fixtures; per-account market/method/currency eligibility unknown. |
| PRV-14S | Amount representation | Lossless and scaling fixtures; unsupported amounts fail closed (v3 fractions disabled until exact sandbox roundtrip). |
| PRV-15S | API versioning | Pinned historical adapter/API fixtures; no new version assertion, actual account configuration unknown. |
| PRV-16S | Rate limiting | Shared leases, capacity-sweep, lead31 and new retry pressure fixture; no staging load/rate-header evidence. |
| PRV-17S | Errors | Lost-reply, unknown-outcome and adapter tests; actual provider behavior unqualified. |
| PRV-18S | Regional restrictions | Region/method fixtures only; no actual activation. |
| PRV-19S | Test and live | PG scope and credential tests plus offline mode checks; merchant separation unqualified. |
| PRV-01P | Authentication | Credential and routing fixtures, current version metadata; actual permissions unqualified. |
| PRV-02P | Checkout | Rail runtime and adapter checkout fixtures; real merchant checkout unqualified. |
| PRV-03P | Verification | Rail runtime/observation correlation, exact reference and scope; new billing reader host qualified only by contract. |
| PRV-04P | Webhook authenticity | Raw webhook and rail fixtures; actual signing key operation unqualified. |
| PRV-05P | Event meaning | Inbox and payment fact identity; normalized billing invoice replay; other notification families partial. |
| PRV-06P | Delivery retries | Durable inbox/hook retry and orphan PG; actual provider retry schedule unmeasured. |
| PRV-07P | Mutation idempotency | Refund reservation and durable approval fixtures; no new mutation authorized. |
| PRV-08P | Subscription lifecycle | Subscription lifecycle and entitlement domain tests; original account binding; actual rail-specific API source unqualified. |
| PRV-09P | Recurring collection | Subscription-billing/lifecycle and new composed renewal fixture; missed individual remote bill history not fully established. |
| PRV-10P | Trial and cancellation | Trial/cancellation domain tests and composed local boundary; Stripe synthetic native trial replay, real rail capability requires separate qualification. |
| PRV-11P | Refunds | Refund-reservations and actual adapter fixtures; ambiguous statuses remain reserved; live refund unqualified. |
| PRV-12P | Disputes | Payment-cases, qualified history and lead31; unsupported listing/revisit explicit review; no provider dispute workflow qualified. |
| PRV-13P | Supported currencies | Routing and endpoint fixtures; per-account market/method/currency eligibility unknown. |
| PRV-14P | Amount representation | Lossless and scaling fixtures; unsupported amounts fail closed (v3 fractions disabled until exact sandbox roundtrip). |
| PRV-15P | API versioning | Pinned historical adapter/API fixtures; no new version assertion, actual account configuration unknown. |
| PRV-16P | Rate limiting | Shared leases, capacity-sweep, lead31 and new retry pressure fixture; no staging load/rate-header evidence. |
| PRV-17P | Errors | Lost-reply, unknown-outcome and adapter tests; actual provider behavior unqualified. |
| PRV-18P | Regional restrictions | Region/method fixtures only; no actual activation. |
| PRV-19P | Test and live | PG scope and credential tests plus offline mode checks; merchant separation unqualified. |
| PRV-01F | Authentication | Credential and routing fixtures, current version metadata; actual permissions unqualified. |
| PRV-02F | Checkout | Rail runtime and adapter checkout fixtures; real merchant checkout unqualified. |
| PRV-03F | Verification | Rail runtime/observation correlation, exact reference and scope; new billing reader host qualified only by contract. |
| PRV-04F | Webhook authenticity | Raw webhook and rail fixtures; actual signing key operation unqualified. |
| PRV-05F | Event meaning | Inbox and payment fact identity; normalized billing invoice replay; other notification families partial. |
| PRV-06F | Delivery retries | Durable inbox/hook retry and orphan PG; actual provider retry schedule unmeasured. |
| PRV-07F | Mutation idempotency | Refund reservation and durable approval fixtures; no new mutation authorized. |
| PRV-08F | Subscription lifecycle | Subscription lifecycle and entitlement domain tests; original account binding; actual rail-specific API source unqualified. |
| PRV-09F | Recurring collection | Subscription-billing/lifecycle and new composed renewal fixture; missed individual remote bill history not fully established. |
| PRV-10F | Trial and cancellation | Trial/cancellation domain tests and composed local boundary; Stripe synthetic native trial replay, real rail capability requires separate qualification. |
| PRV-11F | Refunds | Refund-reservations and actual adapter fixtures; ambiguous statuses remain reserved; live refund unqualified. |
| PRV-12F | Disputes | Payment-cases, qualified history and lead31; unsupported listing/revisit explicit review; no provider dispute workflow qualified. |
| PRV-13F | Supported currencies | Routing and endpoint fixtures; per-account market/method/currency eligibility unknown. |
| PRV-14F | Amount representation | Lossless and scaling fixtures; unsupported amounts fail closed (v3 fractions disabled until exact sandbox roundtrip). |
| PRV-15F | API versioning | Pinned historical adapter/API fixtures; no new version assertion, actual account configuration unknown. |
| PRV-16F | Rate limiting | Shared leases, capacity-sweep, lead31 and new retry pressure fixture; no staging load/rate-header evidence. |
| PRV-17F | Errors | Lost-reply, unknown-outcome and adapter tests; actual provider behavior unqualified. |
| PRV-18F | Regional restrictions | Region/method fixtures only; no actual activation. |
| PRV-19F | Test and live | PG scope and credential tests plus offline mode checks; merchant separation unqualified. |

## E-commerce applicability

| Scenario | Earlier evidence | Disposition |
|---|---|---|
| ECO-01 | Scoped identities and token tests | Full guest link ownership/expiry host E2E deferred Slice 4. |
| ECO-02 | Immutable revisions, exact amount/currency and terms | Host integration and change authorization later. |
| ECO-03 | Surplus late capture cases | Inventory/stock and shipping are host responsibility, full cart race not run. |
| ECO-04 | Durable hook/outbox and lost ACK host fixture | Carrier dispatch and store E2E deferred. |
| ECO-05 | Refund reservations/item allocations and proportional credit assessment | Full host overlapping returns/shipping scenario deferred. |
| ECO-06 | Entitlements/payment-cases distinct purchases and revocation | Direct PG primitives, host E2E later. |

## F30 and capacity

The prior and corrected full supplemental regressions included the 1,000-row benchmark, installed cleanup and rotated inbox/hook tests. Synthetic sample (not representative SLO): mixed 12 purchases, four arrivals, 12 repairs, 1.631 s elapsed; 7.36 purchases/s, 2.45 arrivals/s, 7.36 repairs/s, backlog 22→14, oldest unchanged, 4 healthy remaining; purchase p95 645 ms, repair p95 371 ms, pool wait p95 11.1 ms/max 56.4 ms, 1,600 statements, peak process RSS 141740 KiB. Installed cleanup five mutations ~2.87–15.58 ms at 1000 rows. Source: evidence/native-1.log and native-3.log. Correction 01 rerun: 12 purchases, four arrivals, 12 repairs, 0.929 s elapsed; 12.92 purchases/s, 4.31 arrivals/s, 12.92 repairs/s, backlog 22→14 oldest unchanged, four healthy remaining. Purchase p95 259 ms, repair p95 158 ms, pool wait p95 5.46 ms/max 36.74 ms, 1,600 statements, peak RSS 145212 KiB. Synthetic cleanup repaired 72 versus 12 arrivals, 204.55 repairs/s versus 34.09 arrivals/s, remaining 116. Final logs in HANDOFF. The composed five-class test using actual signed invoice, independent checkout, local trial expiry, durable hooks and installed cleanup worked under a 15-second per-admission/30-second shared deadline: 1 inbox, 1 money, 1 subscription, 4 hooks, 1 cleanup healed, plus one explicit unsupported history review; remaining 0/age 0, 266 ms total in the targeted run. Initial 5-second request window could not cover the hook dispatcher's 10-second transport plus reserve; the unsupported event was already review at intake and not eligible worker work. The revised test uses an ordinary signed invoice and separate due local trial and leaves the hook budget guard intact. Short-window inability to drain hooks is an operations configuration dependency, not silently waived. The earlier Group 23 million cleanup sample 2.91–3.40s per mutation exceeds some configured attempt windows; no inference of a drain guarantee. Repair health exposes duration/error/backlog count and oldest age, last success and lease/coverage health; throughput, pool pressure and deadline margin need sustained measurement under actual mixed host composition. Prior supplemental query measurements: at 1,000 rows 4.16–25.70 ms, count 11; at 1,000,000 rows 42.10–92.99 ms, count 10,001. Correction 01 reran the same distribution with separate visibility/readiness: 3.82–27.96 ms at 1,000; 30.00–82.80 ms at 1,000,000; isolated live backlog zero. Actual limit-one hot UUIDv7 local cancellation mutation (including discovery) took 32.48 ms and 51.27 ms respectively, each processed/healed exactly one; no transport. Million seed ~82.1 s, peak RSS 107384 KiB; diagnostic rows 99% terminal, 1% trial, five count samples per size. Concurrent native shards affect timings. This is not sustained mixed workload or a production SLO. See capacity.log and probe source. Representative sustained arrival/repair rates, oldest-age improvement, load isolation, deployed heartbeat, provider latency and restore RPO/RTO remain unverified.

### Correction 02 recheck (isolated native PostgreSQL 16)

Diagnostic sizes: 1,000 and 1,000,000 subscription rows, 99% terminal plus 1% trialing, hot UUIDv7 subscription with actual pending cancellation, live peer lease, local cancellation and later original-account read-only verification. Five count samples each; two independent real limit-one mutations each. At 1k, count 3.31–7.61 ms, local boundary 18.06 ms, terminal verification 27.15 ms, backlog 11 → 10, isolated live 0. At 1m, count 22.64–57.25 ms, local boundary 36.77 ms, terminal verification 48.80 ms, backlog 10001 → 10000, original oldest preserved while held and advanced only on completion, isolated live 0, seed 75.27s, peak RSS 106780 KiB. Both mutations healed exactly one; one verification per size, no ordinary terminal lookup. Source `capacity-c02.log` and diagnostic source in evidence. The scoped pending-command aggregate avoids a lateral query over all terminal subscriptions; no benchmark of millions of pending commands or dense inbox queue. No schema/index changes allowed; a dense pending-command/inbox EXPLAIN/benchmark remains with DB/operations owners.

Bounded mixed workload initial passing sample (`t24-f30-rerun.log`, final focused run also logged): five 30s shared / 15s per-admission windows, 22 primary arrivals including initial two inbox rows (five new checkout, five signed replays, five local boundaries, five cleanup plus initial two), 35 processed including generated outbox work and history probes, 1.283s wall (17.15 primary arrivals/s, 27.29 processed class items/s; rates are not equivalent units); remaining 3,3,4,6,4 and oldest 600235→601283ms (retained busy invoice), sweep 140–307ms, round latency 163–334ms, wall deadline margin ≥29.69s; 4-client pool peak active 4, sampled waiting peak 4, RSS 144144 KiB. Six concurrent transaction arrivals per sweep. Five independent purchases plus one subscription capture = six succeeded payments and six receipts, 12 durable delivery rows, zero cases. Local trials expired, diagnostics reclaimed, hook work progressed, busy invoice retained with live peer lease. Replays and work that arrived later than the sweep remain due; backlog did not drain to zero. Explicit unavailable/coverage review and class deferral are not success. This is a short, bounded synthetic workload under co-running local test processes; not a sustained service capacity claim. Operations owner must qualify representative sustained drain, provider latency/cooldown, dense queues, queue age under real arrivals, deployed metrics, pool/DB IOPS, lease health and request budget; physical RPO/RTO remains Task 044.

## Disposition and owners

**BLOCKED for Slice 3 exit** pending exact-candidate official Docker PostgreSQL gate, independent review, remaining host and cross-rail qualification for T18–T26 (including cardless/cross-account upgrade ingress, automatic adjustment notification import where supported and representative sustained host pressure) and representative F30 capacity evidence. No unresolved financial failure is waived; positive synthetic tests do not establish full financial or provider readiness. Host/provider owners must supply qualified original-account transport and actual permission/version/capability proofs; operations owner must measure deadline/repair/arrival margins, qualify Redis if enabled and perform Task 044 physical restore. DB/privacy reviewers retain Group 23 role/epoch checks. Coordinator must recheck main and authorise any subsequent publication. Later Slice 4 controls are visible, not silently made additional Slice 3 gates. Request independent Slice 3 review of exact local delta, evidence and residual blockers; do not start Group 25.

---

## Post-merge exit verification · 23 December 2026

**Exact integrated base:** PR #25 squash `456fe0dd3055141ea8f9147ff21f8f374ed11378`, tree `3aeb202d64333069d9c11f92919bbe4fc3d317a2` (same tree as Correction 02); eight commits since Slice 2 anchor. Branch `test/rqxp-3j-slice3-exit`. Supplied SHA-256 manifest, pack, exact tree, complete frozen chain, fsck and clean index passed. Read-only main returned the expected SHA; no open PR; historical billing branch remains. No remote mutation. Linked GitHub main-push run 51355612359 / job 158662231850 completed successfully and each of nine gate steps succeeded (`evidence/logs/main-ci.json`). PR #25 draft logs are historical, not proof that the follow-up is merged. Earlier sections retain their original revision-specific facts.

**Plan and scope:** verify merged runtime unchanged; execute all integrated regressions and supplemental F19/F30/T22/T23 scenarios; report real failures rather than modifying production; verify exact report-only patch and bundle. No production code, existing assertions, migrations, manifests, CI, shared harness, tracker, or subsequent task changed. Supplemental source stays outside Git (long workload must not run in permanent CI). Coordinator decides exit separately.

### Environment and recheck protocol

Node 24.24.0, pnpm 11.25.0, PostgreSQL 16.16 from pinned `@embedded-postgres/linux-x64@16.16.0-beta.19` in an isolated scratch directory. `TURBO_TELEMETRY_DISABLED=1 NEXT_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1`; frozen install. Official Testcontainers PostgreSQL gate separately invoked; no working container runtime strategy locally. Native real DB fallback uses one launcher-only patch, private dynamically assigned loopback ports, non-root, test-only trust and disabled fsync; no mocked database or live provider. Redis executable unavailable; opt-in BullMQ tests skipped. The 351 tracked paths were byte-identical to PR #25 except native launcher. All 38 tracked integration files explicitly enumerated across six shards; 600 passed, three optional skipped, zero failed. Native cohort/runtime source equals final report-only candidate. Exact final-revision gate exit codes, command outputs and patch verification are in HANDOFF and raw logs.

Commands: `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm lint`, `pnpm architecture`, `pnpm publint`, `pnpm attw`, `pnpm test:unit`, `pnpm test:contracts`, `pnpm test:integration`. In disposable native packages/core, `node_modules/.bin/vitest run --project integration --shard=n/6 $(cat /absolute/path/native-files.txt)`; supplemental commands and environment variables are in `evidence/README.md`. Red and green histories retained; no assertion of final container pass locally.

### T10–T26 integrated recheck (supersedes status, not historical evidence)

| Scenario | Exact merged evidence | Disposition |
|---|---|---|
| T10 | rail-runtime signed early orphan/status/cron for Stripe, Paystack, Flutterwave; hooks/delivery one effect; existing billing replay controls | Local synthetic pass; live host permissions separate. |
| T11 | lease tests closed browser/no webhook and runtime missed notification, busy 1/26/54, known unsupported stays assigned | Pass local; long outage/service measurement below. |
| T12 | refund-reservations lost reply; Stripe exact read; Paystack duplicate POST and Flutterwave ambiguous dispatch controls | Pass local, no resend; live provider qualification separate. |
| T13 | offline adjacent lossless IDs, exact gross and unsupported amount vectors | Unit and contract recheck; actual provider permission separate. |
| T14 | rail-runtime scoped mismatch, settlement/inbox and C3 provenance | Pass existing local controls; exhaustive billing host mismatch remains partial. |
| T15 | three rails signature and rotation/invalid/disabled unit fixtures | Offline pass, production secret rotation separate. |
| T16 | rail-runtime early orphan, reversed tied replay and lost ACK; C1–C7 composed tests | Pass existing local; cardless subscription orphan routing remains unresolved (below). |
| T17 | lost ACK, expiry, hook retry and dedupe; generated hooks in 10k sample | PG polling verified; optional Redis skips retained. |
| T18 | distinct canceled/expired surplus invoices; exact retained capture, assigned review/no access | Pass existing domain and installed synthetic controls. |
| T19 | reverse distinct invoice delivery, stale failure, competing captures, exact retry and receipt | Pass existing local; see scheduled historical checkpoint finding. |
| T20 | native installed first collection, zero-money hint, paid replay/stale failure | Pass unchanged 24-test correction suite; host permission separate. |
| T21 | cutoff, cancellation boundary, pending remote cancellation, peer ownership/expiry | Pass unchanged C6 and lifecycle cases, full live host still partial. |
| T22 | direct prior-revision and 2024 month-end/leap/gap; new installed signed three intervals at rev1 after rev2 publish, three payments/receipts, six hooks, no cases, replay stable and current paid-through unchanged | Signed control passes; scheduled historical recovery exposes new checkpoint/admission finding below. |
| T23 | direct cardless/prebound competition; installed prebound upgrade captures two, selects one receipt/case; new installed cardless two unbound signed candidates both failed unresolved, zero provider lookups, no payment/receipt or chosen remote binding | Direct money invariant passes; installed cardless automatic conversion **unverified/blocked**, no unsafe bind. |
| T24 | full local cases, refund reservation and installed qualified history overlap/replay and case-specific lookup; signed unqualified dispute rejected, refund hint review | Pass local supported route and explicit unsupported route; automatic external notification import still requires qualification, no money authority from hint. Historical dispatch342 five pairs on same implementation show outside/local-first serial results; see historical evidence. |
| T25 | combined dense five-class run below, prior deadline and 429/takeover controls | Actual local evidence, incomplete catch-up. |
| T26 | existing four distinct status capability aliases and cron share ten-second read; four composed observe paths while dense run has held worker | Local runtime contention and exact prior HTTP alias test pass; not a four-tab browser E2E or host approval. |

### New findings and remaining gaps (no code fixes authorized)

**E1 — historical successful scheduled renewal remains due and an unsent re-admission advances an unresolved checkpoint (potential invoice delay, owner subscription/reconciliation).** Supplemental scheduled reproducer uses current paid coverage through tomorrow, earlier revision 1000 USD minor units and later catalog 3000. Scheduled read returns historical Jan 31–Feb 29 authoritative paid occurrence. First sweep: one receipt/payment and exact coverage unchanged, but subscriptions processed twice, healed once, unavailable once; only one qualified read; subscription records unresolved and next checkpoint +5 minutes. Distinct signed historical invoice is subsequently marked failed with generation 1 and unresolved, zero additional reader calls. Expected independent qualified hint to process, but observed failure. The signed-only control (future scheduled eligibility from start) passes the three distinct intervals and replays; it is not a fix. Source: `domain/subscriptions/recovery.ts` healed branch releases lease but preserves due schedule; `orchestration/reconciliation/subscriptions.ts` read admission and observeHint future-error branch. Proposed minimum correction for owner: distinguish historical capture/disposition from current observation resolution, schedule authoritative next observation without overwriting current coverage, avoid repeated same-resource admission after success and classify an unsent resource/account refusal as deferred, preserving retry allowance. Independent test should check original age/attempts, current coverage and separate subsequent invoice. No cash loss or extra receipt observed; risk is delayed verified billing and masked work, not proven lost money. Logs `composition-scheduled-reproducer.log` (1 failing, 1 passing); initial fixture and query mistakes retained separately.

**E2 — cardless first-conversion ingress routing remains unqualified/unimplemented for unbound subscription (known residual exposed by composition).** Two approved competing orders and signed invoices for distinct remote subscription IDs leave both durable failed/unresolved, reads 0, account/remote subscription null and trial unchanged; zero new payments/receipts/cases. Existing direct cardless competition retains both captures and selects one; that does not establish installed ingress can discover unbound trial. `orchestration/reconciliation/subscriptions.ts:observeHint` resolves only by existing account+remote subscription+customer binding and retries absent mapping. To close safely, billing/host owner must provide scoped preauthorized conversion/attempt correlation and qualified original-account evidence (including cross-account cases); no invoice-only binding, no trust from hints or new live credential provisioning. Verify both real captures retained with exactly one fulfillment and explicit surplus review. This is an unresolved integration gap, not justification to relax identity checks.

### F19/F30 combined 10,000-row recovery


The independent workload is reproducible from `evidence/supplemental/slice3-exit-load.test.ts` and `summarize.py`. Seed ordinal mix 2,000 per class, generated UUIDv7, database clock, approximately hours-old due dates simulating a missed cron rather than actually waiting hours. The actual installed schema, restricted runtime connection pool and restricted cleanup worker ran the real five processors, no idle substitutions. Money = distinct original attempt (not double-counting payment aliases), created with real checkout/claim APIs and independently qualified normalized synthetic Stripe payment evidence. Inbox = distinct durable IDs: 1,998 refund notification hints intentionally lacking qualified adjustment authority (bulk post-intake fixtures from a real signed envelope, each unique event ID/digest) and two signed hot-account invoice hints. This is a deliberate review/healthy mix, not 1,998 completed refunds. Subscriptions = local trial expiries, hooks = distinct synthetic nonpurchase outbox rows plus actual generated rows, cleanup = expired diagnostic IDs. Some missing dates in inbox/money/hooks, all local trial deadlines elapsed. One unrelated active anchor subscription is excluded from the cohort. Different money accounts avoid conflating account quota with discovery pressure; a hot subscription account yields synthetic 429 read result and actual durable cooldown. No live provider HTTP, no real money. No representative merchant distribution claimed.

Smoke 25 rows passed; initial 10k setup validated counts but hot candidate did not precede paused read, so cooldown assertion failed before load. Preserved setup failure. A corrected unanalysed dense run reached first window but successor deadline and slow throughput observed (19.421s held read, first window 40.931s; 10,000 initial → 9,978 due); stopped with exit 130 to bound work, private cluster root verified and removed. Final measured run performs ordinary ANALYZE on bulk seed (88.2ms), no query/index/schema change. All initial class counts exactly 2,000, total 10,000; seed 27.181s. Catch-up bound 240s (checked after current sweep; actual 246.916s), 36 sweeps including interrupted old owner and successor, 35 normal reports and one unavailable old generation. No unsupported workload substituted.

Combined explicit read barrier held the old integrated sweep while four concurrent composed status observations returned busy (only one reader call on blocked attempt), expired job and its matching account/resource leases by controlled DB-clock update, stale release returned false, stale fenced commit rejected. Successor acquired and completed with no report error, original returned unavailable; held read actual 7.397s (simulated lease expiry, not 90s real wait). One actual hot read recorded rate limit and retained future account cooldown; no provider retry on hot account in later sampling, unresolved hot events remain visible. Independent client transactions and fresh checkout/return observations compete with cron; no live sends. Baseline T26 separately exercised four actual HTTP capability aliases for ten seconds; here four trusted composed observations (not token/HTTP tabs). All five classes progressed. No separate overdue dispute row was seeded in this dense cohort; overdue cases verified by existing real PG T25/T24 tests, combined overdue-case condition not independently established.

**Durable ledger, exact comparable work units:** terminal or review disposition is not synonymous with financial heal; ending unresolved includes one future-dated failed inbox row not currently due. 10,000 + 42 + 322 = 847 + 9,517. All original 10,000 IDs tracked; 840 resolved/disposed (175 inbox review, 140 attempts succeeded, 175 trials expired, 175 original hooks delivered, 175 diagnostics removed); 9,160 original items remain unresolved. No disappearance counted as heal. 147 payments/receipts total (including seven independently observed fresh purchases), 175 unique invoked delivery keys, no duplicate capture or receipt or callback, zero adjustment cases. 322 generated hook rows measured by durable row delta; generated categories not individually classified in this run. No cash authority from review hints.

| Class | Initial | Primary arrivals | Generated | Terminal / explicit review | Unresolved | Due at end |
|---|---:|---:|---:|---:|---:|---:|
| inbox | 2000 | 7 | 0 | 175 | 1832 | 1831 |
| money | 2000 | 14 | 0 | 147 | 1867 | 1867 |
| subscriptions | 2000 | 7 | 0 | 175 | 1832 | 1832 |
| hooks | 2000 | 7 | 322 | 175 | 2154 | 2154 |
| cleanup | 2000 | 7 | 0 | 175 | 1832 | 1832 |
| **Total** | **10000** | **42** | **322** | **847** | **9517** | **9516** |

**Due counts over continuing arrivals:**

| Elapsed s | Inbox | Money | Subscriptions | Hooks | Cleanup | Total | Primary arrivals (cum.) | Generated hooks (cum.) |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 16.93 | 1990 | 1993 | 1991 | 2010 | 1991 | 9975 | 6 | 19 |
| 54.00 | 1966 | 1974 | 1967 | 2032 | 1967 | 9906 | 12 | 65 |
| 97.66 | 1942 | 1955 | 1943 | 2054 | 1943 | 9837 | 18 | 111 |
| 129.31 | 1918 | 1936 | 1919 | 2076 | 1919 | 9768 | 24 | 157 |
| 161.35 | 1894 | 1917 | 1895 | 2098 | 1895 | 9699 | 30 | 203 |
| 193.08 | 1870 | 1898 | 1871 | 2120 | 1871 | 9630 | 36 | 249 |
| 226.07 | 1846 | 1879 | 1847 | 2142 | 1847 | 9561 | 42 | 295 |
| 246.19 | 1831 | 1867 | 1832 | 2154 | 1832 | 9516 | 42 | 322 |

**Oldest age by class (minutes, approximate sample wall anchor; exact UTC oldestAt in JSON):**

| Elapsed s | Inbox | Money | Subscriptions | Hooks | Cleanup |
|---:|---:|---:|---:|---:|---:|---:|
| 16.93 | 180.74 | 120.73 | 1440.3 | 120.3 | 2880.3 |
| 54.00 | 181.35 | 121.35 | 1440.92 | 120.92 | 2880.92 |
| 97.66 | 182.08 | 122.07 | 1441.65 | 121.64 | 2881.64 |
| 129.31 | 182.61 | 122.59 | 1442.17 | 122.17 | 2882.17 |
| 161.35 | 183.14 | 123.12 | 1442.71 | 122.71 | 2882.71 |
| 193.08 | 183.67 | 123.65 | 1443.24 | 123.24 | 2883.23 |
| 226.07 | 184.22 | 124.2 | 1443.79 | 123.78 | 2883.78 |
| 246.19 | 184.56 | 124.53 | 1444.12 | 124.12 | 2884.12 |


Observed terminal/disposition rate 3.430 rows/s vs primary arrival 0.170/s and generated 1.304/s. Net due decrease 484 (1.960/s); class throughput totals inbox 176 processed including one actual retry; money 140 healed via sweep (7 more via return); subscriptions 175 healed; hooks 175 healed; cleanup 175 healed. Initial hot retry: failed 1 / attempts 1; inbox pending 1,831 / attempts 0, review 175 / attempts 175. No terminal financial failures inferred from timer. No double counting of review, retry, or generated items.

Sweep duration p50/p95/p99/max = 6529/8782/9814/9814 ms (36 samples); synthetic payment reader timing p50/p95/p99 0.546/0.952/1.282 ms (includes held reader, separate actual 7.397s barrier; percentiles not live HTTP). 30s runtime / 15s per admission / 1s reserve, all reported admitted work <=25; minimum observed report wall margin 20.186s (not independent proof of each start deadline). Peak sampled runtime pool 4 active / 1 waiting, locks 0 at five-sweep sampling instants (not proof of no other lock waits), RSS 254,940 KiB. End job leases live 0 / expired owner 0 / cooldown 35; 148 payment reader invocations for 147 successful payments including one stale read. Exact timing, per-window counts and provider/read pressure in `load-full.json`; all raw failure/rerun logs separately retained. Serialization retries, continuous lock-wait duration, database IOPS, exhaustive due work query plans, pending value by currency, individual latency for all fresh checkout calls, per-callback host effect durability and deployed metrics not instrumented in dense diagnostic; do not treat zero samples as zero events. Restricted procedure cleanup and PG polling verified, physical durability not tested.

**F19/F30/F33 disposition:** positive overall backlog drainage across measured windows but original cohort far from complete. Hook backlog grew from 2,000 to 2,154 and oldest ages for money, subscriptions, hooks, cleanup did not converge; 175 explicit review outcomes require assigned operational follow-up, not healed refunds. This is a measured limit, not a production sizing extrapolation. Fix/qualification owners: DB/reconciliation review dense actual discovery cost/round budget (1k and sparse million samples remain historical); operations/host review admission mix, generated workload and quota without starving independent classes, demonstrate complete cohort disposition and sustained catch-up including overdue cases/hot rails, measure deployment SLO/real provider and pool metrics; Task 044 owns physical restore. Test's bounded assertion PASS means experiment/fences completed, not F19 full acceptance PASS.

### Final disposition

**Slice 3 exit is BLOCKED.** New E1 requires independent reproduction/triage, E2 routing and live host qualification remain, complete combined catch-up/representative sustained capacity not established, local official Docker gate blocked (merged main CI passed all nine), Redis optional qualification and physical restore separately owned. Keep all historical F01–F33, T01–T32, PRV and ECO evidence and limits above. No waiver, no self-approval. Only the coordinator may approve exit after independent review. Do not publish, merge, deploy, request credentials or start Group 25.

---

## Slice 3 exit correction 01 · 23 December 2026

**Scope and restoration.** Group 24 Task 034 only, branch `fix/rqxp-3j-exit-01`, frozen PR #25 main `456fe0dd3055141ea8f9147ff21f8f374ed11378` (tree `3aeb202d64333069d9c11f92919bbe4fc3d317a2`). Input SHA-256 manifest, pack, eight-commit chain since Slice 2, strict fsck, previous bundle prerequisite, prior sole parent, exact full-index prior patch and prior report bytes verified; restored previous head `4122a2da40ad8b177355ea812922643d105a4f82` tree `399836c097b55d8e37041bc3296d17bc8f59dc9d` in the index while HEAD remained frozen main. Read-only GitHub main returned the exact SHA, historical billing feature branch only and no open PR; no main or competing-work drift observed. Previous report sections are historical and retained verbatim. The scope allows recovery domain, narrow reconciliation fixes, new focused tests, and this report only. No external provider access, credential request, tracker edit, CI/schema/lockfile/shared contracts change, remote write or next group.

**Plan and engineering discipline.** Restore and verify the reviewed tree; reproduce E1 using the independent exact probes; correct accounting and signed invoice progress while preserving fencing and settlement; trace E2 through authorized commands and prove the blocking contract rather than infer ownership; reproduce dense discovery cost and apply only a demonstrated query fix; rerun combined capacity, all required gates, prior independent controls and T10–T26; review and package the full and incremental patches. Only one consolidated local commit is planned, as required by START.md. Existing assertions remain unchanged. Long diagnostics and independent reviewer files are outside the commit.

### E1 — scheduled recovery accounting and independent invoices

**Reproduction (native PostgreSQL 16.16).** The submitted historical scheduled reproducer and signed composition control plus `reviewer/natural.test.ts` and `reviewer/busy.test.ts` ran against the exact restored code before production edits: 4 failures / 3 passes. Natural: one historical paid receipt, a second admission with no transport, attempts incremented, checkpoint displaced and last error unresolved, distinct signed invoice after real 3.5s/restart failed without a second lookup. Independently held account and subscription resource leases: zero reads, attempts 0 → 1, due and error displaced. Original signed control and unbound cardless negative passed. See `evidence/logs/red.log`.

**Minimum correction.** Claim and release remain customer/command scoped and database-clock/generation/owner fenced. The installed transport records pre-read refusal separately from a sent-but-unavailable response. On a successful live fenced deferral the provisional attempt increment is undone, owner/expiry released, generation remains advanced, original due timestamp and last error remain unchanged, and last-admitted time rotates selection behind other ready work without altering backlog age. Missing qualified credentials also leave due work visible with unavailable disposition; genuine provider 429 or transport failure keeps its attempt and bounded policy. The pending cancellation verification path uses the same distinction under the original command fence, preserving its due/error/attempt and actual local boundary progression; no send or cancellation inference. An urgent local boundary stays urgent; an already-admitted blocked cancellation rotates rather than monopolizing normal work. The last review also checks the lease-release return value and rolls back the domain transaction if the lease expires between the post-settlement check and release. No stale owner writes a successor's state or rolls generation back; when a job/transport loses its fence before durable refusal/cleanup, the lease and possible attempt remain conservatively uncertain until takeover, never an inferred provider failure. No network capability is introduced inside a transaction.

Historical paid settlement still delegates exclusively to the settlement authority with existing immutable order, plan, scope, capture and invoice checks. If a verified historical renewal leaves an obsolete due date, use future verified paid coverage or earlier cancellation boundary (if no separate outstanding error), otherwise advance the bounded current-uncertainty checkpoint; a future existing retry/error is not overwritten. Independent signed invoices now use their own inbox checkpoint rather than the subscription's ordinary polling retry. Existing account/resource admission/cooldown, original customer/merchant, credential version, immutable invoice identity, read-only provenance, savepoint/rollback and job fences remain mandatory. No relaxation of C1–C7.

**Permanent and independent regressions.** `packages/core/test/integration/slice3-exit-recovery.test.ts`: natural scheduled historical three distinct invoices and replays at normal elapsed 3.5s spacing across runtime restart; exact historical amount (1000 minor units), prior plan and half-open UTC periods, current coverage unchanged, one paid receipt per distinct invoice, replay creates no duplicate; account and resource independent peer holds preserve original due/error/attempt, strictly advance generation and rotate unrelated account; genuine 429 retains account cooldown and refuses a waiting signed hint without spending it, genuine transport failure spends an attempt, missing credential produces no read or consumed attempt, pending cancellation verification defers then completes once after spacing, insufficient request deadline defers without changing checkpoint, genuine scheduled transport error does not prevent a distinct signed invoice after normal spacing. Existing cancellation stale takeover, lock expiry rollback, lost actual COMMIT ACK, stale inbox and read-provenance controls remain unchanged. The independent natural/scheduled files contain a fixture SQL error (billing_occurrences has no amount_minor column). Unmodified final reruns reach that error **after** all three paid invoice assertions; both original busy probes pass. Separate copies in supplemental evidence correct only the projection by joining the immutable order revision, not the assertions or production schema; both corrected probes pass. Permanent regression verifies the proper projection. Raw before/after logs retained.

### E2 — cardless conversion route (still blocked, safe negative)

The same established qualified account, API credential, scoped customer and remote customer link were used with an actual cardless trial created through `startTrial`, permanent trial claim, two different approved subscription orders/revisions, two real local checkout sessions, two distinct proposed attempt references/invoices/remotes and exact 2000/3000 USD minor-unit provider capture facts. The trial end is explicitly adjusted to an elapsed valid local boundary in the synthetic fixture; both checkouts have valid session expiry. The legitimate preparation attempts fail independently: `claimCheckout` explicitly refuses subscription mode (`UNSUPPORTED_CAPABILITY`); `bindBillingAttempt` calls `bindBillingOccurrence`, which requires an already bound original account/remote subscription and rejects the unbound trial (`VALIDATION_ERROR`). No durable attempt, payment or grant can honestly be claimed. Matching signed hints remain failed/unresolved with zero reader calls and no paid entitlement; the elapsed trial expires deterministically without granting paid coverage. The original unbound negative remains passing.

`provider_transactions` has an order/revision/session and optional occurrence but no pre-conversion scoped trial linkage. `billing_occurrences` requires the subscription/account/plan composite binding, so it cannot represent the unbound trial before settlement. `observeHint` resolves via existing account+remote subscription and scoped linked customer, not arbitrary invoice metadata. `claimCheckout` cannot legally establish the two subscription attempts; a prebound card-first flow is not a cardless conversion. Existing T23 direct cardless/prebound domain competition (sessionless verified captures; two funds retained, one receipt, one surplus case, plan winner and replay), plus installed prebound conversion, remain positive evidence, **not** proof of automatic unbound cardless ingress. The submitted legitimate fixture documents exactly where preparation fails, not a claim of two actual dispatches.

**Required owner decision/design (outside correction allowlist).** Billing/host plus schema owner should authorize an immutable pre-dispatch conversion intent/attempt relation scoped by project/environment, local trial claim/subscription, approved order/revision/session, original verified merchant account and credential version, distinct provider attempt/reference and original remote checkout/intent/item where supported. Bind the provider's authenticated invoice/capture relationship to that already-authorized attempt via qualified read, exact original customer, plan, currency, amount, scope and evidence; hold reads outside transactions, generation-fence final settlement and delegate to existing trial conversion settlement which retains competing funds and picks only the receipt winner. A losing capture remains an assigned adjustment case, replay is identity-idempotent, mismatch goes to review. Unsupported rails remain explicit; no metadata, email, plan/amount, customer similarity or event-order fallback. No schema, provider contract, or public checkout change is entered here.

### New demonstrated F19/F33 dense discovery cost

The original and independent 240-second workloads remained far behind and hook backlog grew. The first correction workload used the same 10,000 original rows, real scoped HTTP capability aliases under a slow sweep, fixed wall-clock arrivals, 360-second budget and native PG16. It still left large unresolved work; its overdue case fixture failed due to inconsistent UUID/text SQL parameter inference (not a production failure). That failure and all raw output are retained; separate corrected supplemental source uses explicit UUID then text conversion. Four status capability alias rows are separately accounted as generated cleanup work, not original diagnostics. No arrival count is compared against processed counts that include generated hooks or review-only work.

A separate full-cohort EXPLAIN ANALYZE reproduced the real flaw: correlated LATERAL payment aggregate repeatedly scanned the 2,000-row payment table once per attempt (1,333 and 2,000 payment scans across ready money lanes, and 2,000 in backlog query). Before: ready-money limit 1 **2,006.057ms**; backlog **951.295ms**. The narrow `due.ts` change groups the same project/environment pending-payment statuses by immutable attempt ID once per lane; LEFT JOIN preserves attempts with no pending payment, earliest due time and missing-date lane, independent urgent review, admission-ready eligibility, exact timestamp keyset and cap 25. No schema/index/role/settlement changes. After: ready-money limit 1 **35.235ms**; backlog **6.259ms**, one payment scan per executed lane/aggregate. Same 2,000 real checkout graphs, ordinary ANALYZE, separate isolated clusters, measured while other verification ran (not production SLO). Full JSON plans preserved. The new 48-real-checkout permanent test independently asserts exact due identities and no per-attempt payment table scans; red failed the scan-loop assertion on old discovery and green passed on grouped discovery. No throughput acceptance based solely on EXPLAIN.

### Recheck and evidence
Node 24.24.0 / pnpm 11.25.0 / PostgreSQL 16.16. Telemetry disabled; frozen lockfile. Official container gate remains **Blocked** locally (exact error: `Could not find a working container runtime strategy`). Native fallback is the supplied disposable launcher only, actual PostgreSQL and restricted roles, not Docker; no baseline test changed. Six explicitly enumerated shards (39 files) ran on final source including the final cancellation callback/expiry and scheduled-lease release fence review corrections. **611 passed, 3 skipped** (optional BullMQ; Redis executable absent). Earlier sequential runs were intentionally interrupted (130) before the exact final sharded run; raw logs retained. The final isolated exact 17 earlier controls: 17 passed; targeted final cancellation/lifecycle/C6/C7/focused rerun before the last release-return safeguard: 61 passed; final focused recovery/lifecycle rerun: 58 passed. The supplied original natural/scheduled probe SQL projection failures are recorded separately; corrected supplemental projections and new permanent regressions pass. Do not confuse merged PR #25 CI with the current unmerged correction.

| Required gate | Exit | Disposition |
|---|---:|---|
| pnpm install --frozen-lockfile | 0 | Pass |
| pnpm build | 0 | Pass |
| pnpm lint | 0 | Pass |
| pnpm architecture | 0 | Pass |
| pnpm publint | 0 | Pass |
| pnpm attw | 0 | Pass |
| pnpm test:unit | 0 | Pass (648 passed) |
| pnpm test:contracts | 0 | Pass (16 passed) |
| pnpm test:integration | 1 | Blocked: no working container runtime |

| T10–T26 | Evidence on corrected candidate | Status |
|---|---|---|
| T10 | rail-runtime signed early orphan, status/cron Stripe/Paystack/Flutterwave, one receipt/hook | Local pass; live host permission separate |
| T11 | repair leases closed browser/missed event, bounded 1/26/54; actual dense missed window | Local pass; capacity below |
| T12 | refund-reservations lost reply, same reference, no resend; rail fixtures | Local pass; provider permission separate |
| T13 | exact integer/canonical gross and lossless/unsupported IDs, offline vectors | Unit, contract pass |
| T14 | original scoped credential/customer/account mismatch, source provenance | Local pass; cardless host routing blocked |
| T15 | three rail signatures, rotation, invalid/disabled fixtures | Offline pass; live rotation separate |
| T16 | reversed tied replay, orphan, lost COMMIT ACK, independent C1/C7 | Local pass; E2 orphan route not closed |
| T17 | hook expiry, retry, dedupe, generated outbox workload | Local PG pass; optional Redis skipped |
| T18 | terminal subscriptions paid late invoices, retained surplus and assigned review | Local pass; qualified host separate |
| T19 | separate scheduled genuine failure and signed invoice, historical renewal, competing captures, rollback | Local pass; E1 correction |
| T20 | native installed first collection, paid replay and stale failure | Local pass; not evidence of unbound cardless |
| T21 | cancellation deadline, pending command deferral, stale takeover and rollback; local cutoff | Local pass; live host separate |
| T22 | scheduled historical Jan/Feb leap-day, Mar gap and prior revision, normal signed spacing/restart, replays | Local pass; original reviewer SQL fixture issue separately retained |
| T23 | domain cardless/prebound competition and installed prebound; two legitimate cardless checkouts blocked before attempts | Domain/installed prebound pass; automatic unbound route blocked E2 |
| T24 | local refunds/cases, qualified history overlap, overdue case notice; unsupported hint review | Local pass; automatic external notification qualification separate |
| T25 | real combined 10,000-item, 25-cap, fixed arrival/catch-up, repeated throttle, stale takeover | Measured synthetic evidence below; no production SLO |
| T26 | four genuine scoped capability HTTP aliases while slow sweep holds original resource; original 10-second alias/cron test | Local pass; not full browser E2E/live host |

**Finding/control trace:** recovery.ts + subscriptions.ts → F05/F08/F09/F10/F16/F19/F30, T16/T18–T23/T25/T26, permanent E1 and unchanged lifecycle/correction/independent tests; due.ts → F19/F30/F33, T11/T25/T26, dense structural plan and existing keyset/lease tests. E2 → T20/T23 and applicable subscription PRV cells remain owner-blocked. No new ECO functionality or PRV sandbox claim; all prior F/T/PRV/ECO matrices retain historical ratings, prior slice regressions rerun through native full suite. No financial math, receipt authority, refunds/credits, schema or public SDK change.

### Combined extended recovery results (F19/F30/F33)

**First correction run before discovery optimization:** seed 10,000 exact, 366.415s, 40 sweeps; 951 durable cohort dispositions, 9,509 unresolved including four HTTP aliases; 9,064 originals left. Currently due 9,508; 15 healthy fresh checkout settlements, 1 actual rate limit, hook due 2,186. Overdue-case fixture error (UUID/text parameter type inference) disclosed and fixed only in supplemental source. Prior 240s runs unchanged. First run reconciliation v2 accounts for the four status aliases that the prior diagnostics-only summarizer did not track.

**Extended optimized run:** exactly 10,000 initial due (2,000 each), seed 39.163s. Declared wall budget 600s, actual 600.171s, 1280 sweeps. Primary arrivals every 15s by wall clock, not sweep count, 2/3 inflow then final-third catch-up. 26 arrival ticks, 26 completed arrivals, errors []. Healthy fresh independent checkout settlements 26. Four real scoped HTTP status aliases returned 200 pending/pollAfterMs 3000 during one held read; stale release false, stale fenced commit rejected, successor acquired; exact barrier and cooldown logs. Actual repeated qualified hot-account 429 responses 9, no forced cooldown/retry advance. Overdue case retained for assigned verification, not a financial heal: {"state": "open", "deadline": "2026-12-22T21:15:11.711Z", "next_reconcile_at": "2026-12-24T21:15:13.759Z", "last_error_code": "verification_required", "notices": 1}. Missed window simulated by original historical timestamps; takeover simulated by controlled lease expiry, not actual 90-second wait. Other gate/native tests ran concurrently; latency is observed local evidence, not a production SLO. The long run loaded before the final narrowly reviewed cancellation receiver/expiry and scheduled provider settlement release-return amendments; no pending cancellation or scheduled provider renewal was exercised in the workload (local cardless expiries and signed invoice hints only). Exact final native integration and targeted recovery/cancellation reruns cover the amendments. No claim that the load process reloaded code mid-run.

| Durable class | Initial | Primary arrivals | Generated | Terminal/review | Unresolved | Currently due |
|---|---:|---:|---:|---:|---:|---:|
| inbox | 2,000 | 26 | 0 | 1,998 | 28 | 20 |
| moneyAttempts | 2,000 | 52 | 0 | 2,052 | 0 | 0 |
| subscriptions | 2,000 | 26 | 0 | 2,026 | 0 | 0 |
| hooks | 2,000 | 26 | 4,079 | 6,105 | 0 | 0 |
| cleanupDiagnostics | 2,000 | 26 | 0 | 2,026 | 0 | 0 |
| cleanupAliases | 0 | 0 | 4 | 4 | 0 | 0 |
| overdueCase | 0 | 1 | 0 | 0 | 1 | 0 |
| **Total** | **10,000** | **157** | **4,083** | **14,211** | **29** | **20** |

Exact durable equation: 10,000 + 157 + 4,083 = 14,211 + 29. Original outstanding 2: {"inbox": 2, "money": 0, "subscriptions": 0, "hooks": 0, "cleanup": 0}. Distinguish review disposition from fulfilled cash; financial results below. Alias cleanup accounted separately from 2,000 original diagnostics. Normal future-retention rate-limit records are outside the due cohort. Future-dated inbox failures and open case remain durable even when not due; positive payment/receipt dedupe is not provider readiness.

| Sample elapsed s | Original inbox | Original money | Original subscriptions | Original hooks | Original cleanup | All due | Primary arrivals* | Generated hooks | Hook due |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 2.666 | 1990 | 1992 | 1990 | 1990 | 1990 | 9969 | 0 | 18 | 2008 |
| 58.341 | 1740 | 1793 | 1740 | 1740 | 1740 | 9238 | 18 | 471 | 2214 |
| 118.828 | 1416 | 1533 | 1415 | 1415 | 1415 | 8287 | 42 | 1060 | 2482 |
| 179.425 | 1142 | 1313 | 1140 | 1140 | 1140 | 7490 | 66 | 1559 | 2710 |
| 238.776 | 796 | 1032 | 789 | 789 | 790 | 6467 | 90 | 2195 | 2999 |
| 295.715 | 642 | 813 | 520 | 520 | 526 | 5803 | 114 | 2687 | 3226 |
| 353.156 | 566 | 453 | 86 | 86 | 106 | 4896 | 138 | 3485 | 3594 |
| 367.179 | 545 | 355 | 0 | 0 | 0 | 4650 | 144 | 3694 | 3687 |
| 423.0 | 475 | 0 | 0 | 0 | 0 | 3664 | 156 | 4079 | 3170 |
| 478.03 | 2 | 0 | 0 | 0 | 0 | 865 | 156 | 4079 | 844 |
| 533.553 | 2 | 0 | 0 | 0 | 0 | 20 | 156 | 4079 | 0 |
| 588.774 | 2 | 0 | 0 | 0 | 0 | 20 | 156 | 4079 | 0 |
| 600.097 | 2 | 0 | 0 | 0 | 0 | 20 | 156 | 4079 | 0 |

*Per-window primary arrivals are the five scripted lane counts; the one overdue case is tracked independently in caseEvidence and the final ledger. Raw full checkpoint series includes exact oldestAt UTC dates, original outstanding, dispositions, cumulative arrivals, generation, pressure and cooldown observations. Approximate oldest ages (minutes) below, sampled at same wall times. Empty means no due row; age anchor is approximate, raw timestamps exact.

| Elapsed s | Inbox | Money | Subscriptions | Hooks | Cleanup |
|---:|---:|---:|---:|---:|---:|
| 2.666 | 180.7 | 120.69 | 1440.05 | 120.05 | 2880.05 |
| 58.341 | 181.63 | 121.57 | 1440.98 | 120.98 | 2880.98 |
| 118.828 | 182.63 | 122.54 | 1441.99 | 121.99 | 2881.99 |
| 179.425 | 183.64 | 123.49 | 1443.0 | 123.0 | 2883.0 |
| 238.776 | 240.96 | 124.43 | 1443.99 | 123.99 | 2883.98 |
| 295.715 | 241.91 | 125.34 | 1444.94 | 124.93 | 2884.93 |
| 353.156 | 240.87 | 126.16 | 1445.89 | 125.89 | 2885.89 |
| 367.179 | 240.1 | 126.35 | — | 6.03 | 2884.1 |
| 423.0 | 187.7 | — | — | 5.33 | — |
| 478.03 | 188.62 | — | — | 2.35 | — |
| 533.553 | 189.55 | — | — | — | — |
| 588.774 | 190.47 | — | — | — | — |
| 600.097 | 190.65 | — | — | — | — |

**Catch-up measurement:** hook due peak 3,687, final 0; original dispositions 9,998/10,000. Terminal/review rate 23.678/s, primary arrivals 0.262/s, generated rows 6.803/s, net due decrease 16.629/s. Financial aggregate {"payments": 2052, "receipts": 2052, "deliveries": 6105, "cases": 1}; duplicate groups {"receipts": 0, "captures": 0}; 6,105 unique invoked hook keys; no duplicate invocations assertion passed. End leases {"live": 0, "expired": 0, "cooldown": 1280}; class counts {"inbox": {"processed": 2007, "healed": 0, "deferred": 972, "skipped": 0}, "money": {"processed": 2027, "healed": 2026, "deferred": 0, "skipped": 0}, "subscriptions": {"processed": 2026, "healed": 2026, "deferred": 0, "skipped": 0}, "hooks": {"processed": 6105, "healed": 6105, "deferred": 0, "skipped": 0}, "cleanup": {"processed": 2030, "healed": 2030, "deferred": 0, "skipped": 0}}; outcomes {"null": 302, "unavailable": 1, "partial_failure": 977}.
Sweep latency ms {"p50": 282, "p95": 1308, "p99": 1964, "max": 2745}; provider simulation latency ms {"p50": 0.546630859375, "p95": 0.96630859375, "p99": 1.0107421875} (not network or live provider latency, slow read held separately); peak sampled runtime pool active 4, waiting 0, sampled lock waiters 0, RSS 280260 KiB. Every reported sweep checked admission total ≤25; same transaction and request limits. Sampling does not prove absence of transient lock waits. Evidence: logs/load-final.json, logs/load-final-reconciliation.json, raw load-final.log, and exact script.

**Capacity disposition:** All generated and original hook backlog drained in the measured window; 2 original items and 29 durable items remain overall. 20 items remain currently due. Actual pending retries and deliberately open review cases must remain visible and be resolved only by authoritative evidence. Continue on a representative host using the same full 10,000 graph and actual sustained arrival distribution, open review and throttling; let the genuine next checkpoints/cooldowns elapse rather than force them, repeat the same logged catch-up protocol and include per-rail provider limits. These synthetic local results do not prove an operational SLO, real provider throughput, physical restore or all host permissions.

### Final disposition and remaining owners

**Slice 3 exit stays OPEN / BLOCKED pending independent correction review.** E1 live refusal, scheduling, independent invoice and scope/attempt regressions corrected; dense discovery query fault reproduced and corrected; E2 requires authorized host/billing/schema linkage decision and positive installed cardless two-actual-attempt proof, not a relaxed security condition. Operations owner: representative host capacity, remaining retry/case handling, physical restore and Redis qualification if enabled. Coordinator: exact-candidate official Docker PG16 gate in a working authorized CI environment and independent sign-off. Provider/host owners: separately authorized qualification of the remaining PRV/ECO and actual rail/account capabilities. No publish, merge, deploy, new remote ref, tracker mutation, credential request or Group 25 implementation. Historical report and all earlier evidence above remain part of the same review. No self-approval.

---

## 24 December 2026 · Task 034 Slice 3 Exit Correction 02

**Status: OPEN / BLOCKED pending independent review, E2 owner decision and official Docker PostgreSQL gate.** This focused correction retains the prior report byte-for-byte and does not alter the preceding audit dispositions. Frozen main remains `456fe0dd3055141ea8f9147ff21f8f374ed11378` (tree `3aeb202d64333069d9c11f92919bbe4fc3d317a2`); previous reviewed candidate `5c9c84d4bcc2bc517fa257f5eee9b1f85d34e132` (tree `7d2e985967c48f80b1a5c2f7154db792d175ad32`). The supplied checksums, packs, bundle prerequisites, patches, staged prior tree, and strict fsck were verified. Read-only GitHub check matched main and found no open competing PR or correction-02 branch. No remote writes.

### E1b — absent optional transport before a provider read

On the exact restored candidate, both supplied `recheck/absent.test.ts` checks independently failed on isolated native PostgreSQL 16.16. In a valid active due subscription with no reader, attempts 0 → 1; in a pending immediate cancellation with lookup but no cancellation verifier, attempts 1 → 2. No provider read occurred, the overdue checkpoint was replaced with a future checkpoint, and the class incorrectly reported processed=1, deferred=0, unavailable. Both failures and the initial permanent tests' failing logs are included separately in the handoff evidence.

The installed callbacks now start in unsent admission state. Missing reader, missing original remote identity, or missing cancellation verifier is unavailable capability, not an attempted provider read. The existing `read` admission function clears that state immediately before invoking qualified transport; real rate limiting or actual transport failure still spends its attempt. Domain recovery preserves the unsent classification on a pre-dispatch exception or skipped invocation, retaining the original due time, error and attempts while the claimed generation and last-admitted rotation advance. Existing domain lease checks deny old release/completion; no network while transaction locks are held. The already-bounded sweep stops admitting the class after deferral, preserving cross-class progress. A valid unbound cardless trial is not provider-eligible even with an obsolete provider checkpoint; local expiry remains discoverable and executes normally. Unexpected absent identity on otherwise eligible rows remains unavailable, not healthy and not a fabricated read.

Permanent regressions appended to `slice3-exit-recovery.test.ts`:
- E1b absent reader: overdue/error retained, one deferred and unavailable, zero transport invocation, active-age preservation, actual stale lease denied, no poll for valid unbound cardless trial; its expiry still executes locally; restarting with restored transport performs one qualified original-account read and one receipt.
- E1b absent cancellation verifier: prior lost send remains a pending command, due/error and attempts retained, generation advanced, actual prior stale reservation cannot complete or clear it, no verification invoked, independent bound resource progresses and real 429 consumes one attempt; restart restores verifier and completes with the original binding/credential, no cancellation resend.

Both original supplied probes and the two new regressions passed on native PostgreSQL 16.16. Existing real 429, transport exception, missing credential, deadline, independent signed invoice, historical checkpoint, replay and fencing controls remain. No new public APIs, schema, manifests, lockfiles, provider contracts, CI, or unrelated edits. Dense discovery remains byte-identical to Correction 01.

**Verification and limits.** Node 24.24.0, pnpm 11.25.0. Source-identical pre-commit runs: frozen install, build, lint/typecheck, architecture, publint, ATTW (after isolated npm cache correction), 648 unit and 16 contract tests passed. Initial ATTW environment failure is separately preserved; no manifest changes. Official `pnpm test:integration` invoked but blocked by Testcontainers: "Could not find a working container runtime strategy." No Docker or Redis binary was available. In the separate disposable native PostgreSQL 16.16 checkout, all 39 tracked integration files ran in six shards: 613 passed, 3 optional BullMQ tests skipped. All 14 private control files (26 tests, including all 17 prior independent controls, both busy cases, both absent cases, both projection-corrected files and the existing composition control) passed. Neither the native-only launcher nor the private probes are submitted in Git. See the handoff evidence for exact final revision gate logs, all independent controls and the separately measured benchmark. The final exact-candidate 10,000-original workload and ledger are kept in the returned HANDOFF.md and raw evidence, outside Git so the candidate tree itself remains fixed during measurement. No production SLO claim.

**Control trace.** E1b recovery and fencing: F05/F08/F09/F10/F16/F19/F30, T16/T18–T23/T25/T26. Preserve prior F/T/PRV/ECO trace, E1–E2 and C1–C7 regressions, scope isolation, and F33 dense discovery. No new live-provider evidence or production capacity/restore claim.

### E2 — owner decision remains open, denial retained

The prior negative fixture remains intact. Ordinary checkout refuses subscription mode and billing binding cannot lawfully prebind an otherwise unbound trial. No fabricated attempt or invoice-derived authority.

Proposed separately authorized migration/contract: immutable pre-dispatch conversion-trial link on the existing scoped attempt (or equivalent insert-only attempt-keyed relation), backed by trial claim/customer scope and the original verified merchant, API credential, exact approved order/revision/session, original remote customer, plan and immutable attempt/reference. Reuse current checkout locking, one-open-attempt-per-order, terms hashing and payment preparation, original-route/credential admission and dispatch fences. Commit the authorized intent before provider I/O. Resolve signed hints only via exact qualified original attempt/session/capture relationship, never from invoice metadata alone; reject cross-scope, mismatch and ambiguity. Recheck locks and generation at settlement, then invoke existing trial conversion/settlement authority: a single receipt/coverage winner, competing verified capture recognized as surplus and assigned to an adjustment case, idempotent replay with no duplicate send or grant. The migration, authorization/checkout/provider contract and routing boundary need billing/host/schema owner approval. See separate `evidence/E2-OWNER-DESIGN.md` for decision-ready acceptance and design. Until two real authorized synthetic attempts traverse installed recovery, one winner and one assigned losing capture are demonstrated, E2 remains open. Direct-domain and installed prebound positives are not proof of the unbound route.

**Do not close Slice 3 exit or start Group 25.** Independent review of the final patch/bundle and raw evidence, official Docker PG16 gate in an appropriate environment, representative host/load and operation/restore evidence, and the E2 owning decision remain mandatory. No publish, push, merge, deploy, new remote ref, tracker edit, credential request or independent self-approval.

---

## 25 December 2026 · Task 034 Slice 3 Exit Correction 03

**Status: OPEN / BLOCKED pending independent review, E2 owner decision and official Docker PostgreSQL gate.** This dated section preserves all preceding text and historical evidence. Frozen main is `456fe0dd3055141ea8f9147ff21f8f374ed11378` (tree `3aeb202d64333069d9c11f92919bbe4fc3d317a2`); Correction 02 was `f58215ce9b629dde1d9f541028be80c7332bdc22` (tree `0eb1eff429516ea8197625c25b1fe53e57b748dc`). Both input manifests, previous bundle/patch and tree identities passed; read-only GitHub comparison reported main identical to frozen base.

### E1c — missing-date diagnosis is not recovered work

The supplied four independent checks were run unchanged before any edit using isolated native PostgreSQL 16.16 and restricted application/cleanup roles. Two passed; the missing-date and partial-interval checks failed. The already diagnosed absent-reader row reported 24 then 25 false heals, advanced generation to 49, and reset the ten-minute overdue checkpoint. The partial-interval row outranked an unrelated due cardless trial despite being unable to perform its purported expiry. No transport, attempts, payment or purchase receipt resulted.

- A local missing-date diagnosis now records the marker once, initializes only an absent deadline from the existing discovery fallback (capped by database time), and retains any existing checkpoint byte-for-byte and error, notably a provider cooldown. A repeat does not write these fields. Diagnosis is not a payment, a verified provider fact, or a healed row. A first diagnosis with no due read is recorded as pending, and an unsent claim defers without spending a provider attempt; the existing fence and last-admitted rotation remain.
- An elapsed end alone is insufficient to make trial expiry, nonrenewing paid expiry or grace expiry actionable: discovery requires a complete ordered interval. First-time malformed interval diagnosis is separately visible in the normal discovery lanes; cancellation, revocation and receipt-backed available promotion retain urgent local eligibility. The original checkpoint remains the provider backlog age, not the time of the last check. No change to the runner, 25-admission quota, transport or provider contracts.
- The unchanged four reviewer checks passed again on final source (two old passing controls, two corrected assertions). With an absent reader and ten-minute overdue diagnosed subscription, each sweep reported zero processed/healed, one deferred, unavailable, zero reads, no attempt spent, increasing overdue age and a single generation advance. With partial coverage, the due cardless peer expired in sweep one; the malformed subscription remained outstanding and unhealed.
- Five permanent E1c regression cases cover first diagnosis and repeated diagnosis (including exact stored deadline, missing-date access denial, restarted worker, stale owner denial, eventual qualified read and one receipt), incomplete nonrenewing and auto-renewing paid intervals with an unrelated due local trial, and first diagnosis during a real cooldown followed by a genuine provider 429. All five passed alongside the four private probes. Existing E1, E1b, E2 safe denial and other controls remain unmodified.

Control trace: F05/F08/F09/F10/F16/F19/F30; T18–T23/T25/T26. The entitlement evaluator remains fail-closed on incomplete dates. The entitlement read's separate repair-scheduling path was not modified; this correction concerns recovery discovery and boundary processing, not all caller-side repair scheduling. No schema, public SDK, checkout, settlement, shared quota, provider or CI changes. The date diagnosis marker is internal to the subscription domain.

### Verification handoff and remaining owners

Node 24.24.0; pnpm 11.25.0. Writer evidence for the current exact source, frozen install, workspace build/lint/architecture/packaging, unit, contracts, official integration, separate native PostgreSQL suites, all prior private controls and the supplemental 10,000-original 600-second workload is in the returned review ZIP (`HANDOFF.md` and `evidence/`). Only native test launcher and private test sources are different in the disposable test copy; neither is committed. The workload uses the prior unchanged synthetic fixture, 15-second primary arrival cadence, 600-second wall window, unchanged quota and a separate extended sweep ceiling; report observed counts, not a production service-level claim. Docker was not installed here; no official container pass is asserted. No live-provider capability, physical durability, production capacity, or independent sign-off claim.

E2 remains separately owned; the two approved but unbound trial sessions must deny before any attempt is fabricated. The immutable trial-to-attempt authority design in `evidence/E2-OWNER-DESIGN.md` is unchanged, not implemented or approved here. The coordinator owns independent verification of the portable bundle, full and incremental patches, and official Docker PG16 gate. Operations owns representative host capacity, restore and Redis qualification if enabled; provider/host owners retain actual rail, permissions and E2 obligations. Do not publish, push, merge, deploy, edit tracker or open Group 25.

---

## 25 December 2026 · Task 034 Slice 3 Exit Correction 04

**Status: OPEN / BLOCKED pending independent review, E2 owner decision and official Docker PostgreSQL gate.** Correction 03's E1c fix was independently confirmed. This incremental correction addresses E1d only; all preceding report text and historical audit dispositions are preserved. Frozen main and sole parent remains `456fe0dd3055141ea8f9147ff21f8f374ed11378` (tree `3aeb202d64333069d9c11f92919bbe4fc3d317a2`), previous head `18bad4c4c8229283cfaee37006a4dfd935a2e376` (tree `65cd1d2e6c47876e8bdd1fd924edd814601a9298`). Both supplied manifests and the prior bundle/patch verified; read-only GitHub comparison reported main unchanged.

### E1d — access checks must not accelerate recovery

On the exact prior source, the two supplied private fixture files ran on disposable native PostgreSQL 16.16 with restricted runtime and cleanup roles. The two no-entitlement-read controls passed; the three check/list scenarios failed. Missing paid dates already marked for recovery caused `check` or `list` to replace the scheduled five-minute retry (real simulated one-second 429) or the 24-hour post-72h verification follow-up with database decision time and replace `rate_limited` / `verification_required` with `missing_dates`. Following the normal transport admission gap and restart, the worker made a second premature read; in the escalation case it appended a second review audit. No new payment, receipt, access grant or live provider activity resulted. No provider minimum-gap bypass was demonstrated.

A first missing-date discovery on a clean subscription may still advance an ordinary coverage boundary; an existing failure category, renewal repair marker or lease distinguishes already-diagnosed/owned work. Entitlement resolution now leaves existing recovery deadlines, errors and lease/attempt/generation metadata untouched. If genuinely unscheduled, it initializes the checkpoint at the earlier existing discovery fallback or decision instant (without replacing a non-null error). An earlier explicit overdue checkpoint is preserved in SQL at full PostgreSQL timestamp precision. The local access decision and serializable snapshot/customer locking are unchanged; malformed intervals continue to deny access. No provider or financial effect is inferred from incomplete evidence.

- All five exact unchanged private probes passed after the fix: the three affected scenarios retain the original checkpoint, failure category, attempts and generation, with one qualified provider read rather than two; the escalated scenario retains exactly one review audit.
- Five permanent focused cases cover first discovery with an ordinary future paid or trial boundary, null/overdue timestamps (including microseconds), error/lease preservation, repeated check and list, actual simulated 429 and 72h escalation through restart. The two installed tests prove no extra read or review audit before due, and one legitimate read when a controlled synthetic checkpoint becomes due after the real transport gap. No sends, payments, receipts, deliveries or grants from entitlement checks.
- E1c boundary diagnosis, due age and peer progress; E1/E1b transport fences and cancellation; E2 safe denial; lifecycle, recovery, runner, quota, schema, settlement and public SDK remain unchanged. No E2 implementation.

Control trace: RFC-001 F08/F09/F10, RFC-004 F19 and F30 health reporting; T20/T21 and earlier F/T/PRV/ECO trace. Node 24.24.0, pnpm 11.25.0. Exact-candidate frozen install, build, lint, architecture, packaging, unit/contracts, official Testcontainers attempt, native full suite and 30 prior controls are separately documented in the private return ZIP's HANDOFF.md and evidence. Docker availability is recorded separately; native PostgreSQL uses a disposable test-only launcher with fsync disabled, not submitted in Git. Correction 03's 600-second workload evidence is retained and explicitly attributed to its prior revision; it is not new capacity or live-provider proof for Correction 04.

E2 remains separately owned: require a trusted immutable pre-dispatch trial-to-authorized-attempt link and original merchant/customer and terms, two authorized attempts through installed recovery, one winning receipt, one assigned losing capture and stable replay; do not infer authority from invoice metadata. The unchanged E2 design is included for owner review. Coordinator owns independent correction verification and the official Docker PG16 gate. Operations/provider/host owners retain representative capacity, restored service, physical restore/Redis and authorized rail obligations. Do not publish, push, merge, deploy, edit tracker, or start Group 25.
