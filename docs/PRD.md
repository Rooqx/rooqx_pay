# Rooqx Pay v1 · Product requirements

**Design revision · 16 December 2026 · MIT**. This replaces the earlier product contract and phase list. The repository is at Slice 0. All examples below describe the target API. [ADR-001](adr/ADR-001.md) governs architecture and [the roadmap](ROADMAP.md) governs delivery.

## Product and customers

A developer adds billing to one TypeScript application with one configuration, a catch-all handler and a database. An AI-assisted builder can install a safe default. A store can take orders across eligible African and global payment methods. A founder can manage billing without building an admin app. A self-hoster can operate the same installation with the standalone wrapper.

Apply John Ousterhout’s deep module principle from *A Philosophy of Software Design*. The caller supplies business intent and an authorized customer. Core hides amount conversions, provider state, concurrency, webhooks, retries, delivery and access rules. A new provider should change an adapter and its fixtures. A new way of rendering checkout should leave settlement unchanged.

Measure time from a clean install with a ready database and test credentials to the first **verified** test purchase. Target under five minutes. Record failures, required manual steps, and time to a verified duplicate-safe store delivery. Require no merchant-written payment migrations, cryptography or provider-specific callbacks. Entitlement reads stay local. Publish latency and throughput only against a named workload and environment.

## Developer experience

The server owns the configuration. The following example uses environment credentials and denies deployed admin access until the operator configures a mode.

```ts
import { createPay } from '@rooqx-pay/core'
import { stripe } from '@rooqx-pay/core/stripe'
import { paystack } from '@rooqx-pay/core/paystack'
import { flutterwave } from '@rooqx-pay/core/flutterwave'

export const pay = createPay({
  database: process.env.DATABASE_URL!,
  providers: [stripe(), paystack(), flutterwave()],
  routing: { byCurrency: { USD: 'stripe', NGN: 'paystack', KES: 'flutterwave' } },
  plans: {
    pro_monthly: {
      amountMinor: 2000, currency: 'USD', interval: 'month', entitlements: ['pro']
    }
  }
})
```

