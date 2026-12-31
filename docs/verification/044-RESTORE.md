# Task 044 — privacy and restore rehearsal

## Gate and authority boundary

This is a disposable PostgreSQL 16 drill, not a restoration utility for an actual installation, and not a certification. The operator runner accepts no database, customer, credential or backup arguments. It rejects DSN / libpq target environment variables before creating its evidence directory. Test code starts its own official PostgreSQL container with generated credentials, checks loopback, checks the actual server version, and uses a generated private SQLite directory. There is no fallback to external services or native mocks. The journal is a distinct PostgreSQL database excluded from the source dump with a dedicated CONNECT / SELECT / INSERT identity; the provider and recipient are independent SQLite records outside both databases. This simulates independently retained authority on a single disposable host, not geographic backup isolation.

The owner creates the three private databases and restricted roles. Runtime, credential worker, cleanup and operator connections use actual restricted login roles. The runtime cannot access the privacy journal, change readiness or create schema objects. Source migrations use the trusted installation migration boundary, not ad hoc application DDL. The fixture uses the installed privacy orchestrator and public domain owners for financial changes, not direct inserts/updates of payments, grant, receipt, refund or settlement rows. The only privileged restore mutation is explicitly replacing the **restored** readiness epoch with false/null before granting destination connections; the source is fenced first and never reopened. The outer operator owns the endpoint fence; the library alone cannot fence arbitrary old hosts.

## Reproduce

From an independent restored Task 044 checkout, Node 24, pinned pnpm 11.25.0, available Docker CLI/daemon, verified official postgres:16 image and frozen dependencies:

```sh
export RQXP044_EVIDENCE=/absolute/new/private/evidence
export RQXP044_STORE=/absolute/private/pnpm-store
bash tests/restore-rehearsal/run.sh
```

Default install is frozen offline. Only if the owner separately authorizes free downloads, set `RQXP044_ONLINE_INSTALL=1` to populate the private store. The caller must verify Docker loopback before using any host override; this runner does not alter container network or skip registry validation. All gate commands, timestamps, logs and exit codes are separate. Failure prevents an overall success result. The independent offline tests are `node --test tests/restore-rehearsal/*.test.mjs` and establish guard/authority behavior only.

The focused suite includes two isolated restore scenarios (ordinary and interrupted/reopened), plus a separate injected interruption after an actual consistent dump, testing cleanup that must not swallow the injected exception. The runner repeats this complete suite twice, then invokes the unchanged full official integration command. Baseline 920 passed, four historical skips; expected **923 + 4** if all three added tests pass, not a claim about execution. Existing tests are untouched.

## Predeclared drill objectives (not production SLOs)

| Item | Goal and owner |
|---|---|
| Seed / dataset | Fixed scenario seed label rqxp044-fixed-scenario-v1; random opaque identifiers and secret bytes intentionally independent on each run. One isolated project, two test subjects, one live-mode negative-control subject; two orders; one pre-backup purchase and one post-backup provider success, one partial refund. |
| Recovery point | <=120 seconds backup age at simulated outage; capture and refund proof retained independently. RPO is the physical snapshot gap, not the amount of lost money. |
| Recovery time | <=180 seconds restore-to-verified with all output paused until class checks; actual times in sanitized test logs. |
| Alert lead | Designated drill incident lead: page immediately for unauthorized sends, failed duplicate check, identity mismatch or incomplete journal/key; alert on confirmed-but-unfulfilled age >5 min and two missed sweeps. |
| Rollback | Keep scope fenced on unknown, conflict, timeout, missing credentials or failed cleanup. Preserve original store and evidence; do not rollback by modifying money or reissuing an unknown command. |
| Escalation | Incident lead → DB operator (snapshot/lease) + credential owner (revocation/key) + privacy lead (holds/suppression) + merchant fulfillment owner (receipt review) + finance reviewer (amounts), then independent release coordinator. |

## Intended execution and acceptance map

