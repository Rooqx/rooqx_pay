# Task 043 — Runtime and package compatibility
**Scope:** F28, F31, F32, T31. Frozen Group 28 main 58aec7f1e32f71781e2798e9ac7091149fcce5e1; its existing hosted CI passed 920 integration tests (four established optional skips), 803 unit and 22 contracts. This task adds an independent consumer rehearsal and no production changes. Hosted compatibility CI is pending publication and independent review.

## What the executable gate tests

| Requirement | Evidence row |
| --- | --- |
| Build once, four actual packs, exact package graph / no workspace or registry fallback | repository build; package-inventory.json, `*-lock.yaml`, installed byte hashes, strict package paths/export maps, fixed Changesets group. Core, dashboard, CLI and thin alias are packed together and checked against exact file locators. |
| F28 package vocabulary and declarations | each clean consumer: all public ESM/CJS paths, CSS resolution and dashboard render, declarations under NodeNext without skipLibCheck, compiled maintained package-facing snippets, generated node/hono/next host files, both launcher names, help, doctor/config negatives, init and generated environment, guidance asset digests/sync/replay, synthetic Stripe fixture. |
| F31 declared runtime floor and Node 24 | `node22-min` is exactly 22.14.0, `node24` records actual binary version. Repository build and official Testcontainers require Node 24 here, separate from consumer floor. |
| F31 framework and PG16 | two fresh attempts each on Node 22.14 and Node 24, Node middleware, Hono with raw stream HTTP bridge, actual Next production App Router (retains generated routes, supplies disposable server binding). Each row provisions dedicated Docker PG16, restricted role login, public installer, no financial table seeding. Checks authorized checkout, changed price denial, protected POST, one synthetic loopback start, actual Stripe parser and 401 byte tamper/413 oversized payload, durable scoped inbox and exact duplicate after restarting host. |
| F31 recovery | durable accepted signed hint survives host restart; same non-purchase local credit command survives lost post-commit application work and results in one ledger effect. Exactly one approved 100 USD-minor pending payment candidate must exist after dispatch (the frozen checkout claim intentionally prepares this row). Its identity, status, route fact and usable attempt remain identical across signed-hint replay and restart; no capture ID/timestamp, successful payment, captured principal, receipt, grant, purchase-linked credit, refund or hook. Zero candidate rows before dispatch; no false settlement. Full existing integration suite separately exercises qualified installed Option A recovery on the build runtime. Public SDK consumers cannot create independent settlement authority; complete positive provider settlement/recovery for each runtime/framework remains unqualified until a reviewed independent RecoveryBinding is provided. |
| Pool ownership and capacity | separate cold-start fixture: 2 instances x 2 plus 1 worker, 1 merchant connection, 1 migration and 3 reserve, bound 10 <= configured 32; actual peak six sessions with pinned barrier, acquire timeout, real rollback, pool closure and session release; SDK close leaves injected owner pool usable. |
| F32/T31 | actual local archive set; deliberate interruption after first staged artifact; missing/tampered archive refused before more copies; integrity resume and no-op; controlled core version mismatch 9.9.9 created from real archive, deliberately broken export; partial missing installed core rejected before CLI writes, exact restored set succeeds. Local only, no registry/tag action, no pretend previous released artifact. |
| Harness negatives | `release.test.mjs` and `snippets.test.mjs`: missing export, mixed fixed set, missing/tampered staged artifacts, stale example inventory, failed subprocess. |
| Cleanup | exact owned Docker ID and anonymous volume IDs plus absence, no global prune, actual PG client count reaches 0, isolated private consumer directories removed even after failure. |

Rows fail or block on errors; never infer support from an unrun test. The runner returns failure if any required row fails or is blocked. It does not change runtime declarations or existing tests. Results from synthetic provider traffic do not establish provider or production qualification.

## Support policy pending independent evidence

| Matrix row | Required | Release status |
| --- | --- | --- |
| Node v22.14.0 + Node middleware / Hono 4.13.27 / Next 15.5.31, pg 8.23.1, pg-pool 3.14.0, PG16 | twice each | unqualified pending actual per-row evidence |
| Node 24 + same framework and driver versions | twice each | unqualified pending actual per-row evidence |
| Pooled cold start, local simulated app instances | every row | not hosted deployment proof |
| Vercel/Neon/Supabase managed combinations | independently deployed test and operator evidence | untested; not supported claim |
| Edge, Bun, Deno and other frameworks | full separate qualification | outside support claims |
| BullMQ / QStash | public exports resolve; optional actual queue is separate | no Redis qualification; QStash deferred |
| Real provider, registry staging, interruptions on external registry | separate authorized qualification and Task 047 | not attempted |

