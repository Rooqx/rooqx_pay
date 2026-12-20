# Slice 1 exit — Correction 01 verification candidate

20 December 2026, Africa/Lagos. **Independent review required. Slice 1 remains
open; Group 12 / Task 016 remains on hold. No approval or waiver is granted.**

This is the current correction record and T01–T09 matrix. The submitted exit
report and Task 015 history are preserved verbatim below as earlier evidence.
Their failed runs stand; their older status tables are not this candidate's
current results. Historical control/provider ratings and Slice 0 report are
unchanged.

## Scope and provenance

Reviewed parent: `7dceb2504e9963ac30d65638cb57d04a4f86a348`, tree
`0be4d14eb2283e11c29bad1b91fa7477fd7ad674`. Cumulative merged base:
`03a488d9b0a13fc8afdfa3ccc8ca7690076c11fe`, tree
`965d74ee5222a87998c5789a00c23a57f3d8a518`. Both supplied manifests, restoration
objects, clean parent worktree, diff checks and strict fsck passed before editing.
The correction is one local child on `review/slice-1-exit`; its final head/tree
and both patch digests/application proofs are in HANDOFF.md and
`evidence/provenance.json`. This report is committed before final official gates;
`evidence/final-gates.json` binds every command to that exact clean final commit.

Correction paths are limited to settlement.test.ts, credit-lots.test.ts, one
small shared test-only pool-cleanup.ts, and this report. Existing financial test
bodies/assertions and concurrency are byte-preserved. Production, migrations,
shared PostgreSQL launcher, T02/T08 fixtures, dependencies, CI, exports, tracker
and historical report text are unchanged. No remote write, provider call,
publication, merge, deployment, Group 12 work or self-approval occurred.

Read START.md and INDEPENDENT-REVIEW.md; AGENTS.md; implementation workflow;
testing, debugging, TDD, incremental and review guidance; the current report and
acceptance criteria. The review's C1 is a test-resource defect, not evidence of a
production financial defect.

## C1 — observed shutdown window and correction

The locked pg-pool removes a client from its internal array before client.end's
callback emits `remove`. Its `end()` promise can therefore resolve while network
shutdown callbacks are still pending. Both original suites stopped PostgreSQL
immediately afterward; historical runs recorded uncaught 57P01 termination errors.

Before changing the candidate, a disposable copy attached connect/remove counters
before each pool's first checkout. Immediately after pool.end, settlement had
**32 of 32** removals outstanding and credit-lots had **31 of 32**. The diagnostic
assertion requiring zero failed in each suite (exit 1; all 59 original test
assertions passed). Its finally block drained actual removals to zero before
server stop, retaining the intentional failures without manufacturing more
termination errors. See red-shutdown-window.log and reproduce-window.py.

The shared helper now observes each pool from first checkout and retains a set
of clients whose real remove callback has not yet fired. Earlier removals are
already accounted for. Teardown attempts wrapper close, pool.end, actual client
removal, tracker disposal and harness stop, in order. Each awaited phase has a
five-second bound; a leaked checkout cannot hang teardown indefinitely. Missing
handles from partial setup are allowed. Every cleanup error is propagated in an
AggregateError after the remaining acquired resources are attempted. Timers are
cleared and only the helper's own listeners are detached. Counts are logged
without serializing pg clients or connection data. There is no blanket error
handler, ignored 57P01, fixed sleep, weakened assertion or timing retry.

Eight deterministic lifecycle regressions in the owned credit suite prove:

- Delayed removal holds server stop until the event arrives.
- One and all removals completed before pool.end are correctly counted.
- A leaked checkout bounds both pool.end and removal wait, clears timers and
  listeners, and still attempts harness stop while propagating both timeouts.
- Wrapper, pool and harness failures all propagate; no later cleanup is skipped.
- Failure before harness, after harness, and after pool acquisition cleans up
  exactly the resources that exist.

Lifecycle scheduling uses controlled EventEmitters and Vitest fake timers; it
makes no simulated SQL/financial claim. Original financial assertions and the
real connect/remove accounting run on PostgreSQL 16.16. In both complete runs,
each owned suite opened 32 clients, still had pending removals after pool.end,
and reached **32 removed / zero outstanding before PostgreSQL stop**.

## Current execution evidence

Node 24.24.0; pnpm 11.25.0. Native PG16.16 package and digest are unchanged from
the reviewed submission. The original documented adapter changes only
startPostgres in a disposable copy. All 83 other source/test TypeScript files
match the final executable candidate bytes; no binary or launcher change is
committed. Native runs precede the documentation-only commit; no executable
bytes changed between those runs and the final official gates.

| Run | Exit and outcome | Interpretation |
| --- | --- | --- |
| red-shutdown-window.log | 1; 59 original tests pass, 2 intentional teardown assertions fail | Reproduces C1 in both suites before correction. |
| green-cleanup-initial.log | 0; first 2 lifecycle cases pass, 10 unrelated tests filtered | Incremental helper check only. |
| green-suites-01.log | 0; 67 tests in 2 files, no unhandled errors | First complete corrected settlement/credit run, including all 8 lifecycle cases. |
| native-suites-02.log | 0; 67 tests in 2 files, no unhandled errors | Planned repeat of both owned suites. |
| native-full-01.log | 0; 209 tests in 12 files, no unhandled errors | First complete corrected PG16 run. |
| native-full-02.log | 0; 209 tests in 12 files, no unhandled errors | Second planned complete corrected PG16 run. |

Both full runs execute the prior 201 assertions plus 8 cleanup regressions.
No other affected suite or new failure was observed in these runs. These are two
planned runs, not conditional retries until success. All outcomes, commands and
UTC times are in native-runs.json/development-runs.json. Preflight build, ESLint
and TypeScript checks also passed.

All nine required gates are run individually and sequentially on the exact final
committed revision, with optional telemetry disabled. Raw logs and actual exit
codes are authoritative; they are recorded in final-gates.json after this report
is committed.

| Required command | Final-commit result | Scope |
| --- | --- | --- |
| pnpm install --frozen-lockfile | Pass, exit 0 | Unchanged lockfile/dependencies. |
| pnpm build | Pass, exit 0 | Six workspaces. |
| pnpm lint | Pass, exit 0 | ESLint, workspace types, source guards. |
| pnpm architecture | Pass, exit 0 | Dependency rules, source guards, 34 fixture probes. |
| pnpm publint | Pass, exit 0 | Four publishable packages. |
| pnpm attw | Pass, exit 0 | Four packages, Node16 profile. |
| pnpm test:unit | Pass, exit 0 | 220 tests / 18 files. |
| pnpm test:contracts | Pass, exit 0 | One offline contract. |
| pnpm test:integration | BLOCKED, exit 1 | No working container runtime; 209 tests skipped after setup failures. |

Native PG16 is supplemental, not a waiver of the official Testcontainers gate.
The supplied hosted main CI evidence is for merged base 03a488d, with 195 tests;
it predates the 6 exit tests and these 8 cleanup cases. It does not prove this
candidate passed hosted CI. The writer's earlier 4 settlement 57P01 errors and
the reviewer's 2 credit-lots 57P01 errors remain preserved failures in the archive.
The scoped correction and two clean native runs do not erase those observations.

