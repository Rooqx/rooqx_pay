# Internal refund reservation primitive

Authorize the operation and select the project, environment, customer and original
payment on the server on every invocation, including replay. These helpers take a
pinned caller-owned transaction and contain no provider transport. They are not
SDK exports or the later refund service. Use the restricted runtime role.

`reserveRefund` accepts a durable business key and optional bigint amount in the
payment currency's minor units. Omission resolves the remaining capacity once.
For 100 captured, 25 confirmed and 20 unresolved it reserves 55. Explicit 55 is a
different intent from omission. A request with the same owner/key and changed
payment, currency, amount intent, credit election or named destination conflicts.
Actor attribution can change between authorized replays. Inputs are copied before
I/O. Opaque business, actor and destination handles must never contain PII,
credentials, bank details or bearer URLs.

The private `refund-reservation-v1` namespace in `idempotency_keys` identifies a
**local reservation**, not the remote refund command. Its version 1 digest hashes
a fixed JSON array of approved intent. It completes with the reservation in one
transaction and therefore needs no renewable command lease. The namespace is
separate from the orchestration command engine and has its own fixed digest
schema; callers must not claim it through that engine. Outer orchestration may
bind its own command to the resulting refund. The refund row, reference, reserved
amount, policy event and permanent identity survive cache eviction indefinitely.
No identity retirement or reuse is supported. Do not catch a domain error and
commit partial preparation. Propagate the transaction helper's unknown outcome;
look up the same request rather than generate a new key.

Lock order is command identity, customer, payment, refunds in ascending ID,
linked review cases and the original credit lot. No order or attempt mutation is
needed. Payment capture, revision and merchant bindings are immutable stored
facts. The customer/payment locks serialize all dependent totals and compatible
credit operations. A reference is persisted before any send and never reminted
on recovery. All five unresolved states reserve principal. Success replaces its
reservation; only definitive failure releases it. Reversed or inconsistent
history, disputed payments and unresolved cases block new ordinary reservations.
Flutterwave v3 permits only one unresolved reservation per original charge.

`claimRefund` grants the first pending send a UUID owner and bigint generation
for 60 seconds. **Only a known committed `dispatch` result may send HTTP** using
the returned original account, charge, amount, currency and reference. No other
result permits submission. A failed/unknown commit grants no send permission.
After an ambiguous HTTP result, keep the reservation and reconcile. Once sending
was persisted, lease reclaim grants observation only. This conservative primitive
never authorizes a provider retry, even where a later adapter could prove one safe.
An expired terminal claim can obtain an observation lease for late evidence.

`observeRefund` requires a server-verified, normalized same-merchant fact and an
observation lease. Provider authentication, resource lookup and verification occur
outside the transaction. The DTO is an internal trust contract, not a proof or a
capability. Bind the exact charge, reference, amount and currency; a wrong binding
is retained as discrepancy evidence and opens a review case without releasing
capacity. Stale owners append evidence only. A successor may reverify and apply
the same fact under its own claim. Final contradictions retain success, preserve
both observations, and freeze ordinary refunds in an assigned review case. A
late success after definitive failure also freezes automation. Importing unrelated
external refunds and resolving cases requires the later adjustment owner.
A confirmed individual reversal uses the separate correction entry below.

Purchased credit policy defaults to the original frozen revision (proportional
reversal if omitted there). A refund can explicitly retain units. Both purchase
policy and effective election are saved on reservation. Confirmation calls the
existing `assessConfirmedRefund` against the original lot, using cumulative exact
floor arithmetic. It records zero effects and shortfalls without making a monetary
refund fail. Contradictory or over-capacity history is retained and sent to review;
credit correction must be reviewed before further automatic assessments.

Projection, assessment, minimal evidence, actor audit and durable named-destination
outbox insertion share the confirmation transaction. The credit helper obtains
its eligibility instant after lot locks. A final lease check fences a worker that
expired during that wait. Payment capture status remains unchanged. Duplicate
facts have no repeated effects; repeated success observations cannot duplicate
the business hook. Bank information and raw provider payloads never enter history.
A hook row is durable work, not delivery proof. Provider adapters, inbox, poller,
delivery workers, external adjustments and item allocations remain later owners.

## Review incidents and credit disposition

An unresolved incident for the same refund is reused. Closing it retains its
resolution and deadline. A later distinct contradiction creates a new assigned
incident and attention delivery; the prior closure cannot suppress a fresh freeze.
Exact evidence replay, including a repeated conflicting payload, is read-only.
Reservation metadata, active observations, stale generations and conflicting
payloads have separate versioned JSON tuple identities. External keys such as
`reserved` or `evt:stale:1` cannot enter an internal namespace. The original
reservation metadata format remains readable for existing reservations.

First dispatch rechecks all locked refunds, including reversed entries and
confirmed-plus-reserved totals. Unsafe history grants observation only, leaving
`pending` and `sent_at` unchanged. It does not remove existing obligations.