Accept an existing `pg.Pool`, a validated `schema` override, `referencePrefix`, routing fallback, server-side `resolveCustomer(externalId)`, credit packs, hooks and `admin.authorize`. Reject invalid or mixed modes at startup. Require a configured HTTPS application origin and an exact destination allowlist in deployed environments. Validate each rail against the actual merchant. See [configuration](rfc/RFC-006.md#configuration).

Mount `export const { GET, POST, PATCH, DELETE } = pay.nextHandler()` in the Next.js catch-all route, `app.route('/api/pay', pay.honoHandler())` in Hono or `app.use('/api/pay', pay.nodeHandler())` on a compatible Node middleware stack before body parsing. These are [test targets](OPERATIONS.md#f31). The handler rejects unregistered methods.

| Route under `/api/pay` | Method | Authority |
| --- | --- | --- |
| `/checkout/:token` and `/checkout/:token/start` | GET page, POST start | Scoped capability plus start protection. Use stored terms. |
| `/sessions/:token/status` | GET | Minimal presentation state. Internal verification is rate limited. |
| `/webhooks/:provider` | POST | Raw delivery verification and durable inbox. |
| `/cron/reconcile` | POST | `RQXP_CRON_SECRET`. A separate [Vercel wrapper](rfc/RFC-004.md#f18) handles scheduled GET. |
| `/admin/*` | Route-specific | [Admin authorization and CSRF](rfc/RFC-006.md#f21) on the server. |

### Command identity

Require a stable business identity on **every live mutation**. A stored order reference plus revision can supply checkout identity. Otherwise provide `idempotencyKey` or the equivalent `Idempotency-Key` on authenticated writes. Reject disagreeing sources. A missing key without a derivable identity fails before any mutation. Sandbox examples follow the same convention. Explicit disposable tests may generate a key and must warn that resubmission starts a different operation. Replays check authorization and intent. Different commands can have identical amounts. [RFC-003](rfc/RFC-003.md) defines the record lifetime.

### Five namespaces

| Surface | Target behavior |
| --- | --- |
| `pay.checkout.create`, `getSession` | Resolve one approved order. Return `sessionId`, `checkoutUrl`, `provider` and `reference`. A server read after ownership checks may return a receipt. [Store example](ECOMMERCE.md). |
| `pay.credits.grant`, `deduct`, `getBalance`, `getHistory` | Signed units grouped by command. Writes take customer, positive units, reason and identity. Grants may expire. Deduct atomically or reject. Cursor-page history. |
| `pay.subscriptions.startTrial`, `extendTrial`, `get`, `list`, `cancel` | Start once per eligible customer and plan. Use configured duration or exactly one of days and end. Extensions require a later end and reason. Cancel at period end by default. Reject an unsupported immediate change. |
| `pay.entitlements.check(customerId, featureKey)`, `list(customerId)` | Resolve the union of currently valid grants, trials and paid coverage. List also reports spendable credits. |
| `pay.refunds.create`, `get`, `list` | Use original payment, command ID, reason, optional positive `amountMinor` or item allocation, optional `revokeCredits`. Omission of both amount and allocation requests remaining capacity. Return the persisted status. |

### Checkout inputs

Validate a strict discriminated union at compile time and runtime. Use exactly one existing customer ID or server-created customer with stable external ID and required contact details. The mirror and `customer_provider_links` decouple the host schema. Never merge by email. All modes accept an authorized provider preference, presentation, success and cancel destinations and command identity. Reject extraneous mode fields. Validate maximum request size, line count, string length, metadata key allowlist and serialized size before allocation. Reject over-limit or unsupported fields. No client-supplied total, entitlement or account is trusted.

| Mode | Authoritative input | Result after verification |
| --- | --- | --- |
| `payment` | Positive integer `amountMinor` and currency from a server quote. A [store order](ECOMMERCE.md) adds a versioned breakdown. | One receipt. Issue configured one-time features and notify the host. |
| `credits` | Either `packId` resolving to versioned terms or a trusted server quote with `amountMinor`, `currency` and `creditAmount`. Freeze units, expiry and reversal policy. | One receipt and one purchased lot. |
| `subscription` | `planId` resolving to an eligible immutable revision. Optional configured Stripe `trialDays`. | Verified trial or billing occurrence. Issue paid receipt only for real capture. |

### An example credit pack

```ts
// Target server handler. Both helpers belong to the host application.
const user = await requireCurrentUser(request)
const order = await orders.requireOwnedCreditOrder(user.id, orderId)
const result = await pay.checkout.create({
  mode: 'credits', customerId: user.id, idempotencyKey: order.id,
  amountMinor: order.amountMinor, currency: order.currency, creditAmount: order.units,
  successUrl: routes.receipt, cancelUrl: routes.cart
})
```

Core posts credits only on verified settlement. The host never repeats this grant in a hook. A second intentional purchase has a new order ID.

## Functional requirements

| Priority and ID | Requirement | Contract |
| --- | --- | --- |
| P0 FR-1 | Single-app installation, server-only environment keys by default, optional scoped encrypted credentials in both dashboards. | [Accounts and vault](rfc/RFC-001.md#f20) |
| P0 FR-2 | Page-based `hosted_page`, `redirect` and `custom` flows. Provider-hosted card entry only. No PAN or CVV. | [Checkout](rfc/RFC-006.md), [routing](rfc/RFC-005.md) |
| P0 FR-3 | Every confirmation uses a common coordinator. Record unknown outcomes, mismatches, disputes and late charges independently. Recover even with no browser or hook. | [Settlement](rfc/RFC-001.md), [inbox](rfc/RFC-002.md), [repair](rfc/RFC-004.md) |
| P0 FR-4 | Non-transferable signed credit lots, expiry, deterministic spend and proportional reversal by default. | [Credit rules](rfc/RFC-001.md#f06) |
| P0 FR-5 | Local cardless trials, capability-gated Stripe card-first trials, provider-managed recurring charges, explicit coverage boundaries. | [Coverage](rfc/RFC-001.md#f09) |
| P0 FR-6 | Full and partial refunds, concurrent reservations, external corrections and customer-visible pending outcomes. | [Refunds](rfc/RFC-003.md#f02) |
| P1 FR-7 | Shared embedded and standalone admin views, masked diagnostics, authorized writes and scoped vault. | [Dashboard](rfc/RFC-006.md#f21) |
| P1 FR-8 | CLI, local playground, framework templates and versioned agent guidance using the same contracts. | [Distribution](rfc/RFC-006.md#configuration) |
| P0 FR-9 | One-time e-commerce for physical and digital products. Include guest checkout, item returns, durable receipts and an idempotent handoff. | [Store responsibilities](ECOMMERCE.md) |

## Boundaries and release

The merchant owns its catalog, inventory, tax determination, invoicing, shipping, identity and returns. Providers host sensitive payment entry and control recurring collection schedules. Rooqx records verified amounts, coverage and effects. A redirect never proves payment. Support depends on [provider evidence](verification/PROVIDERS.md), [operational readiness](OPERATIONS.md) and [market review](PRIVACY.md). The [roadmap](ROADMAP.md) contains the deferred scope. The [control register](verification/CONTROLS.md) records remaining proof obligations.
