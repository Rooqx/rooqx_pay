# Verified receipts and local access

Only an authenticated server pay.checkout.getSession using the exact
customer ID, session ID, order reference and revision, or the verified
onPaymentSucceeded receipt hook, is purchase authority. Never accept a
receipt sent by a browser. The callback and read authorization both bind
the exact installed project, test/live mode and customer. Do not expose the
receipt, customer identifiers or bearer capability through public polling.

```ts
import type { Pay, Receipt, SessionInput } from "@rooqx-pay/core";

export async function readReceipt(pay: Pay, ownedSession: SessionInput): Promise<Receipt | null> {
  return (await pay.checkout.getSession(ownedSession)).receipt;
}

export async function mayAccessFeature(pay: Pay, ownedCustomerId: string, feature: string) {
  return pay.entitlements.check(ownedCustomerId, feature);
}
```

Both arguments must be resolved under the host's authenticated ownership
rules, not directly from request fields. Check entitlements locally on the
server at the point of access; never infer access from provider status,
a browser flag, subscription label or cached redirect. Read credit balance
locally, and deduct for each usage event with a stable command identity.
Core owns purchased credit buckets, entitlement grants and paid subscription
coverage; do not call credits.grant after payment. Manual credits are
separate authorized non-purchase adjustments.

## Exactly one merchant effect

Wire hooks.onPaymentSucceeded to an application-owned durable receipt
consumer. Core delivers through its persisted outbox; the host must support
repeated deliveries and crash recovery. Use one merchant database transaction
with database uniqueness on receipt ID (scoped) and fulfillment per stable
order root across revisions. Do not acknowledge the hook until commit.

Pseudocode for the merchant database (these are not SDK methods):

```text
BEGIN
lock order by scoped root
compare verified receipt project, environment, customer, reference,
  revision, payment identity, currency and total against own records
if mismatch: stop delivery; durably record review through failure path
claim receipt ID using unique constraint; duplicate is a no-op
if reservation expired, cancelled, stock lost or already fulfilled:
  record review once; keep money fact; do not dispatch
else:
  consume reservation once
  record paid and payment ID
  insert fulfillment task with unique scoped order root and receipt ID
COMMIT
```

Use the same consumer for authorized server receipt reads and hooks. If
a receipt is a duplicate, inspect its already-recorded outcome; never
create a second task. Remote delivery or download entitlement needs a durable
task and stable fulfillment identity; reconcile ambiguous carrier/email
outcomes before retry. Downloads use short-lived links after server access
checks.

Abandonment releases stock once but does not erase a sent attempt. Late
payment, surplus capture, stock loss or cancellation retains the money fact
and opens explicit review; hold shipment pending re-reservation or reviewed
refund. Never silently discard a second charge, issue another grant, or
mark a refund successful before verified confirmation.