Exact runtime versions, PostgreSQL server version, framework tarball/driver versions, command exits, durations, package file inventory and hashes are generated from actual runs. The fixed group requires exact aligned package versions by default; the controlled mixed install does not qualify a preceding-minor window. A registry publication interrupted after one artifact must compare existing integrity and promote only a verified complete set. Task 047 owns the real staging/release rehearsal. No tag or publish command is part of this task.

## Independent reproduction

Use Node 24 / pnpm 11.25.0, authorized prepared Docker with pinned PostgreSQL 16 image locally, Node **v22.14.0** installed at a separate location, compatible Linux x64 native Next SWC, and a private store/evidence outside the checkout. Verify no other writer's resources overlap. The original repository tests are unchanged.

```sh
export RQXP043_NODE22=/absolute/verified/node-v22.14.0/bin/node
export RQXP043_STORE=/absolute/private/pnpm-store
export RQXP043_EVIDENCE=/absolute/private/compatibility-evidence
# Existing populated store; use RQXP043_OFFLINE=0 only for approved public dependency download.
export RQXP043_OFFLINE=1
bash tests/compatibility/run.sh
```

Correction 01 requires a fresh empty evidence directory; the private pnpm store
may already be populated. Both directory paths are resolved before writing and
must be disjoint, not equal to or nested inside or above the checkout. A failed
frozen install blocks every dependency gate (no implicit install); a failed
build blocks pack/lint/package/contracts/matrix/integration gates. Source-only
architecture and unit diagnostics run after a successful install even if the
build fails. A real Docker PostgreSQL 16 loopback probe gates the database
sections and official integration. The installed package matrix may still
exercise offline exports, CLI, declarations and local release controls without
the database, but such rows are explicitly blocked rather than full passes.
Each gate records its command, time, status and exit code; blocked gates were
not run and carry exit marker 77. Workflow paths use RUNNER_TEMP in a shell
step before use, not the unavailable runner context at job-level env.

Every installed alias invocation records the actual Node version, executable
and package entrypoint from inside the real launcher process; asserting PATH
alone would not detect a shim selecting a different Node. The runtime receipt
does not change the CLI or satisfy its behavioral assertions. Only the actual
pack's CLI outputs and mutations do that.

Standalone pure logic checks need no packages:

```sh
node --test tests/compatibility/*.test.mjs
```

The local rehearsal uses package files extracted from the frozen install for Next, its locked environment package and platform SWC to avoid metadata/registry fallback. These are clearly identified controlled local framework tarballs, not claims about an upstream release tarball. Ordinary fixed group archives are actual `pnpm pack` outputs. No live credentials, provider calls, changesets release or package publication. The dedicated workflow uses the full GitHub Actions commit pins observed in Group 28 CI (checkout, setup-node, pnpm setup); upload-artifact pin verified against its GitHub commit. Its ordinary pull_request and main push events have read-only contents permission and no secrets. CI artifact retention is 14 days. It does not change existing workflows.

### Documentation coverage boundary
The checked-in inventory identifies every fenced example in root/package-facing READMEs and CLI skill maintained guidance. TypeScript/TSX examples are compiled directly from the document text. The CLI commands represented by those examples run against installed local aliases, not the registry; root setup snippets are workspace gates. Explicitly uncovered: host-owned SQL pseudocode is not a standalone SQL program; owner/socket config shows placeholders requiring separate physical authority; deeper normative RFC/operations code blocks are explanatory and not all runnable snippets. The root README and docs retain historic scaffold labels; Task 043 does not own those files. Flag misleading support or stage language for coordinator review, rather than rewriting unowned documentation. No live installed CLI operation is inferred from a local doctor or syntax pass.

### Runtime-discovered fixture correction
The first actual runtime run reached the final financial assertion on the
consumer fixtures but failed because it counted all payment rows as recognized
money. Frozen core's claimCheckout creates the pending candidate via
preparePayment before provider I/O; saveCheckoutResponse updates only the
attempt to usable. A signed hint is not an independent verified capture.
The corrected fixture checks exact candidate, attempt, approved order/revision,
test/customer/account/remote identity and route fact before and after the hint
and restart, exact zero captured money and zero purchase side effects.
A pure negative control rejects duplicate, missing, captured, wrong-scope,
wrong-amount, wrong-attempt, wrong-route or side-effect evidence. The actual
Docker matrix must still pass on the corrected head; no production change or
relaxation of settlement assertions is made.

