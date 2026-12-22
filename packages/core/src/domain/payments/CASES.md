# Payment case boundary

`createCaseService` is an internal, authorized payment service. It does not extend the public SDK.
The host must authenticate each operation, verify provider records outside the transaction and
approve the exact payment scope and evidence. A webhook notification alone is never evidence.
No service method accepts a provider adapter or sends money.

Imports use the original account, capture and currency. `amountMinor` is the adjustment principal,
not the original capture total. `providerId` is opaque and scoped to project, environment, account
and case kind. `revision` is an unsigned decimal ordering supplied by the verifier: use the same
revision for the same authoritative transition and a higher revision for an authenticated change.
When the provider has no ordered revisions, the operator must establish their order; do not turn
arrival order into provider authority. Retrieval times and evidence locations do not change fact
identity. Distinct equal partial refunds require distinct provider IDs.

`external_refund` maps `lost` to a verified completed refund and `won` to an authoritative reversal;
`open` records an unresolved observation only. A chargeback remains a separate case and never
manufactures a refund. Supply the original local refund ID or outbound reference to correlate a
reservation. Amount and time alone cannot correlate it. Ambiguity, excessive principal, conflicting
revisions and reversal baselines retain an assigned review case. All imported confirmed refunds
share existing capacity and dispatch checks. Importing a new external refund alongside unbound
reservations requires an explicit reviewed operator decision.

Customer and payment locks precede all refund/case locks and lot operations. Purchase holds use
`setPurchaseHold`. Final loss assessments live in settlement and append immutable facts/postings,
net of earlier refund and loss assessments. Only the affected purchase loses grants or units;
paid coverage, receipts, captures and unrelated lots remain intact. Losing all eligible units is
not a debt against a different purchase. Changes, evidence, audit and outbox share one transaction.

`list(scope, since)` returns all unresolved cases plus cases created or observed since the supplied
instant. Overlap windows intentionally replay observations. `check` provides the operator fallback
and retains overdue response deadlines during outages. `claim` admits observation-only workers;
imports carrying an expired or superseded lease append evidence without modifying projections.
Task 031 owns scheduling and HTTP routing. No automatic provider dispute capability is enabled.

`resolve` supports reviewed surplus and internal-mismatch dispositions. It does not create another
fulfillment or refund. A financial case needs verified evidence, not a generic close operation.

## Shared refund and credit owners

Terminal outside refunds delegate to the existing refund observation and reversal owner. Every
supplied local ID, provider ID and outbound reference must agree. An individual reversal requires
an already confirmed refund with the exact remote binding. Failed or reversed finality cannot be
overwritten by another success observation. Definitive imports fence old observation generations;
notifications, ambiguous reads and local IDs alone cannot release a reservation.

Credit assessments may remove eligible unspent units while held. They never clear held_at while
assessing, so neither spending nor another connection can consume temporarily released units.
A win releases only the surviving balance, and only when all applicable holds have closed.
Refund and loss assessments use one cumulative baseline, including prior expired/spent shortfalls.
Refund opt-out and zero-posting behavior are preserved.

Effective losses are stored separately from workflow state in append-only payment events. The
shared baseline also reads accepted loss transitions from the reviewed submission. Moving a loss
case to review does not prove cash recovery and cannot restore refund capacity. Excess principal
and contrary finals retain evidence, liability, ownership and deadlines while automation is frozen.
Verified new cash is recorded even when an earlier case still needs review.

## Correction and restoration policy

No import automatically restores credits or grants, rewrites an assessment, or erases a revocation.
A reported loss recovery or refund reversal keeps the prior assessment baseline and an assigned
review until a separately approved correction policy accounts for it. The existing event store
supports the required loss and assessment history without a migration or public SDK change.

Historical held-as-spent assessments from the reviewed writer are inconsistent if eligible source
units still survive. They require an audited accounting repair; a win cannot release those units.
This guard does not invent a repair or rewrite the original shortfall. The coordinator owns that
repair decision and any future temporal regrant policy. Task 031 still owns scheduling and HTTP;
provider activation and automatic restoration remain outside Correction 01.

## Case hold reconciliation

Imports and authenticated resolutions use the same post-transition purchase hold decision under
the customer/payment/case/lot lock order. Every unresolved obligation keeps the source held.
Closing the last safe case releases only a case-owned hold, leaving remaining, expired and unrelated
units unchanged. Exact or stale replay does not produce another eligibility change.

The existing immutable credit hold history proves ownership: the latest hold must be from the
case owner and the lot's held_at must match an original case hold event. Repeated hold observations
from older writers can retain that original anchor. Operator holds, missing ownership evidence
and a newer unrecorded hold are retained. No eligibility event is emitted when the hold is unchanged.

Unsafe historical assessments are checked before any loss assessment, not only on a win or release.
The verified loss is recorded once even if its case was already in review. Its assignment, deadline,
authenticated transition, audit and delivery commit while units and immutable assessments remain
untouched. Internal-case resolution against an unsafe baseline remains assigned review. Unexpected
database failures still roll back normally; no error is swallowed and no old data is repaired.