## Current T01–T09 matrix

All rows below describe executed **supplemental native PG16** behavior, not final
schema/trigger approval, official-container success, live provider evidence or
Slice 1 sign-off. Both full logs execute the complete current integration suite.

| Scenario | Specific current evidence | Limits and remaining owner |
| --- | --- | --- |
| T01 | settlement.test.ts: 100 starts over two revisions yield one dispatch and 99 pending results; stale/expired owners cannot replace current state. 49 tests pass in both focused repeats and both full runs; removal count is zero before server stop. | Slice 2/browser owners retain real tabs, provider initialization/redirect evidence. CI/reviewer must run official PG16 and issue disposition. |
| T02 | Unchanged credit-exit.test.ts: four SIGKILL vectors, grant/spend before and after real COMMIT, monotonic reclaim/stale fences, cleanup cache eviction, stable resource/outcome/group. One +8 or -3/-5 group; lots reconcile. Both full runs pass. | Deadlines advanced in privileged fixture SQL; no 48-hour wall-clock or machine power-cut claim. Official PG16 and independent review remain. |
| T03 | refund-reservations.test.ts: two 60 reservations under an observed payment barrier preserve the 100 limit; prior 60 confirmation plus 40 reservation, unknown replies, lease/cache/stale/correction regressions. All 34 cases pass in both full runs. | Provider sends/verification, rail-specific lost replies/imports and later adjustment workflow retain Slice 2/3 owners. |
| T04 | credit-lots.test.ts: 100 ten-unit spends against 250 over 3 lots yield 25 successes and 75 insufficient results; groups/lots reconcile and remain nonnegative. Corrected teardown drains actual removals to zero. | SQL concurrency evidence; no public SDK/host flow claim. CI/reviewer own official run and financial disposition. |
| T05 | credit-lots.test.ts: observes a real lot-lock wait across expiry; uses post-lock time and checks spend/clawback serial behavior. Existing assertions unchanged and pass twice in full runs. Refund suite also checks lease expiry during a lot wait. | Not a long production outage. Official PG16/reviewer remain required. |
| T06 | credit-lots/refund suites: settlement-purchased lots, partial/duplicate and cumulative 33/33/34 assessment, spent/expired shortfall, opt-out, zero effect, unrelated lots and rollback assertions pass. | No provider import, delivery or reviewed adjustment/reversal workflow approval; Slice 2/3 owners remain. |
| T07 | initial-schema, initial-schema-roles and customers-vault suites: actual constraints, composite scope/owner/account/mode relations, append-only/binding guards and restricted runtime/vault/reporting/cleanup roles pass in both full runs. | Host authorization, independent tamper checkpoints and final schema/trigger sign-off remain with security/DB reviewer and later owners. |
| T08 | Unchanged vault-exit.test.ts: two tests pass twice, including worker interruption, mixed-version inventory/CAS, encrypted four-table vault backup into a fresh PG16 cluster, historical key/context checks, independent durable test-authority revocations/nonces after restore. | Production authority provisioning/protection, whole-system/PITR restore, erasure suppression and RPO/RTO are not established. Vault/deployment/recovery owners retain those obligations; official PG16/review still required. |
| T09 | initial-schema/migrations: independent concurrent installers, interrupted real DDL, advisory lock/role/catalog/checksum/grant and non-default schema assertions pass in both full runs. | Official container repetition, final schema/trigger review and release runtime matrix retain CI/DB/release owners. |

## Disposition and remaining evidence gaps

C1 is writer-reported corrected by the scoped test-only change and repeat native
evidence, pending independent correction verification. No production defect or
financial behavior change is claimed. Full source/schema/trigger disposition
and Slice 1 sign-off remain independent decisions.

- CI/reviewer: execute the exact correction head with working Testcontainers
  PostgreSQL 16; no native substitute closes the blocked official integration gate.
- Independent reviewer/DB owner: review both patch ranges, connection accounting,
  bounded failure behavior, preserved assertions, current matrix and final schema/
  trigger evidence. No writer self-approval.
- Vault/security/deployment owners: the T08 authority remains synthetic test
  infrastructure; approve and provision its real global nonce/revocation, trusted
  evidence, audit/freshness and backup/fencing model before real use.
- Later provider, delivery, browser, privacy and recovery owners retain their
  scoped obligations. No whole-system restoration, live provider or release claim
  follows from these tests. Other suites' cleanup is unchanged; future failures
  outside this assignment must be recorded and assigned without suppression.

**Stop for independent review. Do not publish, merge, deploy or begin Group 12.**

---

# Historical exit submission and Task 015 report (retained verbatim)

# Slice 1 exit review — T02 and T08 evidence

20 December 2026, Africa/Lagos. **Independent review required. Slice 1 is NOT
approved. Task 016 / Group 12 remains on hold. No waiver is granted.**

This section is the current exit-verification record. The Task 015 report below
is preserved as dated historical evidence; its gate statuses and references to
older review-archive logs are not claims about this run. Historical audit ratings
in CONTROLS.md, PROVIDERS.md and SLICE-0-VERIFICATION.md are unchanged.

## Current provenance and scope

The supplied Group 12 ZIP passed every SHA256SUMS entry. Its offline pack restored
commit `03a488d9b0a13fc8afdfa3ccc8ca7690076c11fe`, tree
`965d74ee5222a87998c5789a00c23a57f3d8a518`; strict git fsck passed. START.md was used
for integrity and restoration only. The user's explicit Slice 1 assignment
supersedes its unreleased Task 016 assignment/branch. Work is isolated on
`review/slice-1-exit`. Final head/tree, patch digest, paths and patch-application
proof are recorded in HANDOFF.md and evidence/provenance.json in this review ZIP.
There was no remote access or remote write, approval, publication, merge, provider
execution or Task 016 implementation.

Read AGENTS.md; CODE-COMMENTS.md; architecture, financial correctness, security,
testing, incremental implementation, TDD and debugging skills; implementation
routing and definition of done; RFC-001 F06/F08/F20 and schema, RFC-003 F03;
RFC-006 keyring configuration; ACCEPTANCE.md; ROADMAP.md; relevant controls;
OPERATIONS.md restoration requirements; and the existing Slice 1 report.

Only two new integration suites, private crash/authority fixtures and this report
change. All production source, existing tests, migration/grants, lockfile,
manifests, shared harness, public exports, tooling and tracker remain unchanged.
No confirmed production defect was exposed in T02/T08. No production fix is claimed.
Initial failures were test/setup defects and are retained in the evidence:
incorrect local Vitest path, prohibited Unix sockets, ambiguous SQL parameter
casts, a wrong assumption that cleanup removes its expired deadline, and a Node
strip-mode parameter property. The final tests correct those fixture issues;
no existing assertion was weakened, removed or skipped to obtain a pass.

## Current required gates

Node 24.24.0, pnpm 11.25.0. Each command was run separately and sequentially;
telemetry was disabled using process settings. Exact UTC start/end times, exit
codes and complete output are in evidence/final-gates.json and final-*.log.
The executable source/test bytes are those in the returned patch. This report and
the private fixture README were finalized after execution; no executable bytes
changed after these gates. Native equivalence hashes are recorded separately.

