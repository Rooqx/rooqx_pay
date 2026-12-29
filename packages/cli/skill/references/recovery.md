# Safe recovery and operations

Treat timeouts, lost acknowledgements, pending results, interrupted
transactions and unavailable evidence as distinct from confirmed failure.
Persist the original command and exact terms before external effects. Read
back using authenticated local state, the qualified reconciliation service
and the same business identity; never blindly resend or mint a new key.
Keep uncertain refund capacity reserved. Refund create returns recorded
status, not proof of provider acceptance. An authorized read with customer,
payment and refund IDs may show pending, uncertain, needs_attention or
terminal status; escalate unclear outcomes to the owner instead of overriding
settlement. Keep independent dispute and refund states; quarantined means
mismatched evidence, not an ordinary timeout.

Use the explicit installed scheduler/recovery binding only if the
installation owner has qualified the existing scope-bound service, current
restore nonce, transport and recovery authority. The generated scheduler is
disabled otherwise. No synthetic empty-success callback. Protected POST
/api/pay/cron/reconcile uses RQXP_CRON_SECRET; separate scheduled GET
/api/pay/scheduled/reconcile uses CRON_SECRET. Use distinct keys; never
trigger reconciliation merely as an authentication or health probe.
A cancelled response does not undo a committed effect.

## Owner configuration

Keep the checkout signing key, temporary data encryption key, vault, provider,
status, cron and standalone ROOQX_ADMIN_SECRET independent. Admin is disabled
by the scaffold; never expose access checks or credentials in the browser.
An embedded dashboard must enforce server-side scoped actor permissions on
every direct action. Use RooqxPayDashboard only with its actual installed
matching dashboard package and authorized backend, not as payment authority.

ENCRYPTION_KEYS is an ordered comma-separated list of unique positive
version numbers and distinct canonical 32-byte base64 keys, newest active
first. ENCRYPTION_KEY alone is version 1. Do not combine forms or retain
ENCRYPTION_KEY_PREVIOUS. Before converting an old keyring, inventory actual
ciphertext versions, verify independent recoverable backup and revocation
history, map actual versions (never guess from order), remove old variables
and verify decryption under the privileged authority before rewrapping.
Rotation is bounded and separately authorized; don't retire keys based on
partial counts.

Only installation operators may run migrations, plan application or vault
rotation. Use doctor for local checks; installed doctor requires explicit
private mTLS Unix-socket authority, and reports missing evidence separately.
Use dedicated schema-owner credentials for an explicit migration, never the
runtime login; reconcile unknown commits against migration history before
retry. Plan recovery reads back the same approved immutable revision and
command without sending again. A partial deployment or mixed package version
must not proceed with writes. Do not publish, promote, deploy or enable live
traffic from these examples.

For offline synthetic webhook evidence only, the local CLI supports:

```sh
pnpm exec rqxp webhook-test --fixture --mode test --provider stripe --json
```

This exercises a loopback parser fixture, not your merchant's durable
endpoint, live provider, account identity or financial settlement. No
external destinations or live mode. Keep credentials and customer data
out of verification logs and review packages.