| ID | Executable assertion / measurable record | Limit |
|---|---|---|
| T30 access/correct | Real installed rights service; allowlisted facts, corrected encrypted contact, other-customer/live access denial; appended financial correction and pre-existing audit IDs retained. | Contact ciphertext synthetic; no real personal data. |
| T30 hold/erase/release | Hold survives snapshot; independent approved suppression prevents readiness while held. Verified lawful release, scrub after restoration, no subsequent correction; unrelated mode remains intact. | Host owns actual lawful hold decisions and recipient inventory. |
| T30 epoch/control | Reject missing journal, copied old nonce and pre-ready or closed-source access. Reapply independently authorized API/signing versions and revocations using vault owners; old key/nonce denied, unknown key denied, stale admin cookie rejected. | Credential evidence and master authority are synthetic and non-deployable. Session epoch tested at owner boundary, not a real external host. |
| T32 backup / fence | pg_dump custom format after real source transactions, pg_restore --exit-on-error --single-transaction to fresh DB; source role connection revoked after closing clients; destination fenced before role access. Post-backup provider facts retained. | Consistent logical snapshot, not WAL PITR/geographic failover. |
| T32 compare/recover | No direct financial writes; verify signed independent evidence against admission, then replay original checkout and refund evidence through settlement/refund owners. Old lease expiry observed using real database clock; stale claim denied. | The HMAC test provider grants a local normalized fact, not a real provider qualification or replacement for provider-specific adapter suites. |
| T32 class gate | Keep outbound hook polling paused while restoring privacy, revocations, verification, money and receipt comparison; reject altered/missing/wrong-scope evidence. Old receipt replay has stable original identity; new missing capture yields its own receipt. | Intake backlog is provider-side durable buffering in this drill, not an end-to-end webhook router failover. |
| T32 invariants | Exact integer USD capture 350/refund 25, 2 captures, 2 receipts, 2 grants, 2 fulfillment effects, 3 hook effects, zero pending/dead-letter after recipient release. Dedup on independent recipient identity; no repeat provider sends or unmanaged fetch. | Not proof of production delivery or real money. |
| Faults | Interrupted restore after current-hold import leaves readiness false; reconstruct orchestrator and independent authority. Deliberate post-dump failure independently checks cleanup. | No SIGKILL/host loss; operator must discard actual stale infrastructure separately. |
| Cleanup | Explicit before-stop session count, actual container and associated volume absence, private directory removed; close all owned clients and zero transient master bytes. | The real test must be executed; offline unit checks do not qualify cleanup. |
| Measurements | Real elapsed dump and restore, backup age at outage, scoped totals, unresolved hook count and recovery duration emitted as JSON. | Fixture dataset only; no workload/capacity or production recovery promise. |

### Reopening order and operator checkpoints

1. Fence old writers, ordinary checkout/credential sends and all recipient dispatch. Verify the correct installation, snapshot identity and independent current hold/suppression ledger. If journal unreachable or any held suppression remains, stop readiness.
2. Confirm restored key material and current revocations independently. Reapply changes through credential owner operations; never fall back to an old password or signing version. Issue new session epoch, deny copied old sessions.
3. Compare admitted original reference, account, currency, amount and external identity with verified provider evidence. Buffer/retry intake while fenced. No automatic send in this drill. Unknown remote identity is not permission to invent a charge or issue a second request.
4. Reconcile via domain code, compare totals and immutable original receipt identity. Reconstruct only effects known missing. Do not patch historical rows or treat altered signed input as evidence. A snapshot that predates an already emitted original receipt can generate a different receipt UUID when settled again. The independent recipient rejects conflicting receipt identity for that order; keep unresolved effects in review. This drill only automatically replays known unchanged original receipts and recovers a capture not previously delivered. A complete independent reconciliation procedure for pre-backup-loss recipient identities is a production qualification dependency.
5. Reopen recipient dispatch only after authoritative comparison. A matching independently persisted recipient key is idempotent; conflicting receipt or delivery identity fails without another effect. Then compare counts, backlog and alert time; keep any uncertain branch paused.
6. Stop owned connections, discard private dump and authority stores, remove only the fixture container/its volumes. Verify actual absence. Never globally prune Docker or use a real snapshot.

## Data flow and deployment review schedule

The merchant owns purpose and customer rights; trusted host operates journal, recovery, encrypted temporary copies and application roles; provider sees minimally scoped references and receives checkout data only under approved real integration. Operator evidence contains opaque IDs, aggregate counts, durations and status codes only. Backup retention, subprocessors/regions, tax retention, legal basis, breach/notice deadlines and actual key custody need qualified owner and jurisdiction review. The independent journal contains suppression approval, scope/subject/request identity and protected inventory references; it is not an unrestricted raw customer export. The rehearsal retains payments/refunds/receipts/grants/audit and scrubs eligible contact fields; it does not claim all processor copies have been erased.

