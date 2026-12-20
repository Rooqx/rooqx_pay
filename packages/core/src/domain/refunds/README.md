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
external refunds, resolving cases or reversing confirmed refunds requires the
later adjustment owner; no automatic correction or reversal API exists here.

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
