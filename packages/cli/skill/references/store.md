# Store checkout

A shopper chooses item IDs and quantities, not the price, currency, customer
ID, provider account or return URL. The host authenticates a user or a private
guest session with a stable server-bound customer ID (email is not identity).
Rate-limit creation. Load catalog prices, discounts, tax and shipping from the
server; reserve stock until a deadline. Persist a stable order root and
immutable revision with customer, amount, currency, line IDs, reservation,
allowed destinations and fulfillment policy. Use the original quote across
tabs and retries; changed terms require a different revision only after the
old attempt has been resolved. The current SDK supports initial revision
preparation only; replacement admission is not implemented. Stop rather than
creating another order to bypass this limit.

Two shirts at 2,500 USD cents each and one book at 1,500, with 500 discount,
450 + 150 tax and 800 shipping, total 7,400. Use positive integer quantities,
unique line IDs, nonnegative components, one currency and integer minor units.
Check safe integer bounds and exact sums (use bigint for intermediate
arithmetic); do not multiply floating-point dollars by 100. A zero-total
order uses a separate complimentary path in the shop.

The following server function converts a previously authorized persisted quote
to the actual public SDK input. Its caller must load the quote independently
of the request and use the exact-intent authorize callback from installation.
The example does not reserve stock, authenticate customers or send payments
by itself.

```ts
import type { CheckoutInput, Currency, OrderLine, Pay } from "@rooqx-pay/core";

export interface ReservedQuote {
  customerId: string;
  orderId: string;
  revision: number;
  commandId: string;
  expiresAt: Date;
  lines: readonly OrderLine[];
  shippingMinor: number;
  shippingTaxMinor: number;
  totalMinor: number;
  currency: Currency;
}

export function approvedInput(quote: ReservedQuote): CheckoutInput {
  return {
    mode: "payment",
    customerId: quote.customerId,
    order: {
      reference: quote.orderId, revision: quote.revision,
      reservationExpiresAt: quote.expiresAt, lineItems: quote.lines,
      shippingMinor: quote.shippingMinor, shippingTaxMinor: quote.shippingTaxMinor
    },
    amountMinor: quote.totalMinor, currency: quote.currency,
    idempotencyKey: quote.commandId,
    presentation: "hosted_page", successUrl: "/receipt", cancelUrl: "/cart"
  };
}

export async function prepareOrder(pay: Pay, quote: ReservedQuote) {
  return pay.checkout.create(approvedInput(quote));
}
```

Persist command identity once per business intent (for example
checkout:order-123:1), not a random ID or timestamp on each retry. The SDK can
derive a checkout identity from order reference and revision when omitted;
use the same explicit key/header if both supplied. Other mutations such as
refunds, manual grants and credit deductions need stable command identities
from the originating refund, adjustment or usage record. Different intents
must not share a key. Reusing a key with changed facts is a conflict.

Checkout variants are payment (amount, currency and order), credits
(configured packId or explicit approved amount, currency and creditAmount),
and subscription (planId). Do not mix variant fields. Credit packs and
plans must be server-approved; ordinary subscription purchase and conversion
are unavailable. Pin eligible cardless trial plans to installed immutable
plan revisions. Do not guess provider support or use internal imports.

## Presentation and return

The default is preparation-only; protected start requires an explicitly
qualified local synthetic test CheckoutStartBinding and independent durable
nonce journal. Real and sandbox rails, deployed checkout and replacement
remain unqualified. Never construct a binding from browser data.

- hosted_page returns a private expiring local capability. GET displays;
  an exact-origin protected POST starts or resumes. Do not log the URL or
  send it to analytics.
- custom uses server pay.checkout.presentation(token) for an approved summary
  and optional form proof. Escape fields; submit only proof to the exact
  same-origin action. Preserve the built-in security headers, restrictive CSP,
  permitted origins and no-referrer policy, including origin-only document
  policy for the protected POST. Never collect card details.
- redirect is a trusted server create call with presentation redirect.
  Inspect start: redirect contains a validated provider URL; pending is
  uncertainty and checkoutUrl is still local. Never treat checkoutUrl alone
  as proof of provider initiation, payment or permission to ship.

Use bounded polling or manual refresh for status only. A shopper returning
to /receipt can see pending or paid, but no shipping, access or grants may
be triggered from browser state. See receipts.md for the server authority.