| Required gate | Result | Evidence scope |
| --- | --- | --- |
| pnpm install --frozen-lockfile | Pass, exit 0 | Original lockfile and dependency versions. |
| pnpm build | Pass, exit 0 | Six workspace builds. |
| pnpm lint | Pass, exit 0 | ESLint, workspace TypeScript, source guards. |
| pnpm architecture | Pass, exit 0 | Dependency rules, guards, 34 fixture checks. |
| pnpm publint | Pass, exit 0 | Four publishable packages, strict checks. |
| pnpm attw | Pass, exit 0 | Four packages, Node16 export profile. |
| pnpm test:unit | Pass, exit 0 | 220 tests in 18 files. |
| pnpm test:contracts | Pass, exit 0 | One existing offline contract. |
| pnpm test:integration | BLOCKED, exit 1 | No working container runtime. Twelve suites fail setup; 201 tests skipped, zero database assertions executed by this official attempt. |

No Docker/Podman executable or container socket is available. Testcontainers
reports `Could not find a working container runtime strategy`. The supplied
Group 11 integration note records prior main CI passing 195 PG16 tests at the
frozen base. It does not close the container gate for this new test revision.

## Supplemental real PostgreSQL 16 execution

The pinned native package `@embedded-postgres/linux-x64@16.16.0-beta.19` reports
PostgreSQL 16.16. It runs fresh clusters with fsync enabled, private temporary data
directories and dynamic loopback TCP ports. Unix sockets are disabled because the
platform prohibits creating them. Actual migrations and restricted roles are
used. No SQL, transaction, lock or privilege behavior is mocked.

Only startPostgres is adapted in a disposable copy. The candidate launcher is
unchanged. The exact reproducible adapter is evidence/native-setup.py; 82 source
and test TypeScript files were hash-compared with the candidate, excluding that
launcher, in evidence/native-source-equivalence.json. Worker loaders match as
well. No native binary or new dependency is committed or bundled.

| Run | Actual outcome | Disposition |
| --- | --- | --- |
| native-final-focused.log | Exit 0; 6 tests pass in 2 files, no unhandled errors | Current T02/T08 supplemental evidence. |
| native-final-full.log | Exit 1; all 201 assertions pass in 12 files, but 4 unhandled 57P01 errors | FAILED run. Do not equate assertion totals with a clean suite. |
| native-settlement-diagnostic.log | Exit 0; 49 unchanged settlement tests, no unhandled errors | Diagnostic only; does not erase the full-run failure. |
| native-pre-final-full.log | Exit 0; 201 tests, no unhandled errors | Earlier run before deterministic T02 seed expiry ordering; historical in this session. |

The four errors are `terminating connection due to administrator command`,
attributed by Vitest to the unchanged settlement.test.ts. The historical report
already records the same Group 10 57P01 teardown signature. The isolated settlement
rerun passed. A shutdown timing issue is suspected, not proven; no root-cause fix
or clean final full-suite outcome is claimed. The separate harness owner must
investigate and reviewers must obtain a clean full run without suppressing errors.
Logs redact only transient PostgreSQL cancellation secretKey numbers.

## T02 — actual interrupted credit commands

Current status: **supplemental behavior verified; official PG16 container
execution and independent disposition remain open**. F03's local-credit proof is
now joint, rather than inferred from unrelated fixture effects and lot tests.

`credit-exit.test.ts` adds four fixed vectors: grant 8 and spend 8 from lots of 3
and 7, each with a worker killed before or immediately after real PostgreSQL
COMMIT. The three-unit lot has an earlier expiry so UUID randomness cannot choose
allocation order. The worker runs the actual command completion and credit
services under the restricted runtime role. IPC identifies the SQL boundary;
the parent observes command/posting visibility through a separate connection,
sends SIGKILL and waits for process exit. Post-COMMIT no transaction-helper or
caller response has been delivered. Pre-COMMIT work rolls back on connection loss.

Each vector first reclaims the same durable command with a strictly greater
generation. Old renew/release/completion attempts fail before stale work can run.
Pre-COMMIT interruption requires another reclaim and then one completion;
post-COMMIT interruption replays the durable outcome directly, without reopening
completed work. The actual cleanup role/function evicts safe_response after its
fixture deadline is advanced. Replay still returns the same resource/outcome and
same command effect group. Changed amount conflicts, unauthorized replay fails,
and stale release cannot alter completion. Grant has one +8 posting; spend has
-3 and -5 in one group, leaving exactly 2. Every lot reconciles to immutable
signed movements and remains nonnegative. Final logs show all four boundaries.

Lease and cache deadlines are advanced in privileged fixture SQL instead of
waiting 60 seconds / 48 hours. OS process interruption is real; a machine power
failure, provider request, full SDK flow or 48-hour wall-clock outage is not claimed.

## T08 — interrupted rotation and restored encrypted backup

Current status: **supplemental scoped recovery verified; official container
execution, production authority deployment and independent disposition remain
open**. This is a vault backup drill, not the later T30/T32 recovery program.

`vault-exit.test.ts` provisions four synthetic credentials. A separate Node worker
reads, authenticates, rewraps and commits one row through the real credential-worker
role, then is killed by SIGKILL at its IPC barrier. Inventory shows both required
master versions. A successor reloads inventory, verifies already-current data,
resumes another row and rejects a stale exact-tuple CAS.

The test takes an actual repeatable-read logical backup of all four populated
application tables in this dedicated vault fixture (projects, merchant accounts,
credential versions, encrypted secrets). It wraps that snapshot as an authenticated
encrypted file with a separate random backup key. It restores through real SQL
into a second fresh PG16 cluster with the original installer, grants, FKs and
triggers enabled. Master keys and independent authority files are absent from
the backup. The backup SHA-256 and pre/post inventory are emitted in the log.
Temporary backup bytes and recovery key are removed/wiped at test teardown;
rerunning the test creates a fresh encrypted backup.

Between backup and restore, the independently stored credential version is
revoked and master 2 is marked compromised. Master 1 becomes explicitly approved
for retired-key recovery. Authority files survive worker death and payment restore;
a new authority object reads those decisions from disk without an in-memory cache.
Re-adding an old approval does not override revocation. The restored database
still says the old credential is current, but both credential-revoked and
master-compromised uses fail. Compromised ciphertext cannot be rewrapped. Authorized
historic rows under master 1 decrypt and move to active master 3. Removing a
required historical key fails closed. Altering app/project/mode/provider/merchant/
account/secret/purpose/credential version or master version cannot expose plaintext.
Taking the authority offline denies use. Durable nonce burns from before the
interruption/restore remain present; duplicate reservation after recreation and
an uncertain discarded acknowledgement is rejected.

The private fixture authority uses exclusive marker creation and file/directory
fsync outside the payment backup. It is an executable synthetic deployment
adapter for the existing contract, not a new default production service, approved
multi-host authority or tamper-proof audit store. It is never exported by core.
Production deployment must separately approve, provision and protect its global
nonce store, independently surviving revocation data, trusted binding evidence,
operator authorization/audit records, freshness/fencing and backup ownership.
No production fallback is introduced. This run does not demonstrate pg_dump,
physical/PITR restoration, a storage power cut, production KMS, provider-newer
comparison, erasure suppression, measured RPO/RTO or automatic outbound resumption.

