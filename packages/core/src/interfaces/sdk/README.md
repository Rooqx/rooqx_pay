# Server SDK (Task 035)

This implementation composes the existing installed PostgreSQL commands, not
a second ledger or settlement path. Never import it into a browser or pass
browser-supplied prices, customer IDs or scope as authorization. A host must
load the authenticated user's exact persisted order and compare every field
with the authorization request, including the selected account, effective
currency and amount, resolved pack units/reversal policy, features, exact
basket, reservation, presentation, destinations and resolved command key.
Return null on mismatch or uncertainty. The authorization callback sees
these validated effective fields (including `approvedProvider`,
`approvedAmountMinor`, `approvedCurrency`, `terms` and `commandKey`) in
addition to the checkout input. See the executable synthetic
`test/integration/sdk/host-example.ts`: the authenticated quote builder
persists an approval independently of checkout; the callback re-reads it
for the authenticated principal on every attempt, including replay.
Never persist a quote by copying the incoming checkout request.

Construct with a PostgreSQL URL (owned pool; local URL must actually log in
as the installed runtime role) or an injected runtime pool (host owns its
close). Specify the installed default project ID, environment, schema,
installation ID and current readiness nonce from the restore coordinator.
Do not give the SDK the schema owner, worker, journal or operator credentials.
The caller must fence writers during restoration. There is no implicit
migration or provider onboarding.

```ts
// Server-only; the host helpers are application code.
const pay = createPay({
  environment: "test", deployment: "local",
  database: runtimePool, projectId: installed.projectId,
  privacy: { installationId: installed.id, readinessNonce: installed.nonce },
  appOrigin: "https://shop.example",
  allowedDestinations: ["/receipt", "/cart"],
  providers: [{ provider: "stripe", accountId: verifiedAccountId, merchantRef: "acct_synthetic" }],
  routing: { byCurrency: { USD: "stripe" } },
  authorize: async request => host.authorizeExactPersistedIntent(request),
  hooks: { onPaymentSucceeded: receipt => host.atomicReceiptAndOrderCommit(receipt) }
});
const order = await host.requireOwnedReservedOrder(request);
const checkout = await pay.checkout.create({
  mode: "payment", customerId: order.customerId,
  order: { reference: order.id, revision: 1 },
  amountMinor: order.totalMinor, currency: "USD",
  idempotencyKey: order.checkoutCommandId,
  successUrl: "/receipt", cancelUrl: "/cart"
});
```

The checkout link is an expiring local capability for the later hosted
presentation. The reference is the merchant order reference, not proof of
a charge. Replays of an identical authorized intent use the same session;
only the bearer hash is stored and the new link is freshly random. Never log
the URL. Use the exact server-authorized customer, session ID, order reference
and order revision on getSession. A non-null server receipt is the only
purchase authority. The browser status is presentation-only. Core owns
purchased credit lots and paid coverage. The synthetic host fixture uses
separate unique receipt and order-fulfillment constraints with one commit;
remote delivery must use an independently reconciled durable task.

## Fail-closed boundaries

- Only initial order revision is prepared; a different command cannot
  create a replacement for the same root. The replacement admission protocol
  must verify prior attempts and immutable merchant revision before enabling
  repricing. The immutable policy hash binds account, presentation and exact
  destinations; host storage retains the values. Task 036 must recheck the
  hash against the host approval before starting: resolve the exact persisted
  approved order revision, command, owner and merchant account; canonicalize
  and allowlist the two stored destinations and presentation, then recompute
  SHA-256 of JSON.stringify([accountId, provider, successUrl, cancelUrl,
  presentation]) and compare the immutable policyRef. Compare the actual
  immutable terms hash and reservation/lifecycle state as well. A browser
  token cannot supply or replace this approval. Mismatch/expired approval
  must refuse start before any provider mutation.
