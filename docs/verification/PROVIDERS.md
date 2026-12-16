# Provider verification matrix

**57 checks · 19 topics across three rails.** Each row is one provider-specific check from the [control register](CONTROLS.md). The assessment describes the audited revision. **All execution evidence is pending.** A prior pass describes a documented design only. The linked official pages are the 16 December 2026 review baseline. Recheck before enabling a capability and record the exact endpoint, account mode, region, version and verification date.

Run each expectation with valid, malformed, duplicate and delayed fixtures where applicable. Match the normalized effect and typed error to [RFC-005](../rfc/RFC-005.md). Test unsupported and unavailable paths explicitly. Never enable a combination based on a different API generation's documentation. The contract column points to the relevant rail behavior, which can differ from the audit's shared topic grouping.

## Stripe

| ID | Topic | Baseline | Check or required result | Contract | Source |
| --- | --- | --- | --- | --- | --- |
| PRV-01S | Authentication | Partial | Server secret or restricted key. Confirm required permissions. | [F20](../rfc/RFC-001.md#f20) | [S52](https://docs.stripe.com/api/authentication) |
| PRV-02S | Checkout | Partial | Persist Session ID first. Intent can be absent. | [F14](../rfc/RFC-005.md#f14) | [S29](https://docs.stripe.com/api/checkout/sessions/object) |
| PRV-03S | Verification | Partial | Distinguish payment, subscription and asynchronous status. | [F14](../rfc/RFC-005.md#f14) | [S12](https://docs.stripe.com/payments/existing-customers?platform=web&ui=stripe-hosted) |
| PRV-04S | Webhook authenticity | Pass | Preserve raw body and timestamp tolerance. | [F16](../rfc/RFC-002.md#f16) | [S35](https://docs.stripe.com/webhooks) |
| PRV-05S | Event meaning | Partial | Delivery ID alone cannot identify every duplicate business effect. | [F14](../rfc/RFC-005.md#f14) | [S35](https://docs.stripe.com/webhooks) |
| PRV-06S | Delivery retries | Partial | Live retries can span three days. Keep durable receipt beyond transport. | [F16](../rfc/RFC-002.md#f16) | [S35](https://docs.stripe.com/webhooks) |
| PRV-07S | Mutation idempotency | Partial | v1 keys may be pruned after 24 hours and can replay errors. | [F02](../rfc/RFC-003.md#f02) | [S10](https://docs.stripe.com/api/idempotent_requests) |
| PRV-08S | Subscription lifecycle | Partial | Use subscription items for periods on Basil and later. | [F09](../rfc/RFC-001.md#f09) | [S21](https://docs.stripe.com/changelog/basil/2025-03-31/deprecate-subscription-current-period-start-and-end) |
| PRV-09S | Recurring collection | Partial | Handle authentication required, paused, incomplete and invoice events. | [F14](../rfc/RFC-005.md#f14) | [S19](https://docs.stripe.com/billing/subscriptions/webhooks) |
| PRV-10S | Trial and cancellation | Fail | A processed zero-dollar trial invoice can be paid. Check subscription evidence. | [F14](../rfc/RFC-005.md#f14) | [S29](https://docs.stripe.com/api/checkout/sessions/object) [S30](https://docs.stripe.com/billing/subscriptions/trials) |
| PRV-11S | Refunds | Partial | Support requires_action, canceled and later failure. Correlate using metadata and ID. | [F02](../rfc/RFC-003.md#f02) | [S57](https://docs.stripe.com/api/refunds/object) [S58](https://docs.stripe.com/refunds) |
| PRV-12S | Disputes | Missing | Ingest the dispute lifecycle and evidence deadlines. | [F12](../rfc/RFC-001.md#f12) | [S23](https://docs.stripe.com/disputes/how-disputes-work) |
| PRV-13S | Supported currencies | Partial | Validate country, payment method and minimum. | [F15](../rfc/RFC-005.md#f15) | [S33](https://docs.stripe.com/currencies) |
| PRV-14S | Amount representation | Pass | Encode whole ISK and UGX in the required wire scale. Validate endpoint limits separately. | [F15](../rfc/RFC-005.md#f15) | [S33](https://docs.stripe.com/currencies) |
| PRV-15S | API versioning | Partial | Pin outgoing version and webhook version separately. | [F14](../rfc/RFC-005.md#f14) | [S31](https://docs.stripe.com/api/versioning) |
| PRV-16S | Rate limiting | Partial | Budget reads and account-wide pressure separately. | [F19](../rfc/RFC-004.md#f19) | [S42](https://docs.stripe.com/rate-limits) |
| PRV-17S | Errors | Partial | Reusing a key can replay a prior 500. Reconcile first. | [F02](../rfc/RFC-003.md#f02) | [S10](https://docs.stripe.com/api/idempotent_requests) |
| PRV-18S | Regional restrictions | Partial | Activation and currency are account-dependent. | [F15](../rfc/RFC-005.md#f15) | [S33](https://docs.stripe.com/currencies) |
| PRV-19S | Test and live | Partial | Distinct credentials and webhook configurations need environment fixtures. | [F20](../rfc/RFC-001.md#f20) | [S44](https://docs.stripe.com/keys) |

## Paystack

| ID | Topic | Baseline | Check or required result | Contract | Source |
| --- | --- | --- | --- | --- | --- |
| PRV-01P | Authentication | Partial | Configure API access separately from webhook signing. | [F20](../rfc/RFC-001.md#f20) | [S27](https://support.paystack.com/en/articles/11633026) |
| PRV-02P | Checkout | Pass | Initialize on server and keep the merchant reference. | [F01](../rfc/RFC-003.md#f01) | [S18](https://paystack.com/docs/api/transaction) |
| PRV-03P | Verification | Pass | Verify by reference and inspect data.status. Ordinary payment notifications cover success. | [F16](../rfc/RFC-002.md#f16) | [S13](https://paystack.com/docs/payments/verify-payments) |
| PRV-04P | Webhook authenticity | Fail | Verify current timestamped signing, overlap and explicit legacy mode. Reject a bad current signature even with a valid legacy header. | [F13](../rfc/RFC-005.md#f13) | [S26](https://paystack.com/docs/payments/webhooks/) |
| PRV-05P | Event meaning | Partial | Correlate charge, subscription, invoice and refund facts separately. | [F16](../rfc/RFC-002.md#f16) | [S22](https://paystack.com/docs/payments/subscriptions) |
| PRV-06P | Delivery retries | Partial | Live retries start at three-minute intervals then continue hourly up to 72 hours. | [F16](../rfc/RFC-002.md#f16) | [S26](https://paystack.com/docs/payments/webhooks/) |
| PRV-07P | Mutation idempotency | Partial | Unique references apply to the documented operation. A duplicate refund requires lookup. | [F02](../rfc/RFC-003.md#f02) | [S09](https://paystack.com/docs/payments/refunds) |
| PRV-08P | Subscription lifecycle | Partial | Track not_renew before disable. Distinguish a deferred start from a free trial. | [F09](../rfc/RFC-001.md#f09) | [S22](https://paystack.com/docs/payments/subscriptions) |
| PRV-09P | Recurring collection | Fail | Handle a failed renewal without assuming another automatic collection. Preserve earlier coverage. | [F13](../rfc/RFC-005.md#f13) | [S22](https://paystack.com/docs/payments/subscriptions) |
| PRV-10P | Trial and cancellation | Pass | Use local trials only. A deferred authorized subscription start supplies no trial evidence. | [F10](../rfc/RFC-001.md#f10) | [S22](https://paystack.com/docs/payments/subscriptions) |
| PRV-11P | Refunds | Partial | Check partial amount, needs-attention, bank identifier and duplicate reference lookup. Verify any refund age restriction before enforcing it. | [F02](../rfc/RFC-003.md#f02) | [S09](https://paystack.com/docs/payments/refunds) [S59](https://paystack.com/docs/api/refund) |
| PRV-12P | Disputes | Missing | Map dispute cases and distinguish reversals from refunds. | [F12](../rfc/RFC-001.md#f12) | [S24](https://paystack.com/docs/payments/manage-disputes/) [S13](https://paystack.com/docs/payments/verify-payments) |
| PRV-13P | Supported currencies | Partial | Currency availability depends on merchant market. XOF and USD have specific coverage. | [F15](../rfc/RFC-005.md#f15) | [S32](https://paystack.com/docs/api) |
| PRV-14P | Amount representation | Pass | Whole XOF still requires the 100 factor. | [F15](../rfc/RFC-005.md#f15) | [S32](https://paystack.com/docs/api) |
| PRV-15P | API versioning | Partial | Maintain schema snapshots and signing migration tests. | [F13](../rfc/RFC-005.md#f13) | [S26](https://paystack.com/docs/payments/webhooks/) |
| PRV-16P | Rate limiting | Partial | Honor provider rate headers and implement bounded scheduling. | [F19](../rfc/RFC-004.md#f19) | [S41](https://paystack.com/docs/api/rate-limits) |
| PRV-17P | Errors | Fail | On duplicate refund reference 409, look up the original refund and hold the reservation. | [F02](../rfc/RFC-003.md#f02) | [S09](https://paystack.com/docs/payments/refunds) |
| PRV-18P | Regional restrictions | Partial | Cards and Nigeria direct debit are the documented subscription methods. | [F15](../rfc/RFC-005.md#f15) | [S22](https://paystack.com/docs/payments/subscriptions) |
| PRV-19P | Test and live | Partial | Test/live reference scopes and retry behavior differ. | [F20](../rfc/RFC-001.md#f20) | [S09](https://paystack.com/docs/payments/refunds) [S26](https://paystack.com/docs/payments/webhooks/) |

## Flutterwave v3

| ID | Topic | Baseline | Check or required result | Contract | Source |
| --- | --- | --- | --- | --- | --- |
| PRV-01F | Authentication | Pass | Server-side bearer secret for v3. | [F20](../rfc/RFC-001.md#f20) | [S53](https://developer.flutterwave.com/docs/authentication) |
| PRV-02F | Checkout | Pass | Standard hosted link plus unique tx_ref. | [F01](../rfc/RFC-003.md#f01) | [S54](https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard) |
| PRV-03F | Verification | Pass | Use transaction ID or verify_by_reference. Confirm original tx_ref, gross amount and currency. | [F16](../rfc/RFC-002.md#f16) | [S55](https://developer.flutterwave.com/api/transactions/verify-transaction-with-tx-ref) [S37](https://developer.flutterwave.com/docs/transaction-verification) |
| PRV-04F | Webhook authenticity | Partial | verif-hash plus a resource-specific authoritative read. | [F16](../rfc/RFC-002.md#f16) | [S36](https://developer.flutterwave.com/docs/webhooks) |
| PRV-05F | Event meaning | Partial | Map success, failed attempts and cancellation to the right resource. | [F16](../rfc/RFC-002.md#f16) | [S20](https://developer.flutterwave.com/docs/recurring-payments/payment-plans) |
| PRV-06F | Delivery retries | Partial | Enable retries explicitly. Three retries at 30-minute intervals are documented. | [F16](../rfc/RFC-002.md#f16) | [S36](https://developer.flutterwave.com/docs/webhooks) |
| PRV-07F | Mutation idempotency | Fail | Hold capacity after a lost v3 reply. Do not import v4 idempotency. Require exact resource correlation. | [F02](../rfc/RFC-003.md#f02) | [S05](https://developer.flutterwave.com/api/transactions/transaction-refund) [S08](https://developer.flutterwave.com/v4.0/docs/idempotency) |
| PRV-08F | Subscription lifecycle | Partial | Match an individual subscription exactly. Never cancel a whole plan to cancel one user. | [F09](../rfc/RFC-001.md#f09) | [S38](https://developer.flutterwave.com/api/subscriptions/get-all-subscriptions) [S56](https://developer.flutterwave.com/api/subscriptions/cancel-a-subscription-1) |
| PRV-09F | Recurring collection | Partial | Plans require cards. Reconcile actual state instead of counting retries. | [F09](../rfc/RFC-001.md#f09) | [S20](https://developer.flutterwave.com/docs/recurring-payments/payment-plans) |
| PRV-10F | Trial and cancellation | Partial | Use local trials only. Verify individual cancellation separately from the end of paid coverage. | [F10](../rfc/RFC-001.md#f10) | [S20](https://developer.flutterwave.com/docs/recurring-payments/payment-plans) |
| PRV-11F | Refunds | Partial | Bare completed is pending. Accept only the documented positive statuses. | [F02](../rfc/RFC-003.md#f02) | [S60](https://developer.flutterwave.com/docs/payment-operations/refunds) |
| PRV-12F | Disputes | Missing | Import cases or send operators to provider review with a due time. | [F12](../rfc/RFC-001.md#f12) | [S25](https://developer.flutterwave.com/docs/payment-operations/chargebacks) |
| PRV-13F | Supported currencies | Partial | Check enabled methods by market and currency. Avoid promising a fixed count. | [F15](../rfc/RFC-005.md#f15) | [S54](https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard) |
| PRV-14F | Amount representation | Unverifiable | Validate documented int32 constraints. Disable fractional amounts until the target endpoint round-trips them in sandbox. | [F15](../rfc/RFC-005.md#f15) | [S34](https://developer.flutterwave.com/api/charge/standard) [S05](https://developer.flutterwave.com/api/transactions/transaction-refund) |
| PRV-15F | API versioning | Fail | Pin v3 fixtures and reject assumptions from v4 until separately tested. | [F15](../rfc/RFC-005.md#f15) | [S05](https://developer.flutterwave.com/api/transactions/transaction-refund) [S08](https://developer.flutterwave.com/v4.0/docs/idempotency) |
| PRV-16F | Rate limiting | Partial | Back off merchant-scoped 429s. | [F19](../rfc/RFC-004.md#f19) | [S43](https://developer.flutterwave.com/docs/rate-limit) |
| PRV-17F | Errors | Partial | Distinguish remote validation, transport ambiguity and disbursement status. | [F02](../rfc/RFC-003.md#f02) | [S60](https://developer.flutterwave.com/docs/payment-operations/refunds) |
| PRV-18F | Regional restrictions | Partial | Card-only plan constraint overrides general payment method availability. | [F15](../rfc/RFC-005.md#f15) | [S20](https://developer.flutterwave.com/docs/recurring-payments/payment-plans) |
| PRV-19F | Test and live | Partial | Check environment-specific keys and test instruments. Use server verification if event mode is absent. | [F20](../rfc/RFC-001.md#f20) | [S53](https://developer.flutterwave.com/docs/authentication) [S61](https://developer.flutterwave.com/docs/testing) |