## Current traceability and remaining review gaps

| Changed paths | Rules/scenarios | Current evidence |
| --- | --- | --- |
| test/integration/credit-exit.test.ts; exit-fixtures/credit-worker.ts | RFC-003 F03; RFC-001 F06/F08; T02 | Four real process-death vectors, SQL visibility, scoped authorization, generation fences, actual cleanup, exact lot reconciliation. |
| test/integration/vault-exit.test.ts; exit-fixtures/rotation-worker.ts and authority.ts | RFC-001 F20; RFC-006 configuration; T08 | Two tests: interrupted inventory/CAS, encrypted logical backup and fresh-cluster restore, independent surviving revocations, scoped authenticated use, durable nonce reservation. |
| exit-fixtures/loader.mjs and README.md | F29; test process boundary | Private Node24 source loader, fixture boundary and explicit limitations. |
| docs/verification/SLICE-1-VERIFICATION.md | F03/F20/F29; T02/T08 | Current record; historical report preserved below; no approval or altered audit rating. |

1. CI/reviewer: run all nine gates on the returned revision with working
   Testcontainers PostgreSQL 16. Native execution cannot close that gate.
2. Settlement/harness owner: investigate the observed 57P01 teardown errors and
   obtain a clean full run. Neither passing assertions nor a passing diagnostic
   rerun waives the recorded failure.
3. Vault/security/deployment owners: review and provision the independent
   production authority and its failure/backup model. The durable fixture proves
   the core contract under these controlled conditions; it does not install a
   production authority or approve real credentials.
4. Independent reviewer: inspect the exact patch, crash boundaries, role use,
   authority isolation, backup scope, logs and evidence limits; issue separate
   code and Slice 1 dispositions. Full provider/browser/privacy/DR/release controls
   retain their later owners and are not closed by this verification.

**Stop for independent review. No Slice 1 self-approval and no Task 016.**

---

# Historical Task 015 report (prior revision; retained verbatim)

# Slice 1 verification candidate — independent review requested

Date: 20 December 2026 (Africa/Lagos). Task 015 / RQXP-1H, Correction 01 only.

**Disposition: verification incomplete; no Slice 1 approval. Group 12 remains on hold.**
The writer requests independent code and Slice 1 review. No waivers are granted.
The required Docker integration gate is blocked. Native PostgreSQL execution is
supplemental and cannot close that gate. Full T02 and backup-restoration evidence
also remain incomplete. Provider execution, browser and release drills remain
with their assigned later owners.

## Revision and provenance

Frozen base: `2588eedd2b3b48901aa77b5418ba6a63b8158404`, reviewed tree
`90e45fe107f83d6b97a6e0cb01939bf5f948b65a`. Candidate implementation tree before
adding this report: `5011288dadc45cd6e3506b49742d64f23d9a3cc4`. This identifies all
implementation and test bytes without a self-reference. HANDOFF.md records the
final commit and complete result tree, along with the final-commit gate recheck.
Branch: `feat/rqxp-1h-refund-reservations` in an isolated local checkout.

On 20 December 2026 the GitHub connection returned the frozen main SHA/tree,
no matching assigned branch and no open competing PRs. No remote mutation was
performed. Recheck remote state independently before any separately authorized
publication. Archive SHA256SUMS, original commit/tree and strict git fsck passed.

The following integration index was verified on 20 December 2026 in the supplied
`evidence/INTEGRATION.md`. These are dated **prior evidence**, not current execution
of each historical revision. The supplied shallow pack contains only the frozen base commit; the preserved local
checkout also retains the original Task 015 commit and its correction.

