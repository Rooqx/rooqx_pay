# Rooqx Studio · Task 042 merchant playground

A deliberately local, single-host, synthetic store. It illustrates the
merchant's responsibilities beside Rooqx Pay; it is not a second financial
engine. Only `apps/playground/**` is changed. No dependency is added.

## Browse the production build safely

Node 24 and pnpm 11.25.0. From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm build
export RQXP042_ORIGIN=http://127.0.0.1:30420
export RQXP042_STORE_DIR="$(mktemp -d /tmp/rqxp042_store_XXXXXXXX)"
chmod 700 "$RQXP042_STORE_DIR"
pnpm --filter @rooqx-pay/playground start --port 30420
```

Open the loopback URL. Browse three seeded products, add quantities, choose
a presentation, approve the immutable revision and reload your private
order. Catalog mode never initiates a payment. No configured DB is needed.
The server calculates USD cents: line gross minus fixed line discount plus
10% tax rounded down once per line. Shipping is 800 cents on physical
orders; no shipping tax in this illustrative catalog. The displayed draft
subtotal is not the approved total. The store enforces an immutable
revision; changing any item or presentation after approval is denied.
An unresolved/expired root cannot be replaced. A verified paid root admits
an explicit separate purchase, with a separate stable command.

**Core boundary:** the frozen SDK explicitly rejects local deployment in
`NODE_ENV=production` (and Vercel/live posture). The built production
example therefore always remains catalog/approval-only, even when an
installation module is specified. Do not set misleading runtime markers or
relax that validation. The actual synthetic checkout integration is run in
the supported local Next development posture. The coordinator must decide
any future deployed synthetic qualification in the core owner's scope.

## Qualified local SDK path

Use `test/run-native.sh` for a reproducible native PostgreSQL 16 test;
the runner requires actual PG16 binaries/share files and a prebuilt core.
It starts a fresh SCRAM-protected disposable engine on loopback port 30429,
runs the public `migrateInstallation` for all seven migrations, seeds only
synthetic installation identity/account/credential/customer metadata, and
runs the local Next development entry point on 30420. It never inserts
payments, receipts, entitlement grants, refunds or settlement records.
The fixture's independent SQLite journal holds the exact synthetic dispatch
references and nonces. Its synthetic HTTPS sentinel is never contacted.
No transitive pg import: the owner setup and read-only verification use the
actual `psql` binary; the app uses public installed package exports.

```bash
export RQXP042_PG_BIN=/absolute/path/to/pg16/bin
export RQXP042_PG_SHARE=/absolute/path/to/pg16/share
export RQXP042_EVIDENCE="$(mktemp -d /tmp/rqxp042_evidence_XXXXXXXX)"
bash apps/playground/test/run-native.sh
```

The installation path is an **absolute server-owned .mjs file** specified
by `RQXP042_INSTALLATION_MODULE` in an authorized local test process.
It exports `installation` with a restricted loopback runtime PostgreSQL URL,
one verified project/test account, current privacy installation/nonce,
explicit synthetic `CheckoutStartBinding` (qualified account, method,
currency, limits, origins, independently durable nonce reservation, test-only
transport), independent status admission and optionally signed webhook
adapter/admission. `provisionGuest(randomMerchantActor)` must return an
independently mapped, exclusively allocated already-installed UUIDv7
customer. The app replaces the binding's `withApproval` and SDK authorize
callbacks with the actual SQLite approval/guest fence and verified receipt
consumer. Never accept this configuration, any actor, customer, URL, price,
key, credential, nonce or provider selection from browser data. The example
refuses non-loopback runtime URLs and lacks any live mode. The fixture
returns a synthetic HTTPS sentinel, not a working provider page. The
application does not create an installed recovery service, and signed
intake/redirect/poll is not capture proof.

Separate private `rqxp042_*` directories (mode 0700) must be used for
each run and each installation epoch. No DB or credentials are checked in.
The SQLite store is merchant-only, scoped to one installation (or catalog
mode), and permissioned to the local process; no migrations to a deployed
store, joint-restore guarantee, multi-host lease, live cart replacement,
guest-account linking, or production retention program is claimed. Use a
new isolated directory to reset. Stop only one's own process; remove only
that run's directory. Do not remove an existing merchant directory to
resolve a real ambiguous payment.

## Receipt, fulfillment, returns and access

- Guest cookie is random 256-bit, HttpOnly, SameSite=Strict, 30 minutes;
  backed only by a digest. HTTP loopback-only example, no deployed cookie.
  Guest creation is bounded in a transaction. Every order/checkout link
  belongs to that private guest. Exact Host and Origin are enforced before
  requests. Old guest links are denied, including protected core forms and
  status URLs. Do not log capability paths; Next request logging is disabled.
- One 10-minute stock reservation per approved root. SQLite write
  transactions release expiry and reserve inventory atomically. Core
  receives the precise persisted item/tax/shipping/features allocation,
  scope and stable command. The core final cutoff and merchant admission
  fence both apply. A real capture after release is retained and held for
  merchant review. A distinct duplicate receipt or inconsistent evidence
  is not fulfilled. A core capture with no receipt (quarantine/excess
  capture) stays in core's existing review path; this public API does not
  project such captures into the merchant. A real installation needs that
  independent reconciliation path.
- Worker: set the same `RQXP042_STORE_DIR`, installation configuration,
  and separate private `RQXP042_CARRIER_DIR` named
  `rqxp042_carrier_<unique>`, then `pnpm --filter @rooqx-pay/playground worker:once`.
  It calls public `deliverHooks`, claims committed receipt-based deliveries
  before dispatch, and uses an independent synthetic carrier journal.
  Unknown acknowledgement means lookup only; missing evidence stays unknown.
  No actual carrier/email service is contacted. Browser refresh can only
  consume a non-null authenticated SDK `getSession` receipt.
- Returns reserve exact original per-line cumulative integer allocation;
  pending/unknown/reversed reservations stay held. Definitive failed
  observations release capacity for a new command. Contradictory terminal
  observations persist a review and stop new merchant returns. An external
  merchant-owned `approveReturn` callback must independently approve
  eligibility/physical return or digital policy before the server calls
  public `refunds.create`; without approval the request is held locally,
  not sent. Refund readback uses the same payment/return identity. No
  automatic restock or settlement writes.
- The two downloads share `studio-library` and distinct product feature
  keys. No merchant grants exist. Every download request rechecks both
  core entitlements from the authenticated customer; a browser status,
  return, local order or cached flag cannot authorize a download.
- Production browser testing uses a built app in catalog mode. The browser
  harness is `test/browser.py`, using separately installed Playwright and
  an already available browser, with no repo dependency. Run with
  `RQXP042_RUN_BROWSER=1 bash apps/playground/test/run-prod.sh`, or set
  `RQXP042_ORIGIN` and `RQXP042_EVIDENCE` and run it against an authorized
  local qualified installation on fresh data. It blocks all external requests
  and explicitly intercepts the synthetic checkout sentinel in memory.
  Desktop/mobile screenshots are written only when a browser actually runs.

## Verification commands

```bash
pnpm --filter @rooqx-pay/playground lint
pnpm --filter @rooqx-pay/playground build
pnpm --filter @rooqx-pay/playground test:merchant
RQXP042_EVIDENCE=/absolute/private/evidence bash apps/playground/test/run-prod.sh
pnpm test:integration # official Docker PostgreSQL 16 gate
# Supplemental actual native PostgreSQL 16 (not a Docker gate):
cd packages/core
pnpm exec vitest run --config ../../apps/playground/test/native-core.config.mjs
```

The supplemental native configuration preserves frozen core integration
tests, assertions, test/hook deadlines and sequential execution; *only*
container provisioning is substituted with actual isolated SCRAM PG16
servers. Do not call its output Docker evidence.

Merchant fixture tests inject typed receipt/refund DTOs ONLY at the
merchant server boundary (test doubles, not engine captures). They use
the actual SQLite implementation and independent processes including
pre/post-commit exits and carrier-lost-ack recovery. The actual SDK
integration is independent: real PG16 checkout and protected dispatch,
duplicate signed intake and status, no false receipt. Frozen core tests
exercise actual settlement, duplicate hook/poll and source-linked refund
grant removal. A public deployment-owned verification/recovery binding
is still needed to connect an actual verified synthetic capture to this
merchant end-to-end; do not write engine settlement tables or import
internals to manufacture that proof.

### Repeated return requests (Correction 01)

The customer explicitly selects **Start a return** or **Start another return**
before editing an unsent draft. **Record new return request** commits that
intent once. The server derives the non-authorizing command from the order and
last durable return; it compares that predecessor inside the same SQLite
transaction as the original cap/allocation checks. Another tab using the same
generation either replays the exact request or receives a conflict. Failed
validation, a timeout or another ordinary click never advances the generation.

Before sending, the browser stores only the non-secret order-scoped command,
predecessor and exact item/quantity/shipping terms in localStorage. It never
stores a guest cookie, provider key, payment/refund authority or receipt proof.
Reload and another tab reconcile against the authenticated server record; a
changed or expired guest cannot read another guest's orders. If same-order
browser storage is lost, a committed server record still carries its original
terms and is retryable. Uncommitted intent is never claimed as a refund.
Unknown or corrupted local intent blocks new initiation until reconciliation.
A conflicting tab's record must be acknowledged explicitly. Browser storage
failure disables submission; no replacement ID is manufactured.

The authenticated order projection includes each recorded request, original
allocation and state, unallocated quantities/shipping and order-wide review.
The customer workflow permits a separate generation only when all earlier
requests are definitively succeeded or failed and eligible item quantity
remains (shipping may accompany an eligible item). This intentionally serializes
customer intent on an order while the existing lower-level merchant allocation
continues to protect overlapping/out-of-order independent returns. Pending,
reversed, review-required and missing-approval requests remain held; a known
refund ID is checked, not resent. A definitive failed refund permits a new
explicit command with the released allocation. Core public refunds remain sole
financial authority; no approval callback means no SDK refund call.

Run `pnpm --filter @rooqx-pay/playground test:merchant` for the actual
SQLite and browser-controller tests, including independent process/tab races,
lost responses, exact 1613/1612/1613 residual and final exhaustion.
`test/return-browser.py` exercises the actual DOM on desktop and mobile using
a **separate stdio merchant test fixture**, never a test route or fake installed
payment. It intercepts only the shop DTOs in its browser context and never
contacts a provider. `RQXP042_RUN_BROWSER=1` runs it together with the original
browser harness; screenshots are evidence only after actual execution.
The new fixture does not qualify installed settlement, delivery, refund or
entitlement behavior. That still requires the separately scoped installed
public verification/recovery service and independent merchant approval.

Legacy tuple keys in old sessionStorage are not next-generation authority.
Existing committed rows are projected with their original IDs/terms and can
be retried exactly; the corrected customer API requires the predecessor.
No old pending browser request can enter that API without reconciliation.
No schema reset or engine writes are needed.
