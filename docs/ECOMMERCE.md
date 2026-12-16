# Selling physical and digital products

**v1 design · pending implementation.** Use the existing `payment` mode for one-time orders. A merchant with a single fixed-price download needs a server quote, a stable order ID and a receipt consumer. A store with baskets supplies the item breakdown below. Both use the same settlement path.

## From cart to receipt

1. The shop authenticates the shopper or issues a private guest session. Bind a random, stable guest customer ID to that session and order on the server. Rate limit creation. Never accept a posted owner ID or use an email address as proof of ownership. Linking a guest to an account requires verified control, explicit authorization and an audit event. Keep the original receipt identity.
2. Resolve the catalog, stock, coupons, tax and shipping on the server. Reserve stock with a deadline. Persist an immutable order revision, merchant order reference, currency, breakdown, customer, allowed destinations, reservation ID and fulfillment policy. Retain addresses and cart details in the shop. Provide only the approved payment fields to core.
3. Reuse that revision across all tabs. A change in price, quantities or address affecting tax closes the old checkout. Resolve a potentially payable attempt before issuing a replacement. Keep a stable order root across revisions. A new purchase gets a new root.
4. Settle only after [server verification](rfc/RFC-001.md#settlement). Send the unique receipt to the shop via the [durable outbox](rfc/RFC-002.md#f17). A browser may display pending or paid. It has no authority to send goods.

### Example quote

Two shirts at 2,500 each and a book at 1,500, in USD cents. Apply 500 off the shirts, add 600 of tax and 800 of shipping. Charge **7,400**. All amounts are integer minor units. A fully discounted zero-total basket stays with the shop's complimentary-order path.

```ts
// Target server integration. The shop loads this exact revision under its own access rules.
const order = await shop.requireOwnedReservedOrder(request)
const session = await pay.checkout.create({
  mode: 'payment',
  customerId: order.customerId,
  order: {
    reference: order.id, revision: order.revision,
    lineItems: order.lines, shippingMinor: order.shippingMinor,
    shippingTaxMinor: order.shippingTaxMinor, reservationExpiresAt: order.expiresAt
  },
  amountMinor: order.totalMinor, currency: order.currency,
  idempotencyKey: order.checkoutCommandId,
  successUrl: shop.successUrl, cancelUrl: shop.cancelUrl
})
```

Every line carries a stable `lineId`, product or SKU reference, positive integer `quantity` and nonnegative `unitAmountMinor`, `discountMinor` and `taxMinor`. Use one currency. Allocate order discounts to lines before checkout. Reject duplicate line IDs, excess discounts, missing components, negative amounts, overflow and a mismatched sum before sending. Use tax-exclusive components or normalize inclusive tax once. Recompute with exact integers.

```text
lineNet = unitAmountMinor × quantity − discountMinor + taxMinor
amountMinor = sum(lineNet) + shippingMinor + shippingTaxMinor
```

For the example, allocate 450 tax to the shirts and 150 to the book. Each shirt is worth 2,475 including its share of tax. The book is worth 1,650. Shipping tax is zero. Store the allocation and its version with the quote. Replays reuse these values even after catalog changes.

## One store effect

Use `onPaymentSucceeded` or an authorized server lookup of the same receipt. For a physical order, payment recognition and shipment have separate states. The consumer rechecks the reservation with its own clock. It must atomically reject a second shipment for the same merchant order across all revisions.

```ts
// Pseudocode for the merchant database. Each helper operates on tx.
await shop.transaction(async tx => {
  const order = await tx.lockOrder(receipt.orderReference)
  tx.assertReceiptMatches(receipt, order) // scope, owner, revision, payment, currency, total
  if (!await tx.insertReceiptOnce(receipt.id)) return
  if (!await tx.canFulfill(order)) {
    await tx.openReviewOnce(receipt.id, 'stock_or_order_changed')
    return
  }
  await tx.consumeReservation(order)
  await tx.markPaid(order, receipt.paymentId)
  await tx.queueFulfillmentOnce(order.id, receipt.id)
})
```

Require a verified server receipt from core before the transaction. On mismatched facts persist a separate review through the failure path and stop delivery. A unique receipt and a unique fulfillment per order must be database constraints. The merchant's worker uses the same fulfillment key with the carrier, download service or email vendor. If remote outcome is unknown, reconcile before retry. Downloads use short-lived links after checking access. Never grant a second credit lot or subscription in a hook.

| Situation | Required handling |
| --- | --- |
| Abandonment or reservation timeout | Shop releases stock once. Close new starts. Continue checking a sent attempt. |
| Paid after timeout, cancellation or stock loss | Retain the money fact. Hold delivery for an explicit re-reservation or reviewed refund. If core was unaware of stock loss, the shop opens review before shipping. |
| Duplicate or surplus capture | Record both charges, one order receipt and one fulfillment at most. Track the excess separately. |
| Partial return | Merchant verifies returned quantity and eligibility. Reserve item, tax and optional shipping amounts under the same payment lock as the refund. |
| Dispute, reversal or external refund | Freeze conflicting refunds. Review fulfillment, returns and access separately. Keep tracking numbers and evidence with the merchant. |

## Item refunds

`pay.refunds.create` can take `items: [{ lineId, quantity }]` plus explicitly approved shipping and shipping tax amounts, payment ID, reason and stable return ID as key. Compute the amount from the original allocation. If an amount is supplied it must match. Attribute each component's cumulative share by integer division at cumulative returned quantity, subtracting the previously allocated share. Assign the final residual to the last unit. Count outstanding reservations as well as confirmations. Serialize quantity allocation per line while an earlier return is unresolved. Rebuild allocations after definitive rejection. Never refund shipping implicitly on an item return.

Returning one shirt reserves 2,475. A replay reserves nothing further. Returning the other shirt and book permits 4,125 more, leaving 800 for shipping. For an unallocated money-only adjustment require explicit allocation review before another automated item return. A full remaining-balance refund consumes all remaining allocations. The refund and restock are separate decisions. Keep records of returned items, shipment status, tax corrections and any manual override in the store.

## Additional acceptance cases

| ID | Exercise | Required result |
| --- | --- | --- |
| ECO-01 | Substitute a different guest or replay a guest link after expiry | No ownership transfer, receipt disclosure or new start. |
| ECO-02 | Change quantity, price, currency, discount, tax or shipping after approval | Reject mismatch or require a fresh authorized revision. |
| ECO-03 | Race two carts for the last unit and pay after stock release | At most one shipment. Every other capture goes to resolution. |
| ECO-04 | Crash before and after store commit, lose carrier response and redeliver | One committed receipt and delivery task. No blind second dispatch. |
| ECO-05 | Return the example items out of order and race overlapping returns | Original unit and charge caps hold, including shipping. Test non-divisible discounts and rejection. |
| ECO-06 | Buy two downloads with the same feature and refund one | Revoke only that purchase. A separate valid grant remains usable. |

Run these alongside [T01–T32](verification/ACCEPTANCE.md) before release. All six are pending.