- Subscription checkout and redirect initialization are unsupported:
  ordinary start refuses subscription mode (Task 034) and there is no
  public protected start/qualified first-send composition. No conversion
  command is exported. Custom or hosted link preparation does not send.
- Configured absolute purchase terms, manual credits, and cardless trial (pin planRevisions to the installed immutable revision)
  lifecycle use the existing domain. Pack-relative expiration requires a
  defined stable cutoff; no invented payment-time or session-time policy.
  Native trial extension/cancellation require qualified transport services.
  Refund creation reserves capacity and reports the persisted status; it
  does not claim that a provider accepted it or resend after uncertainty.
- Provider registrations select verified installed account rows; they are
  not substitute credentials or independent scope proofs. Subpath factories
  retain their existing required qualified options. A supplied verified
  webhook adapter can receive raw signed intake, with explicit distributed
  admission; it does not perform capture or settlement itself. No default
  credential, live provider qualification, or automatic API fallback.
- Cron and scheduled GET use a trusted, explicit installed service binding.
  Disabled routes deny; enabling either without the binding fails startup.
  Status is local only; explicit pull verification is rejected. Keep the
  existing Slice 3 scheduler and recovery workers until the full installation
  is qualified; no automatic replacement or provider activity.
- Lifecycle receipt hooks use the existing durable outbox. Other hook
  event types remain with their current qualified runtime, not dropped or
  silently acknowledged. No admin operation is mounted by the SDK.
- Reference prefix override is refused until the underlying start/reference
  caller binds it; the installed default remains rqx. See HTTP README for
  Node, Hono, Next, separate scheduled GET and downstream boundaries.

F28: provider-adjustment state names and separate refund/dispute status are
unchanged. Use ENCRYPTION_KEYS with ordered positive unique versions and
32-byte base64 material, or ENCRYPTION_KEY alone for version 1. Never
combine formats or ENCRYPTION_KEY_PREVIOUS. Inventory actual ciphertext
versions and verify a backup before conversion, then put the current
version first and test decryption. Never expose key material in output.

## Trusted installed scheduler binding

A host installation that already owns the scope-bound recovery service can
mount the common scheduler without disclosing any of its worker, journal or
operator connections to the SDK. This is trusted server composition, not a
browser option, transport resolver or proof that an arbitrary callback is safe.
The installation owner must bind the actual reconcile function to the same
database, project, environment, installation ID and activated restore nonce.
Supply the already bound function (an arrow or bound callable). Never accept
the binding from request data or use a synthetic empty success.

```ts
import { createPay, type PayConfig, type RecoveryBinding } from "@rooqx-pay/core";
// installedRecovery is the actual existing scoped recovery service from
// the trusted installation owner; it retains its own lifecycle/authority.
const recovery: RecoveryBinding = {
  projectId: serverConfig.projectId,
  environment: serverConfig.environment,
  ...serverConfig.privacy,
  reconcile: installedRecovery.reconcile
};
const config: PayConfig = {
  ...serverConfig, recovery, cron: { enabled: true }, vercelCron: { enabled: true }
};
const pay = createPay(config);
export const POST = pay.nextHandler().POST; // /api/pay/cron/reconcile
// Export this GET from a separate /api/pay/scheduled/reconcile module:
const scheduledGET = pay.scheduledHandler();
```

The SDK compares exact binding metadata at startup, checks its own installed
epoch immediately before and after the call, forwards only a combined
request/shutdown AbortSignal, and validates the redacted summary. The existing
service owns its 30-second budget, reserved time, account cooldown, rotating
job leases, payment/recovery guards and independent restore/cleanup fencing.
Wrong or cross-route secrets are rejected before service admission. Cancelled,
stale or failed requests return a redacted 503. A cancelled response does not
undo a transaction the existing runtime already committed. Close the SDK to
cancel its requests; the host closes the installed recovery service itself.
The public binding does not construct or qualify the protected service; full
installation wiring and live rail qualification remain explicit blockers.