### Focused Next startup diagnosis (not a full green matrix)
The initial corrected financial-oracle run passed both Node and Hono lanes on
both runtimes; the Next startup probe failed before financial checks. The
earlier candidate's eight Node/Hono rows had reached the final financial
assertion; all four original Next rows failed the same startup barrier. The
intervening change did not alter the generated route, Next app configuration,
production build or launch arguments. The previous process discarded its child output,
so the exact cause is not established yet.

The diagnostic now captures bounded, sanitized child stdout/stderr, actual
exit code or signal, spawn errors and HTTP status/transport error counts. It
still requires the actual exact GET webhook route to return 405, from a live
production Next child, within the same 30-second readiness window. It never
logs the response body. It awaits the child close event on cleanup and removes
the private configuration even after startup/build failure. This is an
observability fix, not a claim that Next is now qualified.

For a focused fresh-consumer diagnostic after successful Node24/pnpm11.25.0
frozen install and build of this exact revision, run below with the already
authorized private store and exact Node22.14.0. Use separate fresh evidence
and probe directories. Keep the full runner unchanged for final acceptance.

```sh
# RQXP043_NODE22, RQXP043_STORE and RQXP043_EVIDENCE set as above.
# Frozen install and build must actually succeed before running this command.
test "$(node --version | cut -d. -f1)" = v24
test "$("$RQXP043_NODE22" --version)" = v22.14.0
test "$(pnpm --version)" = 11.25.0
docker image inspect postgres:16 --format '{{.Id}}'
bash apps/playground/test/recovery-a/docker-probe.sh "$RQXP043_EVIDENCE/official-probe" normal
grep -q 'Confirmed official PostgreSQL 16 loopback' "$RQXP043_EVIDENCE/official-probe/docker-loopback.log"
export TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1
export RQXP043_RUNTIME_READY=1
node tests/compatibility/matrix.mjs --diagnose-next
```

The focused command runs four actual fresh Next consumers: two on Node24,
two on Node22.14.0, plus independent artifact/set checks. Eight non-Next
rows are explicitly not run, and matrix-run-scope.json records fullAcceptance
false. A focused success is not a complete T31 or official repository gate.

### Frozen production-admission conflict exposed by actual Next diagnostics

On diagnostic head fa39d583, the verifier observed all four Next rows start
Next 15.5.31 successfully (example Ready in 494 ms), then repeatedly respond
HTTP 500 on the exact GET route with SDK VALIDATION_ERROR. The production
process itself stayed alive until bounded cleanup. This is not evidence of
successful checkout, settlement, or qualified Next production support.

Read-only trace of the frozen contract:
- packages/core/src/foundation/config.ts:1863–1870 explicitly rejects local
  deployment with a NODE_ENV=production marker, including environment=test.
  Existing frozen test packages/core/test/unit/foundation/config.test.ts:608–615
  confirms the negative policy.
- packages/core/src/interfaces/hosted-checkout/config.ts:27–32 requires local
  test deployment for synthetic-checkout-v1, so switching to deployed posture
  cannot authorize that synthetic provider start.
- packages/core/src/foundation/config.ts:1069–1118 also requires deployed HTTPS
  standard-port non-loopback origins; this fixture's plain loopback origin
  deliberately qualifies only for isolated local/test use.

A separate installed child exercises this exact production marker, proves
local synthetic configuration is denied, proves deployed test configuration
without the synthetic binding constructs successfully, and proves adding that
binding back is denied. It uses a reserved invalid HTTPS origin as
configuration data only, does not send to it, and confirms no synthetic
provider requests. The actual Next child separately records its runtime
NODE_ENV marker and validation-denial class, then still runs the original
405 gate. This is a diagnosis of the fail-closed condition; do not count a
successful negative control as a successful positive Next row.

The verified original logs resolve the apparent discrepancy in early progress
reports: all four Next runtime logs on 8b93b44 failed readiness at line 51,
and only the eight Node/Hono rows reached the payment-count assertion at
line 131. All four Next rows on 0164a5e likewise failed startup. Both original
and retry outer scripts unset NODE_ENV/VERCEL and the consumer matrix
filters inherited NODE_ENV; no Next production success was observed.
Do not set Next's NODE_ENV to test, manipulate the SDK environment, rewrite the
generated route, switch to dev server, disable validation, invent provider
authority, or change frozen production code to force a pass. A genuinely
qualified production checkout/recovery capability would require a separate
owner/coordinator-reviewed design with real deployed authority. Neither
deployed-constructor success nor local signed-webhook simulation substitutes
for all required Next transaction, checkout and recovery evidence.

