# Task 042 Option A · test-only installed recovery

This harness is a private, disposable integration composition, not a deployed
service, public API, provider qualification, or production payment feature.
Every provider operation is synthetic. No production files or existing tests
are changed.

## Run

Use Node 24 and pnpm 11.25.0, a **separate clean checkout of this branch**,
an authorized prepared private dependency store, an isolated Docker daemon
with official PostgreSQL 16, and unused permitted loopback ports 30420–30429.
Do not share a checkout or running database with the frozen verifier.

```sh
export RQXP042_EVIDENCE=/absolute/private/evidence
export RQXP042_PNPM_STORE=/absolute/private/pnpm-store
bash apps/playground/test/recovery-a/RUN.sh docker
```

The runner performs the frozen install, build, lint, architecture, package,
unit, contracts, dashboard, merchant and packed SDK checks, disabled production
catalog control, real Docker loopback admission, an actual normal and forced-early-exit probe (each verifies its own recorded anonymous volumes and container are absent), both fresh focused runs and
the official full integration suite. Only set
`RQXP042_ALLOW_LOCKED_WARM=1` if public locked dependency downloads have
been explicitly authorized. If the frozen installed pending script needs
native PostgreSQL binaries, supply the verified PG16 bin/share directories
below. The script has no permission to create or resume a cloud host.

For **supplemental** native PostgreSQL 16 (not official Docker evidence), use
the existing unchanged native provisioner and run the same integration
assertions twice:

```sh
export RQXP042_PG_BIN=/absolute/verified/postgresql/16/bin
export RQXP042_PG_SHARE=/absolute/verified/share/postgresql/16
bash apps/playground/test/recovery-a/RUN.sh native
```

Focused iteration after building:

```sh
pnpm --filter @rooqx-pay/core exec vitest run --config vitest.config.ts --project integration test/integration/rqxp042-recovery/recovery.test.ts
# supplemental native instead of Docker:
pnpm --filter @rooqx-pay/core exec vitest run --config ../../apps/playground/test/native-core.config.mjs test/integration/rqxp042-recovery/recovery.test.ts
```

Native PG16 changes only the database provisioner using the historical
configuration. The test observes the actual database clock and waits for
the coordinator's original refund leases, without SQL aging, fake timers,
or shortened lease settings. Allow several minutes per scenario. Each
scenario creates fresh databases/roles and private merchant, provider,
approval, journal, carrier storage. A successful cleanup must close every
fixture session and stop its own PostgreSQL server before removing its
private directory. Never prune another run.

## Ownership and evidence

* Core integration owns `slice2Runtime`, actual privacy activation, restricted
  runtime/cleanup/operator/journal logins, independently verified credential
  scope, existing recovery lease/cancellation logic and the real refund
  first-dispatch worker. Only the synthetic provider and real domain owners
  mutate financial state. The privileged setup connection creates the
  installation roles, account, version and synthetic identities, and never
  inserts or updates purchase/settlement/refund/receipt/grant rows.
* `Authority` owns a separate SQLite journal. At admitted checkout start,
  the owner reads the exact committed attempt/customer link **once**, before
  journaling the independent provider start. Provider metadata thereafter
  comes only from its journal; no read invents capture or refund success.
  Independent capture permits and refund permits are single-use. Refund
  completion and reversal are separately recorded after the first dispatch.
  Every provider fetch is captured in-process by the strict synthetic
  Stripe wire responder; no real HTTP/DNS fallback exists. The real Stripe
  adapter processes the wire and signed raw notifications.
* The merchant uses its actual public built SDK and actual app route
  handlers over a private HTTP listener. This test-only adapter does not
  claim to verify Next.js deployment or browser policy. The guest catch-all
  does not expose the scheduler. The owner invokes the actual SDK
  authenticated POST/GET scheduler handlers with different secrets.
* One scheduler polls the real shared hook outbox. It owns the `sdk`
  destination and calls the genuine merchant `Store.recordReceipt` only
  after a scoped, authenticated **public SDK receipt readback** matching
  the claimed envelope. This is not a nested SDK `deliverHooks` poll:
  that would preclaim the same row. The test driver retains the synthetic
  authenticated guest cookies for the real request authorization context.
  Separate review/refund event kinds have a real, durable test-owner
  notification recipient, keyed by exact event and delivery identity.
  Unexpected kinds fail, not silently ACK. A lost merchant callback ACK
  occurs after its real durable write; replay uses the same delivery ID.
  After success hooks have drained, the owner hands off to actual
  `worker:once` serially. The worker's SDK poll must report zero claims
  before processing real queued or unknown carrier tasks. The lost carrier
  fixture exits a separate process immediately after the actual synthetic
  carrier commit. The normal worker then recovers via lookup, not resend.
* The return controller first commits the merchant's immutable reservation.
  A private independent approval journal admits only the exact recorded
  intent; the public SDK reserves and the core owner independently
  authorizes the same stored refund before its one-use claim. The Stripe
  adapter independently correlates the exact refund; reads never send.
* A second genuine synthetic charge and a genuinely wrong-scope observation
  are different from duplicate delivery. The former must preserve money
  and require review rather than creating another receipt; the latter must
  remain unfulfilled with review, not be assumed correlated money. A
  short-lived physical order uses the merchant's real explicit approval
  clock parameter, then real expiry and independently admitted late
  capture. The genuine receipt is retained while the merchant does not ship
  a released order. Pre-start presentation cancellation uses the actual
  domain close operation, not a direct state update.
* Reopening the exact installed runtime, its SDK database connection and
  external journal proves durable replay. This is a lifecycle restart
  within the dedicated integration process (the carrier crash and worker
  run are separate OS processes). It is not an installed production
  process-supervisor or browser recovery qualification.

Only independently verified synthetic financial effects are counted. Logs
contain aggregate counts and short redacted resource suffixes, not private
stores, bearer material, signing keys, SQL connection strings or raw event
payloads. The frozen zero-settlement tests and production safeguards remain
unchanged. Coordinator review, any unresolved product authority seams and
the official Docker gate remain separate acceptance decisions.

## Notification and Docker cleanup correction (C01)

The lost-refund scenario identifies the actual refund success delivery using
its durable event key, delivery key, refund and payment. Its real recipient
commits one notice before an intentional interrupted scheduler ACK. A
read-only checkpoint captures its exact failed/claimed row. The same
installation reopens against the durable stores; the original owner, through
the existing authenticated scheduler, retries after the real due/lease clock.
The recipient has one effect and two observed invocations for the same keys.
Attention is independently correlated to its actual refund, payment and
review case. The unresolved case still fences the next reservation. The
notification journal verifies every delivered row's identity and all
three scenarios drain the exact rows before deliberately fencing restore.
No rows or lease dates are edited, no callback returns invented success.

The Docker probe uses a unique fixture label/name and records only the
container ID and owned mount volume names, never full inspect or credentials.
Both normal and deliberate early exits run the same EXIT trap, requesting
anonymous-volume removal with `docker rm -fv` and checking the exact
container and volumes are absent. Cleanup failure is nonzero, including
a volume leak or inspection/check failure. The runner requires the early
exit code 75 and successful cleanup before using the host override. No
global prune/removal or unrelated volume operation exists. The separate
`docker-probe-cleanup.test.sh` exercises shell control flow with a marked
**simulated** Docker CLI and loopback response, including a deliberately
retained volume. That test is not a Docker runtime or PostgreSQL result:
real Docker normal/forced/official integration remain mandatory when available.