| Group | Source | Scope | Integrated commit |
| --- | --- | --- | --- |
| 1 | [PR #1](https://github.com/Rooqx/rooqx_pay/pull/1) | chore(0a): add repository guidance, skills, and implementation workflow | `6d450b71267a7fd7225ee0b4d0551d2d7338813e` |
| 2 | [PR #2](https://github.com/Rooqx/rooqx_pay/pull/2) | test(1a): establish isolated test suites and CI gates | `82873a31820fbb57dbda69a656ef7915c94f6a0b` |
| 3 | [PR #3](https://github.com/Rooqx/rooqx_pay/pull/3) | feat(1b.2): typed foundation errors and safe error contracts | `ee73fc7b1cc78f9cab41e163fe1b2936ac36f9d8` |
| 4 | [PR #4](https://github.com/Rooqx/rooqx_pay/pull/4) | feat(1b): add exact money, safe logging and payment references | `2c966fed1967d10c3abcbb66fd24bf3208e03074` |
| 5 | [PR #5](https://github.com/Rooqx/rooqx_pay/pull/5) | feat(1b.4): validate startup configuration and credential scope | `de9a8baba7e368a8b1b1dee61f19a150a6535fde` |
| 6 | [PR #6](https://github.com/Rooqx/rooqx_pay/pull/6) | feat(core): add PostgreSQL connections and transactions (RQXP-1C.1) | `2bb65a7654971655b29879fd43c5ab99b2ad0fe0` |
| 7 | [PR #7](https://github.com/Rooqx/rooqx_pay/pull/7) | feat(1c.2): serialize PostgreSQL migrations and protect installation history | `772d99a52a9aa1afbfe4c3c6ce30bb9b0bc3ffe7` |
| 8 | [PR #8](https://github.com/Rooqx/rooqx_pay/pull/8) | feat(1c.3): install migration 001 and enforce database role boundaries | `9e8a7b0dacd7eb4a604970efb1613b53350ab28b` |
| 9 | [PR #9](https://github.com/Rooqx/rooqx_pay/pull/9) | feat(slice-1): customers, credential vault, command identity, and credit lots (Group 09) | `c37506007683d3363228559c6d442312f67f5fe8` |
| 10 | [PR #10](https://github.com/Rooqx/rooqx_pay/pull/10) | feat(slice-1): orders, checkout attempts and settlement (RQXP-1F) | `2588eedd2b3b48901aa77b5418ba6a63b8158404` |

Prior Group 10 main CI reported 215 unit, 1 contract and 161 integration tests
passing. Its first hosted attempt had four unhandled 57P01 teardown errors after
all assertions passed; reruns passed. Historical `evidence/teardown.md` is a
separate settlement-harness reliability follow-up. The settlement suite and
shared harness are unchanged. No failure is suppressed by this task.
Slice 0 report, all baseline ratings, protected specifications and tracker remain
byte-for-byte unchanged.

## Environment and command evidence

Node 24.24.0; pnpm 11.25.0; Linux isolated scratch runner. Actual migration 001,
restricted runtime role and independent pg connections are used in native tests.
No Docker/Podman command or container socket was found; Testcontainers reports
`Could not find a working container runtime strategy`.

Final-commit commands are run individually and sequentially. Optional telemetry
is disabled using `TURBO_TELEMETRY_DISABLED=1`, `NEXT_TELEMETRY_DISABLED=1`, and
`DO_NOT_TRACK=1`. These are process settings only; no checked-in script changes.
The exact start times, exit codes and raw output are in `evidence/final-gates.json`
and the correspondingly named `final-*.log` files in the review archive.

| Required command | Result | Scope and limit |
| --- | --- | --- |
| pnpm install --frozen-lockfile | Pass | Original manifests/lockfile, no dependency changes. |
| pnpm build | Pass | Six workspace builds. |
| pnpm lint | Pass | ESLint, workspace TypeScript and source guards. |
| pnpm architecture | Pass | Dependency graph, source guards and 34 positive/negative fixture probes. |
| pnpm publint | Pass | Four publishable packages, strict mode. |
| pnpm attw | Pass | Four packages, node16 profile. |
| pnpm test:unit | Pass | 220 tests in 18 files, including 5 refund policy/model tests. |
| pnpm test:contracts | Pass | 1 existing offline contract. This is not three-rail adapter proof. |
| pnpm test:integration | Blocked (exit 1) | Ten suites fail container setup; 195 assertions skipped by the runner. No database assertion ran in this official attempt. |

During the original Task 015 work, a preliminary lint attempt was stopped by automatic approval review because of
optional tool telemetry to an untrusted host. Telemetry was disabled before the
successful runs. Preliminary build/lint experiments also encountered missing
workspace declaration outputs. Shared dependency links had been relinked by a
supplemental-copy pnpm invocation, and some early build commands overlapped.
A frozen install restored the candidate links; final commands run sequentially.
Supplemental native runs invoke the existing Vitest executable directly, without
reinstalling through the disposable copy. No source/tooling workaround is in the
patch.

### Supplemental PostgreSQL 16 execution

The pinned `@embedded-postgres/linux-x64@16.16.0-beta.19` binary reports PostgreSQL
16.16. Each suite starts a separate initialized cluster on a dynamically selected
loopback TCP port, with private data directories, fsync enabled and no external
app database. The adapter only replaces `startPostgres` in an uncommitted disposable
copy; all candidate production files, actual migrations, roles and assertions are
the same. Testcontainers and the candidate shared harness are untouched.
`evidence/native-setup.py` describes that adapter; package acquisition and exact
commands are documented in HANDOFF.md. No binary is bundled with this patch.

The reviewed Task 015 candidate previously passed 178 native integration tests
and 17 focused refund cases. These remain historical evidence for the reviewed
revision. Correction 01 adds 17 permanent safety regressions. Current final native
execution is recorded in `evidence/native-final-full.log` (195 tests across ten
suites) and `evidence/native-final-refunds.log` (34 focused refund cases). The
final handoff records exit codes and teardown observations; an unhandled error
cannot be waived merely because assertions pass. The candidate shared harness
and settlement suite remain unchanged.

Native tests exercise actual SQL and restricted-role privileges, not mocked
transactions. Fault injection forwards all statements to PostgreSQL and discards
only a real COMMIT acknowledgement. It proves local outcome-unknown recovery;
it does not kill an OS process or prove a provider accepted a request. Simulated
HTTP response loss is represented by a durable sending claim with no returned
financial evidence. No HTTP call occurs in these tests.

## Correction 01 — C1–C5 disposition and current proof

The original local candidate was preserved at head
`88f9956c20439a5f843dd3a58abd9c05232751c1`, tree
`c63154952d8cbcbb9a61e7b6c57a0e09ea85bf30`. The clean worktree, original main
base/tree and every supplied SHA256SUMS entry matched before editing. No baseline
reconstruction or alternate commit identity was needed. This correction is a new
local child commit; HANDOFF.md records its final head and result tree. Live main
and the absence of a matching branch/open competing PR were rechecked read-only.

The supplied reviewer probes were appended only to a disposable native test copy.
They reproduced all five diagnostic observations with the original 17 tests still
passing (`evidence/reviewer-diagnostics.log`). Their assertions intentionally
recognized unsafe behavior; they are not the permanent safety tests.

Before production edits, permanent safety regressions were added and executed
against the reviewed implementation under the actual restricted runtime role.
`evidence/red-safety.log` records **11 failed and 19 passed assertions**, including
at least one failure for every C1–C5 finding. The first combined fix passed all 30
then-present refund cases. Expanded rollback/concurrent checks passed 33 cases.
A further C3 regression then demonstrated that merely closing a credit case could
unfreeze automation without an assessment (`evidence/red-deferred-freeze.log`).
A preliminary full native run captured the same regression (194 passed, one failed);
that failure is preserved in `evidence/native-precommit-full.log`. The final shared
obligation check fixes it. All 34 focused cases pass in the final correction.
No prior test was weakened, removed or skipped by the writer.

| Finding | Corrected behavior | Permanent safety evidence |
| --- | --- | --- |
| C1 | Reuse a covering unresolved incident. After closure, a distinct contradiction creates a new assigned incident and notification while retaining the old resolution/deadline. | C1 fresh contradiction after case closure: old row unchanged, exactly one new open incident, equivalent retries inert, new reservation and existing pending send denied. |
| C2 | Versioned JSON tuples separate reservation, active, stale generation and conflicting-payload identities. Caller keys remain opaque tuple values. | C2 parameterized stale suffix, `reserved`, and same key across generations: matched success, one assessment/hook, genuine replay inert. C5 covers distinct and repeated conflicting content. |
| C3 | A consistent verified success gets its original-lot assessment despite another reservation's unrelated review; fresh verification can repair a missing assessment on already-confirmed cash. If unsafe, preserve cash and record assigned pending-credit review with an attention hook, never ordinary completion. | C3 opted-in/opt-out, cumulative 33/33/34, historical missing assessment, unsafe reversal, safe/pending rollback, and closed credit case without assessment. Deferred confirmed work blocks ordinary reservation/dispatch and cumulative assessment even after mere case closure. |
| C4 | First dispatch rechecks the complete locked refund set through the same capacity policy. Reversals or over-capacity totals permit observation only and leave `pending`/`sent_at` unchanged. | C4 parameterized reversal, over-capacity and valid exact-capacity histories. |
| C5 | Look up exact ordinary and conflicting content before any mutation. Insert the evidence event rather than suppressing it and auditing a fresh orphan ID. | C5 complete-state snapshot equality on exact conflict replay; distinct conflicts retained once; independent simultaneous retries behind an observed payment barrier create one event and matching audit. |

Small named helpers separate fact identity, review incidents, credit disposition
and delivery insertion. Existing customer/payment/refund locks remain; cases are
locked in ascending ID before credit lots. New incident insertion occurs under the
parent payment lock and never rewrites a closed case. A new incident gets its own
attention-delivery identity, while ordinary success remains one permanent refund
effect. Duplicate evidence returns before mutation, including audit and deadlines.

Fact format v2 does not reinterpret ambiguous legacy observation strings as new
active identities. Prior history stays append-only. Existing reservation metadata
remains readable by its reserved kind and original key for pre-correction rows;
new reservations use a distinct tuple key. Already-confirmed monetary projections,
assessment uniqueness and permanent success-hook identities continue to prevent
second financial effects. No automatic history rewrite or schema migration is
introduced.

Cash truth, credit disposition, case/assessment, immutable fact, projection, audit
and outbox remain one caller-owned transaction. Safe matched credit success does
not depend on whether some unrelated reservation has a case. Unsafe credit work
has `refund_credit_pending` assignment (`refund-credit-review`), due time, event
link and explicit evidence disposition. Closing a case does not manufacture an
assessment. Its unassessed confirmed obligation continues to freeze automation;
a fresh observation can renew a prematurely closed incident. The later adjustment
owner must record the reviewed credit disposition/correction. No automatic reversal
of disputed history, unrelated-lot debit or full adjustment service was added.

Current source paths remain within the original allowlist: refund internals/local
documentation, the private refund integration suite and this report. Database,
credits, settlement, shared fixtures/harness, generic command engine, exports,
dependencies, scripts, tracker, CI and original control ratings are unchanged.
C1–C5 are writer-reported corrected, pending independent correction verification;
this is not approval or a Slice 1 waiver.

## Original Task 015 red/green history and preserved invariants

Before production implementation, the unit and T03 integration regression suites
were written and run. Both failed module collection because the refund modules did
not exist (`evidence/original/red-unit.log`, `evidence/original/red-integration.log`); no assertion executed then.
The first post-implementation official DB attempt failed runtime discovery.
The native implementation loop additionally demonstrated three actual assertion
failures before their corrections:

| Regression | Red observation | Correction and green evidence |
| --- | --- | --- |
| unknown authorized project | INTERNAL_ERROR instead of VALIDATION_ERROR | Validate project existence before identity insert; native focused red and subsequent green suite. |
| lease expiry during lot-lock wait | Confirmation returned applied after deadline | Final lease predicate rolls back confirmation, assessment, posting, audit and outbox. Observed SQL barrier and database clock establish the expiry crossing. |
| disabled merchant after reservation | Claim returned dispatch | Recheck original merchant eligibility before first dispatch; final focused native suite passes. |

No existing test was weakened or removed. New financial/model vectors use seed
15015; the model checks 2,000 pure reordered transitions and 50 real database
transitions with duplicate observations. Synthetic UUIDv7 fixture identifiers are
fresh, while amounts and generated transition order are repeatable. The T03 log
records actual selected rows: `[{"amountMinor":"60","status":"pending"}]`, total
60; a prior confirmation racing a new writer yields 60 succeeded plus 40 pending,
total 100. Exactly one of two 60 requests fulfills. A reservation confirmation
replaces its hold, never subtracting it twice. After 25 confirmed and 20 reserved,
omitted intent stores 55 once; definitive rejection of the 20 changes available
capacity but replay still returns the original 55/reference. Changed intent
conflicts. Lease reclaim, stale rejection, unknown reservation/send commit and
cache eviction grant no unprotected second send.

External contradiction can make historical confirmed plus reserved amounts exceed
principal after capacity was already released on definitive rejection. The test
preserves that late success, opens an assigned review case and blocks further
ordinary reservations. It does not erase the external fact to force a false cap.
Such histories need reviewed adjustment before automation resumes.

Credit evidence uses actual settlement-created purchased lots. It checks exact
cumulative targets 33, 66, 100, opt-out, duplicate confirmation, zero-effect
assessment, fully spent and expired units, unrelated lots, and atomic rollback of
refund/projection, lot/ledger, assessment, immutable event, audit and outbox. A
reversed refund pauses assessment in the existing credit tests; this task exposes
no automatic reversal/correction API.

## Actual schema and privilege inspection

Read migration `packages/core/src/infra/database/migrations/001_init.sql`, grants,
runner, schema types, codecs, UUID helper and transaction implementation. Existing
native `initial-schema.test.ts` inspects actual tables, composite FKs, checks,
indexes, partial predicates, history and binding triggers in `rooqx_pay` and
`tenant_pay`; `migrations.test.ts` covers additional isolated schemas, advisory
locks, interrupted DDL, checksums and grant drift. `initial-schema-roles.test.ts`
uses real owner/runtime/credential-worker/reporting/cleanup roles. Runtime can
append evidence and update allowed workflow/projection columns; it cannot rewrite
scope, approved terms, captured identity, immutable history, schema or triggers.
Reporting sees only the masked default-project test-mode aggregate; credential
worker cannot mutate financial records, and cleanup clears eligible caches and
capabilities without deleting durable command identity. These are SQL role-boundary
assertions, not an assertion that a privileged database owner cannot tamper.

Refund constraints bind project/environment/payment/customer/account, unique
payment/business key and merchant/reference/remote ID. `payment_events` is
append-only and scoped to its refund/payment/account. Refund and assessment
amounts use exact int8 strings and bigint arithmetic; aggregate numeric sums are
parsed losslessly by existing helpers. No migration, grant, type, codec, database
runner or dependency was changed.

## Changed-path traceability

| Paths | Findings/scenarios | Current executed evidence |
| --- | --- | --- |
| domain/refunds/index.ts, facts.ts and README.md | F02 F03 F05 F07 F08 F12 F17 F22 F23 F29; T03 T06 T07 | Native refund integration including C1–C5, original SQL/role regressions, static gates. Provider/transport remains deferred. |
| domain/refunds/policy.ts and unit/domain/refunds/capacity.test.ts | F02 F07 F08; T03 T06 | Exact capacity vectors, terminal evidence precedence and seed 15015 serial model. |
| test/integration/refund-reservations.test.ts | T03 T06 T07, local F02/F03/F08/F17/F23 | Restricted role, independent connections, observed lock barriers, real commit fault injection, credit/outbox atomicity, reopened incidents and inert conflict replay. |
| docs/verification/SLICE-1-VERIFICATION.md | F29, all catalog IDs | This evidence record; no approval or altered historical ratings. |

Applicable financial, architecture, security/privacy and testing standards were
applied. M/Q/A/H/V/T guided implementation; D guided regression corrections.
R/K criteria structure scope, defects, gaps and evidence only. Independent approval
is reserved to another reviewer. All 270 original engineering-control rows and
57 historical provider ratings remain unchanged; no subset execution closes an
unrelated criterion.

## Finding status matrix

“Partial” means the described subset executed; it is not a pass of the complete
finding. A later owning slice must reopen the full acceptance criterion. All
current database results below are supplemental native results while the official
Docker gate is blocked.

| ID | Current status and evidence / remaining owner |
| --- | --- |
| F01 | Partial; native settlement T01 elects one of 100 starts; provider HTTP remains Slice 2. |
| F02 | Partial; native T03 plus C1/C2/C4/C5 prove renewed incident freezes, disjoint fact identities, full first-send history checks and inert conflict replay. Official Docker gate remains blocked; rail-specific recovery/imports remain Slice 2/3. |
| F03 | Partial; native idempotency lifetime, leases, cache eviction and lost commit tests pass; joint interrupted real-credit command still needs explicit proof. |
| F04 | Partial; native settlement late-capture/cutoff cases pass; provider lookup recovery remains Slice 2/3. |
| F05 | Partial; native scope, owner and merchant constraints pass; full host authorization remains Slice 4. |
| F06 | Partial; native signed lots, reconciliation, history and expiry pass; restoration reconstruction remains open. |
| F07 | Partial; native T06 and C3 prove safe assessment during unrelated reservation review, missing-assessment repair, opt-out, rounding, atomic rollback and durable assigned deferral. Explicitly deferred history is never automatically reversed; reviewed correction remains Slice 3. |
| F08 | Partial; native independent connection barriers, deadlock retries, spend/clawback serial results and final refund fence pass; official container run blocked. |
| F09 | Not run; immutable subscription terms and billing integration belong to Slice 3. |
| F10 | Not run; finite access/trials/renewal grace belong to Slice 3. |
| F11 | Partial; native receipt, payment-mode grants and credit grants pass; complete subscription coverage remains Slice 3. |
| F12 | Partial; local contradictory refund facts freeze ordinary reservations; provider disputes/import/correction workflow remains Slice 2/3. |
| F13 | Not run; Paystack signature/renewal execution is Slice 2/3. |
| F14 | Not run; Stripe event/period/trial adapter execution is Slice 2/3. |
| F15 | Partial; foundation currency vectors pass; endpoint capability and sandbox limits remain Slice 2. |
| F16 | Not run; authenticated durable inbox and verified provider lookup are Slice 2. |
| F17 | Partial; local atomic named-destination outbox insertion is exercised; poller, ACK, consumer and Redis outage delivery are Slice 2. |
| F18 | Not run; authenticated scheduler, heartbeat and repair are Slice 3. |
| F19 | Not run; provider budgets/fair recovery workload is Slice 3. |
| F20 | Partial; native merchant/version metadata and authenticated rewrap pass using synthetic authorities; durable independent nonce/revocation authority and restored-backup drill remain open. |
| F21 | Not run; admin authorization/browser flows are Slice 4. |
| F22 | Partial; existing safe-error/logger unit tests pass and refund facts are allowlisted; complete HTTP/UI/queue diagnostic paths remain Slice 2/4. |
| F23 | Partial; native real-role grants/history triggers/reporting/cleanup pass; independent tamper checkpoints and restore comparisons remain open. |
| F24 | Not run; market/privacy/hold/restore workflow is Slice 4 and deployment owner. |
| F25 | Not run; non-root container image and environment proof is Slice 4. |
| F26 | Partial; native concurrent/interrupted installers, catalog/checksum/grant probes pass; official Docker gate blocked. |
| F27 | Not run; executable host/store/browser purchase integration is Slice 4. |
| F28 | Partial; current one offline contract passes but public SDK remains scaffolding; full vocabulary is Slice 4. |
| F29 | Partial; full catalog recorded and local gates run; Docker, providers, browser, restore and independent review remain blocking/open. |
| F30 | Not run; measured provider-newer backup recovery/DR objectives are Slice 4/release. |
| F31 | Partial; only Node 24.24.0/pnpm 11.25.0 and native PostgreSQL 16.16 exercised here; supported runtime matrix remains release owner. |
| F32 | Partial; strict package export checks pass; packed mixed-version/partial-publish recovery rehearsal remains release owner. |
| F33 | Not run; bounded recovery/query-plan workload and capacity measurement are Slice 3. |

## Scenario status matrix

| ID | Status | Evidence and limit / owner |
| --- | --- | --- |
| T01 | Blocked | Native settlement.test.ts: 100 starts across two revisions, one dispatch owner, late replies and expired generations. No actual provider send or browser tabs. |
| T02 | Partial | Native idempotency.test.ts loses real COMMIT reply with fixture effects; credit-lots.test.ts separately exercises real lots. They do not together prove an interrupted credit command. Coordinator/credit verification owner must add joint evidence. |
| T03 | Blocked | Native refund-reservations.test.ts: two 60s on 100 behind observed payment barrier; earlier confirmation plus 40 reservation; 55 omitted replay after capacity changes/cache eviction; stale rejection, lost reservation and send COMMIT replies; late success/freeze. Lease time is advanced in stored fixture deadlines, not a real 61-second outage. No real HTTP acceptance is claimed. Correction 01 adds C1/C2/C4/C5 incident, fact-key, pre-send cap and conflict replay assertions. |
| T04 | Blocked | Native credit-lots.test.ts: 100 ten-unit spends on three lots totaling 250; 25 apply, 75 reject; postings and lots reconcile. |
| T05 | Blocked | Native credit-lots.test.ts: observed lot wait across expiry and concurrent spend/clawback serial outcome. Refund suite separately proves lease expiry during an observed lot wait rolls confirmation back. |
| T06 | Blocked | Native credit-lots.test.ts and refund-reservations.test.ts: actual purchased lot through settlement, partial/duplicate and 33/33/34 cumulative target, purchase opt-out, zero effects, exhausted/expired lot, unrelated lot and rollback. C3 also verifies safe original-lot assessment through unrelated review, missing-assessment repair and assigned pending credit work that cannot be discarded by case closure. No provider or reviewed correction workflow. |
| T07 | Blocked | Native initial-schema*.test.ts and customers-vault.test.ts test valid cross-owner/account/mode graphs, runtime/reporting/worker/cleanup roles, append-only and binding triggers. Host auth is outside these SQL tests. |
| T08 | Partial | Native customers-vault.test.ts plus cipher unit tests cover interrupted/stale CAS rewrap with synthetic authority. No prior encrypted database backup was actually restored; independent surviving authority is not installed. |
| T09 | Blocked | Native initial-schema.test.ts and migrations.test.ts run independent installers, interruption after real DDL, default and nondefault schemas. Official Testcontainers repetition still required. |
| T10 | Not run | Slice 2 owner: A successful payment arrives through webhook, return and cron together. No provider/browser/restore execution is inferred from a local primitive test. |
| T11 | Not run | Slice 2 owner: A customer closes the tab and all provider notifications are missed. No provider/browser/restore execution is inferred from a local primitive test. |
| T12 | Not run | Slice 2 owner: A provider accepts a refund, the process dies and another caller retries. No provider/browser/restore execution is inferred from a local primitive test. |
| T13 | Not run | Slice 2 owner: A provider supplies a large numeric ID or nonrepresentable amount. No provider/browser/restore execution is inferred from a local primitive test. |
| T14 | Not run | Slice 2 owner: An external response has a different amount, reference, account, environment or currency. No provider/browser/restore execution is inferred from a local primitive test. |
| T15 | Not run | Slice 2 owner: An existing deployment switches to Paystack signing-secret delivery. No provider/browser/restore execution is inferred from a local primitive test. |
| T16 | Not run | Slice 2 owner: An event lands before the create response and shares a timestamp with another fact. No provider/browser/restore execution is inferred from a local primitive test. |
| T17 | Not run | Slice 2 owner: The process stops between financial commit and dispatch or Redis is down. No provider/browser/restore execution is inferred from a local primitive test. |
| T18 | Not run | Slice 3 owner: A provider is unreachable for six hours, then a valid payment arrives after local cancellation. No provider/browser/restore execution is inferred from a local primitive test. |
| T19 | Not run | Slice 3 owner: Webhook replay delivers a renewal failure after a later invoice success. No provider/browser/restore execution is inferred from a local primitive test. |
| T20 | Not run | Slice 3 owner: A card-first trial receives a zero-dollar paid invoice then loses its first renewal notification. No provider/browser/restore execution is inferred from a local primitive test. |
| T21 | Not run | Slice 3 owner: An active record lacks an end or a cancellation is scheduled at period end. No provider/browser/restore execution is inferred from a local primitive test. |
| T22 | Not run | Slice 3 owner: An old subscriber renews after a price change or a month-end leap-year boundary. No provider/browser/restore execution is inferred from a local primitive test. |
| T23 | Not run | Slice 3 owner: Two paid upgrades race against the same local trial. No provider/browser/restore execution is inferred from a local primitive test. |
| T24 | Not run | Slice 3 owner: An operator issues an external refund during an open dispute. No provider/browser/restore execution is inferred from a local primitive test. |
| T25 | Not run | Slice 3 owner: An invocation overruns the lease during 429s and a second worker starts. No provider/browser/restore execution is inferred from a local primitive test. |
| T26 | Not run | Slice 3 owner: Four tabs poll while verification takes ten seconds. No provider/browser/restore execution is inferred from a local primitive test. |
| T27 | Not run | Slice 4 owner: A one-time product is purchased with public status polling and a repeated hook. No provider/browser/restore execution is inferred from a local primitive test. |
| T28 | Not run | Slice 4 owner: Unconfigured production, preview, local live credentials and both configured dashboards. No provider/browser/restore execution is inferred from a local primitive test. |
| T29 | Not run | Slice 4 owner: A synthetic secret is present during an exception and diagnostic export. No provider/browser/restore execution is inferred from a local primitive test. |
| T30 | Not run | Slice 4 owner: An erasure request is followed by legal hold, release and restore. No provider/browser/restore execution is inferred from a local primitive test. |
| T31 | Not run | Slice 4 owner: A clean installation and a partial package upgrade are tested on supported hosts. No provider/browser/restore execution is inferred from a local primitive test. |
| T32 | Not run | Slice 4 owner: Restore from a prior backup while the provider has newer successful payments. No provider/browser/restore execution is inferred from a local primitive test. |

## Provider status matrix

All 57 actual provider identifiers are listed individually. “Not run” covers both
complete rail fixtures and official sandbox proof for the stated topic. No live or
sandbox credentials were requested, and no provider was contacted. Foundation
money vectors and local refund rules are not proof of adapter support. Slice 2
provider owner must pin endpoint/API/account/mode/region and collect evidence;
Slice 3 owns recurring/adjustment completion. Reopen each supported cell before
enabling its capability. Preserve baseline Fail/Missing/Unverifiable ratings.

| ID | Rail topic | Status | Owner / reopening trigger |
| --- | --- | --- | --- |
| PRV-01S | Authentication | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-02S | Checkout | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-03S | Verification | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-04S | Webhook authenticity | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-05S | Event meaning | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-06S | Delivery retries | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-07S | Mutation idempotency | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-08S | Subscription lifecycle | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-09S | Recurring collection | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-10S | Trial and cancellation | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-11S | Refunds | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-12S | Disputes | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-13S | Supported currencies | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-14S | Amount representation | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-15S | API versioning | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-16S | Rate limiting | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-17S | Errors | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-18S | Regional restrictions | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-19S | Test and live | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-01P | Authentication | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-02P | Checkout | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-03P | Verification | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-04P | Webhook authenticity | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-05P | Event meaning | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-06P | Delivery retries | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-07P | Mutation idempotency | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-08P | Subscription lifecycle | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-09P | Recurring collection | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-10P | Trial and cancellation | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-11P | Refunds | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-12P | Disputes | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-13P | Supported currencies | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-14P | Amount representation | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-15P | API versioning | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-16P | Rate limiting | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-17P | Errors | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-18P | Regional restrictions | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-19P | Test and live | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-01F | Authentication | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-02F | Checkout | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-03F | Verification | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-04F | Webhook authenticity | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-05F | Event meaning | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-06F | Delivery retries | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-07F | Mutation idempotency | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-08F | Subscription lifecycle | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-09F | Recurring collection | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-10F | Trial and cancellation | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-11F | Refunds | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-12F | Disputes | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-13F | Supported currencies | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-14F | Amount representation | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-15F | API versioning | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-16F | Rate limiting | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-17F | Errors | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-18F | Regional restrictions | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |
| PRV-19F | Test and live | Not run | Provider owner, Slice 2/3; before enabling this rail capability. |

## Store status matrix

| ID | Status | Evidence / owner |
| --- | --- | --- |
| ECO-01 | Not run | Slice 4 host owner: guest identity, browser expiry and capabilities. |
| ECO-02 | Partial | Native settlement rejects invalid totals/changed immutable approved terms. Full store/UI quote round-trip remains Slice 4. |
| ECO-03 | Not run | Slice 4 store owner: inventory contention and actual shipment/late stock release. |
| ECO-04 | Not run | Slice 2/4 delivery and store owners: host commit, carrier lost reply, redelivery. |
| ECO-05 | Not run | Slice 3 item-refund owner: original item/quantity/discount/shipping allocations. Local monetary cap alone does not prove item returns. |
| ECO-06 | Not run | Slice 3/4 entitlement/store owners: purchase-specific download revocation. |

## Open risks, deferred controls and review request

- Coordinator/CI owner: execute all nine gates on this exact final head with
  disposable Testcontainers PostgreSQL 16. No native substitute closes the gate.
- Coordinator/credit verification owner: joint T02 with an interrupted actual
  credit command, stable group/outcome and replay after reclaim/cache eviction.
- Vault/security and recovery owners: durable independently committed nonce
  reservation, surviving revocation authority, interrupted rotation inventory and
  actual encrypted-backup restore for T08. Existing synthetic authority is not a
  production guarantee. T30/T32 erasure suppression and provider-newer restore
  remain Slice 4/release.
- Provider/inbox/reconciliation owners (Slice 2/3): authenticated verification,
  safe rail-specific retries, outages, external refund imports, dispute lifecycle,
  correction/reversal, worker scheduling and bounded recovery. A bare equal amount
  or timestamp cannot correlate a Flutterwave refund. No real outage or 72-hour
  recovery drill ran here.
- Delivery owner (Slice 2): durable outbox polling, consumer deduplication,
  dead-letter handling and optional Redis acceleration. Enqueue/durable insertion
  is not delivery. Hooks use stored named destinations and omit bank data.
- Adjustment owner (Slice 3): reconcile late contradictory success, over-capacity
  history and deferred credit corrections before resuming automation. Review cases
  have an owner (`refund-review`) and due time; operational assignment/escalation
  wiring remains later work.
- Settlement harness owner: the earlier Group 10 57P01 teardown window remains
  a separate reliability follow-up; do not broaden Task 015 into that suite.
- Product/security/release owners (Slice 4/release): browser modes/admin/privacy,
  complete SDK and CLI behavior, package-install/upgrade/recovery/runtime matrix,
  container isolation and measured restore/capacity drills.

No unresolved requirement is self-waived. Independent reviewer: inspect exact
base..head, exclusive paths, all assertion limitations, private command namespace,
lock order, authoritative-evidence trust boundary, credit policy, contradictory
fact handling, full logs and remaining gates. Request separate code disposition
and Slice 1 sign-off. This writer grants neither. Stop here; no Group 12 work,
publishing, PR, merge, tracker update or deployment is authorized or performed.