The full matrix still records failed Next positive rows if the original 405
gate fails. A focused next-only run can give exact installed denial receipts;
the acceptance result remains incomplete until an authorized capability
exists and positive runtime rehearsals actually pass.

## Correction 02 (supersedes the earlier Next runtime plan)
See tests/compatibility/NEXT-CORRECTION-02.md for exact original-to-new matrix
mapping, strict real production-admission negative, supported real deployed/test
Next routes without synthetic start and separate positive real local Next
development. Both actual Node runtimes must be exercised twice from fresh
consumers. The full positive deployed start requirement still explicitly fails
with the owner design blocker. No NODE_ENV override, no fake SDK, no arbitrary
500 success, no frozen product changes. See the separate capability design
proposal and evidence-transfer commands. Verify all actual generated evidence
ZIP members before deleting the source evidence.

## Option A Offline 02 — independent owner path (review candidate)
This candidate introduces a distinct **offline-only** installedCheckout selector (existing checkoutStart type unchanged), not a live/sandbox or managed-host qualification. The default SDK, CLI templates and local/test synthetic guards remain unchanged. The selected lane is one-time USD US Stripe card payment for an existing prelinked customer, no guest/cart/credits/subscription/conversion or other rail. Independent owner service and root-provisioned trust are prerequisites; absent service or mismatched identity is fail-closed. Full positive proof requires actual owner/DB/provider/recipient observations, not an unsupported route or a synthetic marker.

Provisioning: the Node24 installation owner runs under a distinct nonroot UID, with control/journal/witness private files and its own credential files. Root provisions a read-only fixed `/etc/rooqx-pay/checkout/<installation>.json` manifest containing project, nonce, socket path, owner/runtime UID and group, CA/client cert paths and exact server pin; root-owned CA/cert in the same directory; runtime-only client key. The checkout-only socket is under root-owned `/run/rooqx-pay` and a dedicated owner-owned 0750 directory/0660 socket. Existing general operations 0700/0600 policy is unchanged. No public endpoint or trust-anchor argument is accepted. Runtime authenticates owner readiness before new writes; every action reauthenticates peer, current grant and version, independent qualification, database and restore identity, actual role/migration and recovery eligibility. A deployment owner must explicitly permit bounded read-only migration history metadata (version, name, checksum) to the restricted runtime role; absence or drift denies checkout. This is existing optional diagnostics authority, not a change to migration/grant defaults. The disposable fixture proves history unavailable before the independent owner grants those three columns and verified afterward; no history writes are authorized. Separate checkout permissions never inherit from doctor/plan/vault/webhook-test. Owner is confined to a loopback-only namespace for Offline02; actual official sandbox needs separate review.

The owner executes the unchanged common checkout claim and exact immutable wire fact in one transaction, reserves independent first-send journal after final commit, uses actual Stripe adapter and strict normalized expiry evidence; no automatic retry or alternate first-send path. Original/saved redirect and recovery require current exact scoped facts and independent send journal. Existing common reconciliation/settlement and signed inbox own financial effects. Unknown without usable provider ID remains reviewable/blocking. Provider receipt/entitlement/delivery are never inferred from browser navigation. Raw signed Stripe webhook is bounded and forwarded over authenticated checkout-only transport; no injected SDK parser or transport for this lane. Root-owned fixture provider/recipient and separate owner executable are inaccessible from runtime-controlled files.

The complete matrix retains original supported/denial rows, and adds separate fresh packed positive rows for Node, Hono, Next on exact 22.14.0 and 24 twice. Each positive row runs hosted, custom, redirect and lost-ACK in separate official PG16 network-none disposable containers, with both real runtimes and separate UID fixture processes. Actual built Next production routes retained; no NODE_ENV manipulation. Independent provider state, signed webhook and actual API-read settlement, durable receipt/grant/hook and recipient are required. Missing evidence, failed child or cleanup fails the row. The network response bridge is synthetic only; no real TLS/provider qualification. D09/D10 are separate unrehearsed release gates. Record actual pass/fail/blocked results in the return evidence; this description is a test plan until executed.
