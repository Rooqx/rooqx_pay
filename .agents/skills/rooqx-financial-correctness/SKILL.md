---
name: rooqx-financial-correctness
description: Governs exact integer money and credit arithmetic, RFC-001 F08 lock ordering, four-level identity separation, single-receipt settlement, credit lots and proportional reversal, refund capacity, subscription coverage, and unknown-outcome preservation. Use when implementing or reviewing any financial state, schema, lock, ledger, refund, credit, or subscription logic.
---

# Rooqx Pay Financial Correctness

Protect money, credits, receipts, and time-bounded coverage under concurrency, crashes, and ambiguous provider replies.

## Inputs

- [RFC-001](../../../docs/rfc/RFC-001.md) (`Settlement`, `F05`–`F12`, `Reference DDL`)
- [RFC-003](../../../docs/rfc/RFC-003.md) (`F01`–`F04`, command/attempt/refund protocols)
- [ECOMMERCE.md](../../../docs/ECOMMERCE.md) (`One store effect`, `Item refunds`, `ECO-01`–`ECO-06`)
- [CONTROLS.md](../../../docs/verification/CONTROLS.md) (`FIN-01`–`FIN-20`, `ENT-01`–`ENT-16`, `SUB-01`–`SUB-19`, `DB-01`–`DB-20`)

## Procedure

1. **Enforce exact arithmetic and units**:
   - Store amounts and units as PostgreSQL `bigint` minor units; avoid floats in all financial math, intermediates, `SUM(bigint)` parsing, and item allocations. Validate JS safe-integer bounds before converting to public numbers.
   - Keep settlement fees in their own `fee_currency`; never subtract a differently denominated fee from captured principal.
   - Compute order totals and item refunds with exact integers: `lineNet = unitAmountMinor * quantity - discountMinor + taxMinor`, `amountMinor = sum(lineNet) + shippingMinor + shippingTaxMinor`. Allocate residuals deterministically on the final unit.
2. **Separate the four identities** ([RFC-003](../../../docs/rfc/RFC-003.md)):
   - Business operation (`idempotency_keys`: `project_id`, `environment`, `owner_scope`, `operation_kind`, `business_key`, `request_hash`). Reject missing identity on live writes and return `409 IDEMPOTENCY_CONFLICT` on mismatched intent.
   - Resource & attempt (`orders` -> `order_revisions` -> `checkout_sessions` -> `provider_transactions` -> `payments`).
   - Provider fact (`account_id`, `environment`, resource ID, transition, `fact_key`).
   - Business effect (`purchase_receipts`, `credit_ledger_entries.group_id`, `refund_assessments`, `hook_deliveries`).
3. **Follow the canonical lock order and transaction protocol** ([RFC-001#f08](../../../docs/rfc/RFC-001.md#f08)):
   - Claim/check the operation first, then lock only needed rows in strict order: `customer` -> `order` -> `checkout_session` -> `payment` -> `attempt` -> `refund`/`adjustment_case` -> `subscription` -> `credit_buckets` (by ascending `id`).
   - Use PostgreSQL `READ COMMITTED` with explicit locks and uniqueness; lock the parent before reading dependent totals. Never use `SKIP LOCKED` when computing financial balances or refund capacity.
   - Take a single post-lock `clock_timestamp()` per decision. Keep HTTP outside transactions. On deadlock or serialization failure, retry at most twice with jitter only after a confirmed rollback; treat commit-time connection loss as unknown.
4. **Settle once and keep surplus captures visible**:
   - Only `domain/settlement/` inserts `purchase_receipts`, one-time `entitlement_grants`, checkout `credit_buckets`, or paid subscription coverage, in **one** transaction alongside `payment_events` and `hook_deliveries`.
   - On a lost receipt uniqueness race or already-fulfilled/cancelled/mismatched order, preserve the real `payments` capture row and open an `adjustment_cases` review row—never drop or overwrite a capture.
5. **Maintain credit subledger, proportional reversal, refund caps, and coverage**:
   - Credits: no separate balance cache; sum signed `credit_ledger_entries`. Spend eligible non-held lots (`expires_at IS NULL OR expires_at > decision_time`) by earliest `expires_at` (`NULLS LAST`), then ascending `id`, sharing one `group_id`.
   - Proportional reversal ([RFC-001#f07](../../../docs/rfc/RFC-001.md#f07)): evaluate cumulative `floor(C * R / P)` minus prior assessments for opted-in confirmed refunds; revoke only eligible unspent units from that purchase's lot, attributing expired/spent shortfalls without ever going negative or touching other lots. Omit zero-delta ledger rows on zero-effect assessments.
   - Refunds ([RFC-003#f02](../../../docs/rfc/RFC-003.md#f02)): lock payment, subtract confirmed refunds + active reservations (`pending`, `sending`, `processing`, `uncertain`, `needs_attention`). Freeze ordinary refunds while a conflicting `adjustment_cases` dispute/inconsistency is open.
   - Subscriptions ([RFC-001#f09](../../../docs/rfc/RFC-001.md#f09)–[#f10](../../../docs/rfc/RFC-001.md#f10)): grandfather `provider_plans` revisions, record one `billing_occurrences` row per distinct bill, enforce UTC half-open intervals (`start <= now < end`), and apply the 24h bounded grace **only** to previously paid auto-renewing subscriptions with unknown renewal status (never after explicit cancellation or trial end).
6. **Preserve unknown outcomes**: Persist `sending` before dispatch; never infer success or failure from an HTTP timeout, lease expiry, or browser close. Escalate after 72h without turning uncertainty into rejection.

## Failure cases

- Computing `amountMinor` or proportional reversals with JS floating-point division or rounding each partial refund independently.
- Acquiring locks out of [RFC-001#f08](../../../docs/rfc/RFC-001.md#f08) order (e.g., locking `credit_buckets` before `payment` or `orders`).
- Releasing a refund reservation on timeout, `5xx`, or observation deadline without definitive provider rejection.
- Granting indefinite subscription access when `paid_through` is null or extending grace after explicit cancellation.
- Allowing a stale worker (expired lease / lower `generation`) to finalize an attempt, webhook, or refund.

## Required evidence

- Verification matching the assigned behavior plus all mandatory task checks: pure primitives (e.g., `RQXP-1B.1`) prove exact integer and currency vectors without claiming later checkout or settlement integration tests passed, while any transaction, lock, constraint, or concurrency claim still strictly requires real PostgreSQL 16 tests with independent connections and explicit race barriers.
- Record deferred integrated evidence (`T01`–`T07`, `T12`, `T18`–`T24`, `ECO-01`–`ECO-06`, ledger-from-events reconstruction) with its owning slice or release gate; retain all mandatory slice, release, and database gates (no self-waivers).

## When to pause

- A specification ambiguity affects money movement, lock ordering, fee accounting, dispute compensation, or eligibility boundaries—record a decision request before implementing.
