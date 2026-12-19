# domain/credits

Internal Slice 1 primitives; no SDK exports or operation claims.

All operations take a caller-owned `DatabaseTransaction<DatabaseSchema>`. Authorize
the customer and operation before entering the domain. Pass canonical UUIDv7
project/customer/group IDs, test/live environment, and a nonempty non-sensitive
reason (max 256 characters). The caller owns durable command identity and must
roll back on exceptions, bind the outcome atomically, and never rerun an unknown
commit under a fresh identity. Group IDs are stable per owner/operation; the local
duplicate guard is not a durable claim or replay cache.

- `grant` creates only nonpurchase lots. Null expiry means perpetual; positive
  adjustments use `adjust_up`. `spend` takes a positive bigint magnitude with
  `spend` or `adjust_down`; insufficient funds return a discriminated result
  without changing any lot. The caller maps this result to its public contract.
- `balance` returns bigint available/expired/held, with expiry taking precedence.
  `publicBalance` refuses unsafe number conversion. `history` uses an exclusive
  ascending bigint sequence cursor (default 0, page size 50, maximum 100).
  `reconcileLots` compares each lot projection with signed immutable postings.
- Settlement alone inserts purchased lots and receipts. `postPurchasedGrant`
  only appends the initial posting for an existing purchased lot using its
  original grant time, within settlement's transaction. Settlement must lock
  the customer and payment before creating the lot and supply approved terms.
- `setPurchaseHold` is called by the authorized dispute owner; it appends
  credit_hold/credit_release payment events with bucketId and reason, and updates
  held_at atomically. `balanceAt` reconstructs the eligibility state from these
  immutable events and signed deltas, with inclusive as-of event instants and
  exclusive lot expiry. It does not infer a hold from a mutable current flag.
- `assessConfirmedRefund` reads confirmed refunds, their persisted reverse_units
  decisions, and the original purchase under locks. It returns an assessment
  or replay; a reversed refund pauses new automatic assessments until a reviewed
  correction is integrated by the refund owner. An opt-out records zero assessed
  units. A held lot is ineligible; under F07's remaining-deficit rule any deficit
  not attributable to expiry is recorded in spent. No unrelated lot is touched.
  The caller owns confirmed-provider evidence and monetary capacity. A pause
  or shortfall is not a failed monetary refund. The refund owner must persist
  the confirmed transition and assessment in the same transaction.

The customer lock serializes customer movements; relevant payment/refund rows
precede original-lot locks. Spend locks lots by ascending ID before selecting
expiry order. Decision timestamps are read once as database text to preserve
microseconds, and cast back to timestamptz in SQL. Date inputs have millisecond
precision. No provider I/O, cash movement, settlement recognition, or independent
transaction/commit occurs here.
