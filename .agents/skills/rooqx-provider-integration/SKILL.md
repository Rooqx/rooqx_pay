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
   - **Stripe**: pin outgoing `Stripe-Version` and incoming webhook endpoint version separately; encode zero-decimal `ISK`/`UGX` as `wholeUnits * 100` where required (`PRV-14S`) and reject non-divisible inverses; handle Basil item-level subscription periods (`single recurring item` in v1); treat zero-dollar paid trial invoices as trial confirmation, never revenue (`PRV-10S`).
   - **Paystack**: `NGN` in kobo (`* 100`) and whole `XOF` encoded `* 100` (`PRV-14P`); verify `Paystack-Signature` (`timestamp.rawBytes` HMAC-SHA512, `300s` tolerance) using `PAYSTACK_WEBHOOK_SECRET` and `_PREVIOUS`; allow `x-paystack-signature` only when legacy mode is explicitly configured, and never fall back to legacy if a current signature fails (`F13`); treat `invoice.payment_failed` as failed renewal without assuming auto-retry; verify `data.status` via transaction API; supply bank details transiently only for `refund.needs-attention` retry.
   - **Flutterwave v3**: convert minor units to exact major units within documented int32 limits (`NGN 100` / `KES 10` refund minima); keep fractional amounts disabled per endpoint until sandbox round-trip proves them (`PRV-14F`); require card-only plans and match individual subscriptions (never cancel a shared plan); treat `verif-hash` only as trigger for an authoritative transaction/refund/subscription API read; accept refunds only on `completed-bank-transfer`, `completed-momo`, `completed-mpgs`, `completed-offline`, `completed-preauth` (bare `completed` remains processing); enforce one unresolved automatic refund per charge.
4. **Recover lost mutation replies safely**:
   - Stripe: replay identical params + `idempotencyKey` only within the safe window (`<= 24h`), noting replays can return stored errors (`PRV-17S`); otherwise look up resource.
   - Paystack: verify checkout by original reference; on refund duplicate-reference `409`, call `GET /refund?reference=...` (`PRV-17P`)—never mint a new reference.
   - Flutterwave v3: look up by ID or `tx_ref`; if inconclusive, hold reservation and open review.
5. **Separate offline fixtures from sandbox proof**:
   - Run recorded sanitized fixtures in offline PR CI (`packages/core/test/contracts/`).
   - Keep credentialed sandbox runs separately authorized on trusted revisions, recording sanitized request, response, webhook, and final lookup per `PRV-*` cell.

## Failure cases

- Coercing large provider numeric IDs with `JSON.parse` before preserving raw string tokens (`T13`).
- Falling back to `x-paystack-signature` when `Paystack-Signature` is present and invalid (`T15`).
- Treating bare Flutterwave v3 `completed` refund status as settled, or importing v4 idempotency headers (`PRV-07F`, `PRV-15F`).
- Enabling Stripe card-first trials for Paystack/Flutterwave or fractional Flutterwave amounts without sandbox round-trip proof.

## Required evidence

- Recorded contract fixture tests per rail (`T12`–`T16`, `PRV-01S`–`PRV-19F`) including currency vectors, lost-reply, signature-rotation, and incompatible-schema quarantine fixtures.
- Dated sandbox verification record (in restricted/authorized run evidence, never plaintext secrets in repo) before marking any `PRV-*` capability supported.

## When to pause

- Official provider documentation contradicts [RFC-005](../../../docs/rfc/RFC-005.md) or [PROVIDERS.md](../../../docs/verification/PROVIDERS.md), or a capability cannot be exercised in sandbox—disable the capability and escalate for a spec decision.
