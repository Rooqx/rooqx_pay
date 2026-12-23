# Slice 3 engineering verification · Task 034 / RQXP-3J · Correction 02

**23 December 2026 — candidate for independent review; exit BLOCKED, not an approval.**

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