A verified, consistent success on a credit purchase records its assessment even
if another reservation has an unrelated review case. Fresh verification can also
safely fill a missing assessment on an already-confirmed refund. Opt-out still
records a zero-effect assessment. Duplicates and later proofs cannot debit again.

When history cannot be assessed safely, cash success remains recorded and an
assigned `refund_credit_pending` incident and evidence disposition preserve the
unassessed work. The hook requests attention rather than ordinary completion.
Closing a cash case, or even merely closing the credit case without recording an
assessment, is not an accounting disposition. Such deferred confirmed history
blocks further automatic cumulative assessment and ordinary refunds. The later
adjustment owner must review the baseline and record its correction/assessment;
this primitive never automatically reverses disputed history or clears that work.

## Task 029 scoped service and item returns

The internal service authorizes each create/get/list call against the exact
payment owner. Create requires an opaque reason code, not personal notes.
A versioned intent digest distinguishes normalized item quantities and approved
shipping components from money-only or omitted amount intent. Earlier v1
reservation identities remain replayable through the primitive.

For item returns the frozen revision supplies the original component values.
Each allocation stores gross, discount and tax shares separately as exact
integer strings. Pending overlapping lines are blocked, failed allocations are
excluded and the next return rebuilds from the surviving allocations. An
unallocated prior cash adjustment blocks automated item returns. Full remaining
cash refunds remain possible; only a fully allocated history permits automatic
allocation of the remainder. Explicit item returns do not imply shipping.

The trusted dispatch entry persists a first-send lease and exact scoped request
before invoking the configured adapter outside the transaction. The host must
supply qualified original method/region/version and wire the existing rail
authorization, e.g. Paystack's durable approval/consumer. No send is granted
after a possible first send; invoke the existing observation-only repair owner.
Stripe's current adapter supports first dispatch only; a conservative
lookup/review path never assumes protection after cache expiration.
Full verified refunds revoke only the original capture's grants, in the same
transaction as projection, credit disposition, evidence and outbox. Reviewed
credit/access dispositions and unrelated external adjustments remain the
adjustment owner's responsibility.

## Correction 01: late dispatch admission and confirmed reversal

Connection setup may take long enough for an eligibility decision to become
stale. After connecting, the dispatcher re-locks the customer, original payment,
refund history and linked cases, verifies the persisted wire identity and
rereads the original merchant before the final lease check. A denial records
evidence and an audit event; a still-current sending claim enters attention
without releasing its reservation. A stale claim cannot alter a successor's
lease. The admission transaction ends before the external call. As with any
external mutation, changes after that admission commit cannot be atomically
serialized with transport; recovery remains observation-only.

`recordRefundReversal` accepts only a trusted authoritative reversal of a
previously confirmed, individually identified refund with a bound remote ID.
It does not reinterpret failed or unavailable reads, or generic charge
reversals, as corrections. A current observation fence and exact account,
customer, payment, charge, reference, currency and amount are required.
The correction event, payment projection, review case, audit and attention
delivery commit together. Original observations, assessments, credit postings
and revoked grants stay intact. Reversed history continues to block automatic
refunds and credit assessments until the reviewed adjustment owner establishes
the corrected baseline. No units or access are restored automatically.

## Group 20 integration

On 21 December 2026 we checked Stripe's [refund lifecycle](https://docs.stripe.com/refunds)
and [refund fields](https://docs.stripe.com/api/refunds/object). The Basil adapter
requires an authenticated GET of the exact failed refund with a
`failure_balance_transaction` identifier. Only a previously confirmed refund
with matching stored identity and money can change to reversed. Duplicate
reads reuse the correction identity. Ambiguous failures after success and
unsupported provider corrections require review. Synthetic tests cover US
card payments in USD. Merchant qualification remains separate.

Trusted checkout code supplies the selected method, region and API version
in `StartCheckout.route`. Alternatively, the verifier may supply original
terms with the first verified capture. Never copy browser fields or infer
terms from today's merchant defaults. The append-only payment event binds
those terms to the payment, original attempt and merchant. A conflicting
capture fails the transaction. Both dispatch and recovery use the stored
terms and check resolver compatibility before transport. Payments without
that history require review. No backfill or schema migration is included.

## Correction 02: keep full-refund access denied during reversal review

A full payment refund denies the purchase grant even if its stored revocation
is absent or scheduled for the future. A normal full confirmation makes those
revocations effective immediately. When an authoritative reversal is about to
remove a previously full payment projection, the same transaction first makes
any remaining revocations for that capture effective. This also covers older
persisted rows and contradictory confirmed refunds held for review. Already
effective revocation timestamps are preserved; a partial-only reversal does
not revoke a previously usable grant. Other purchase grants, subscription
coverage and credit balances are not changed. Reversal cannot restore access
without the separately reviewed adjustment decision.
