---
name: rooqx-provider-integration
description: Governs Paystack, Stripe, and Flutterwave v3 adapter implementation, official doc verification dates, API/webhook versioning, capability gating, lossless amount/ID parsing, signature verification, lost-response recovery, and offline fixtures vs sandbox proof. Use when adding or modifying provider adapters, webhook parsers, routing, or rail fixtures.
---

# Rooqx Pay Provider Integration

Isolate Stripe, Paystack, and Flutterwave v3 quirks inside `packages/core/src/infra/providers/` behind a capability-checked contract.

## Inputs

- [RFC-005](../../../docs/rfc/RFC-005.md), [RFC-002](../../../docs/rfc/RFC-002.md), [RFC-003#f02](../../../docs/rfc/RFC-003.md#f02)
- [PROVIDERS.md](../../../docs/verification/PROVIDERS.md) (`PRV-01S`–`PRV-19F`) and [CONTROLS.md](../../../docs/verification/CONTROLS.md) (`F13`–`F16`)

## Procedure

1. **Verify official docs and record versions**:
   - The spec baseline was reviewed on **2026-12-16**. Before enabling any rail capability or endpoint behavior, re-verify current official documentation and record the verification date, exact endpoint, API version, webhook schema version, merchant mode, and region in the adapter manifest and evidence report.
   - Never assume undocumented behavior or backport/forward-port behavior across major API generations (e.g., Flutterwave v4 idempotency does not exist in v3).
2. **Gate capabilities, routing, and transport before network I/O**:
   - `verifyCredentials` binds trusted merchant identity (`merchant_ref`) and `environment` (`test`/`live`) outside DB transactions.
   - Check operation, merchant account, mode, payment method, region, currency, amount limits, and pinned version before dispatch (`F15`). Reject ineligible explicit overrides with `ProviderCapabilityError`; never silently fall back after a potentially financial send.
   - Restrict native `fetch` to hardcoded HTTPS origins (`api.stripe.com`, `api.paystack.co`, `api.flutterwave.com`), reject redirects and unexpected content types, enforce `10s` default / `15s` max timeout (capped by remaining job budget), and retry only reads (max 2 attempts with jitter and `Retry-After`).
3. **Parse losslessly and convert amounts strictly per rail**:
   - Parse JSON numeric tokens losslessly before Zod validation so unsigned IDs above `2^53` stay distinct opaque strings.
   - **Stripe**: pin outgoing `Stripe-Version` and incoming webhook endpoint version separately; encode zero-decimal `ISK`/`UGX` as `wholeUnits * 100` where required (`PRV-14S`) and reject non-divisible inverses; handle Basil item-level subscription periods (`single recurring item` in v1); treat a zero-dollar paid invoice only as a trigger to verify the intended subscription, customer, recurring item, plan revision, `trialing` status, and matching finite `trial_end`—neither a zero total nor `no_payment_required` proves a trial, and never create a zero-value capture or purchase receipt ([RFC-005#f14](../../../docs/rfc/RFC-005.md#f14), `PRV-10S`, `T20`).
   - **Paystack**: `NGN` in kobo (`* 100`) and whole `XOF` encoded `* 100` (`PRV-14P`); verify `Paystack-Signature` (`timestamp.rawBytes` HMAC-SHA512, `300s` tolerance) using `PAYSTACK_WEBHOOK_SECRET` and `_PREVIOUS`; allow `x-paystack-signature` only when legacy mode is explicitly configured, and never fall back to legacy if a current signature fails (`F13`); treat `invoice.payment_failed` as failed renewal without assuming auto-retry; verify `data.status` via transaction API; supply bank details transiently only for `refund.needs-attention` retry.
   - **Flutterwave v3**: convert minor units to exact major units within documented int32 limits (`NGN 100` / `KES 10` refund minima); keep fractional amounts disabled per endpoint until sandbox round-trip proves them (`PRV-14F`); require card-only plans and match individual subscriptions (never cancel a shared plan); treat `verif-hash` only as trigger for an authoritative transaction/refund/subscription API read; accept refunds only on `completed-bank-transfer`, `completed-momo`, `completed-mpgs`, `completed-offline`, `completed-preauth` (bare `completed` remains processing); enforce one unresolved automatic refund per charge.
4. **Recover lost mutation replies safely**:
   - Stripe: reconcile first via known resource ID or correlated evidence; permit automatic replay only within a proven safe window strictly under 24h measured from original dispatch with conservative clock and transport margin, preserving the original merchant, mode, endpoint, `idempotencyKey`, and identical parameters—reject automatic replay at or beyond 24h, near the boundary without adequate margin, or if dispatch timing is unknown, and preserve stored-error (`PRV-17S`) and unknown-outcome handling ([RFC-005#lost-responses](../../../docs/rfc/RFC-005.md#lost-responses), `T12`).
   - Paystack: verify checkout by original reference; on refund duplicate-reference `409`, call `GET /refund?reference=...` (`PRV-17P`)—never mint a new reference.
   - Flutterwave v3 Standard checkout: verify by provider transaction ID or original `tx_ref`; if unmatched, keep in review ([RFC-005#lost-responses](../../../docs/rfc/RFC-005.md#lost-responses)).
   - Flutterwave v3 refunds: verify a known refund ID or reconcile refund records uniquely correlated to the intended operation and original charge (amount, timestamp, or original charge reference alone cannot identify a refund); if ambiguous, hold the reservation, open review, do not resend, and still require an allowlisted terminal refund status ([RFC-005#lost-responses](../../../docs/rfc/RFC-005.md#lost-responses), `T12`).
5. **Separate offline fixtures from sandbox proof**:
   - Run recorded sanitized fixtures in offline PR CI (`packages/core/test/contracts/`).
   - Keep credentialed sandbox runs separately authorized on trusted revisions, recording sanitized request, response, webhook, and final lookup per `PRV-*` cell.

## Failure cases

- Coercing large provider numeric IDs with `JSON.parse` before preserving raw string tokens (`T13`).
- Falling back to `x-paystack-signature` when `Paystack-Signature` is present and invalid (`T15`).
- Treating bare Flutterwave v3 `completed` refund status as settled, or importing v4 idempotency headers (`PRV-07F`, `PRV-15F`).
- Granting trial access from a zero-dollar invoice or `no_payment_required` without verifying matching subscription, customer, recurring item, plan revision, `trialing` status, and finite `trial_end` (`PRV-10S`, `T20`).
- Enabling Stripe card-first trials for Paystack/Flutterwave or fractional Flutterwave amounts without sandbox round-trip proof.

## Required evidence

- Task-scoped offline contract fixture tests covering the assigned rail and behavior (applicable subset of `T12`–`T16` and `PRV-01S`–`PRV-19F`, including currency vectors, lost-reply, signature-rotation, and incompatible-schema quarantine fixtures) plus all mandatory task checks.
- Record any deferred cross-rail or later-slice evidence with its owning slice or gate (never claim future tests passed and never self-waive).
- Retain mandatory dated, separately authorized sandbox verification evidence (never plaintext secrets in the repo) before marking any `PRV-*` capability supported.

## When to pause

- Official provider documentation contradicts [RFC-005](../../../docs/rfc/RFC-005.md) or [PROVIDERS.md](../../../docs/verification/PROVIDERS.md), or a capability cannot be exercised in sandbox—disable the capability and escalate for a spec decision.