| Screen (PRIVACY M01–M21) | Purpose / recipient and drill controls | Accountable reviewer / unresolved launch decision |
|---|---|---|
| M01 card | Checkout and provider hosted capture; no card data in backup artifacts | Merchant/acquirer: actual PCI scope and script eligibility |
| M02 EEA | Rights and suppression; restricted operator/export recipient; preserve holds | Controller/DPO: legal bases, retention, rights exceptions and transfers |
| M03 EEA payment | Original provider evidence; no post-restore repeated sends | Merchant/provider: SCA applicability and recurring exemption |
| M04 EU tax | Exact immutable currency/receipt/refund values | Seller/tax adviser: tax evidence and retention/OSS |
| M05 UK | Backup/journal operator, recipients and restore suppression | Controller: UK transfers mechanism and storage locations |
| M06 Nigeria | Scoped rights requests, held erasure, release and suppressed links | Controller: NDPA applicability, registration, notification and overseas recipients |
| M07 Ghana | Correct contact/recipient reference inventory | Controller: registration and processor communications |
| M08 Kenya | Least privilege protection and protected export | Controller/counsel: destinations and transfer safeguards |
| M09 South Africa | Source credentials revoked, signing epoch and recipient fence | Responsible party: compromise escalation and notice policy |
| M10 US California | Access, correction, deletion and lawful holds | Covered business: threshold, sharing/opt-out and states served |
| M11 US subscription | Immutable receipt and revocation controls only | Merchant: recurring terms/disclosures/consent; no subscription legal claim |
| M12 Canada | Minimization, scoped export/correct/delete | Organization: federal/provincial scope and authorized access owner |
| M13 Brazil | Independent journal/backup protection | Controller: cross-border recipient mechanism and contractual safeguard |
| M14 India | Rights and grievance evidence, provider credential fencing | Data fiduciary/processor: commencement, notices, localization/recurring constraints |
| M15 Singapore | Retention hold/release, suppressed restored records | Organization: retention period, cross-border and breach obligations |
| M16 Japan | Protected export and backup access | Business operator: overseas disclosure and applicable exceptions |
| M17 China | Fixture local-only operation, no actual outbound transfers | Local operator/counsel: data type, transfer route, localization |
| M18 UAE | Fixture private stored data/role boundaries | Local operator: federal/sector/free-zone scope and locations |
| M19 Australia | Correction and suppression after restore | Organization: overseas disclosures and retention/de-identification |
| M20 regulated institution | Isolated restore, measured recovery, fail closed and incident escalation | Institution/operator: resilience, suppliers, exit and actual ICT qualification |
| M21 financial perimeter | Synthetic provider proof, no custody/payouts/real sends | Merchant/provider/counsel: AML, licensing, sanctions and actual flow |

Every screen remains **UNASSESSED** for production: no territory was selected and no current legal applicability is represented. Use the primary reference in `docs/PRIVACY.md` and a competent reviewer at the actual launch date. This mapping is engineering input, not legal advice or certification.

## Local verification status

The independent writer environment has Node v24.24.0 and pnpm 11.25.0; Docker daemon/CLI and native PG16 are absent. Frozen offline installation initially failed supply-chain metadata resolution for @andrewbranch/untar.js; no validation bypass or unapproved network downloads. Local offline policy and independent journal tests are executed with Node's built-in test runner; official PostgreSQL and repository package gates remain blocked until actual authorized runtime validation. See the review evidence for actual exit codes. The implementation must be independently typechecked and run before approval. No production qualification or self-approval.

## Correction 01 — strengthened evidence

The previous callback used a vacuous every() check. Both clean and interrupted database scenarios now assert a nonempty, exact payment projection using a fixed expected payment ID, integer decimal string, currency and statuses. The independent negative-control test fails against the original validator for an empty result and also rejects an extra/wrong customer, changed amount, unsafe numeric encoding, currency, status and private field. The actual fixture creates a separate customer payment and a live-labelled pending synthetic row, but never admits the latter to the independent provider. All comparison failures use static error messages; logs omit IDs and payloads.

A failed handoff persists the original request and nonempty facts before pg_dump. At the restored endpoint, an active actor starts the pending request, pauses at the verified requester boundary, then resumes after a new restore epoch commits. A second stale attempt against that same live endpoint is denied. The source close is transport-fence evidence only. No stale callback may run. The current actor retries the exact saved approval after the refund; its projection retains the original refund status. Successful handoff clears facts, and replay cannot retrigger delivery. A different approval sees the updated legitimate refund status.

The source fixture includes one expired eligible diagnostic, one expired held diagnostic, one unexpired diagnostic and one other-mode expired diagnostic. The restored fixture exercises the actual installed cleanup procedure using the restricted cleanup role and a new repair:sweep generation. Direct DELETE and the stale epoch are denied. The actual first two PostgreSQL runs found a third due row: the old admin session is revoked by the legitimate version-2 admin secret rotation. The due identity crosswalk now proves both expired diagnostics and the revoked session. Backlog falls from three to one; exactly the eligible diagnostic and the revoked old session are removed. A newly issued current session, the held row/hold, unexpired and other-mode records survive. The original audit IDs and financial graph remain unchanged through cleanup. This is synthetic fixture retention, not a legal retention waiver.

The rehearsal compares the original payment/attempt/order/revision/customer/account IDs, receipt/grant/hook identities and refund reference with the snapshot and the final graph in memory. Independent authority capture IDs and amounts must match the final payment; every recipient fulfillment and delivery is checked against the final exact key and payload without creating a new effect. The known missing-receipt-identity limitation remains fenced, with separate negative controls (do not reopen an ambiguous prior effect). Pre-release hook backlog is exactly two, all provider/recipient authority counts are unchanged during the fence, and all actual delivery happens only after scope, privacy, key, provider, receipt and recovery comparisons. The final measurements enforce the predeclared RPO/RTO drill targets. The scenario dataset now also has one live-labelled pending payment (no provider admission) and four diagnostics; test-scope financial totals remain 350 USD minor captured / 25 refunded.

Run the exact final candidate with `tests/restore-rehearsal/run.sh`, then its unchanged official integration suite; three added PG16 tests remain the expected delta (923 passing + four expected skips if verified). Node's offline tests are distinct evidence, and the real PostgreSQL rehearsal cannot be inferred from them. Retain the actual failure and keep scope fenced if any comparison or cleanup fails. No production release or restoration approval is implied.
