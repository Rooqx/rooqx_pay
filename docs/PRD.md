# **Rooqx Pay v1.0 — Product Requirements Document (PRD)**

> **Scope revision (2026-12-16):** Approved v1 scope alignment. Independent embedded installations, both dashboard modes, a scoped credential vault and optional BullMQ remain in scope. QStash integration, centralized multi-project operation and advanced admin/vault features move to post-v1.

# **1\. Document Control & Executive Summary**

| Field | Value |
| :---- | :---- |
| Product Name | Rooqx Pay |
| Target Release | v1.0 (Open Source — MIT / Apache-2.0 TBD) |
| Status | Approved Baseline (Ready for System Design & RFCs) |
| Target Audience | Global indie developers, AI-assisted ("vibe") coders, startups, and self-hosters |
| Primary Stack | Framework-agnostic TypeScript, Hono (Web Standard HTTP), Kysely (PostgreSQL) |
| Linked Artifacts | RFC-001 (Ledger & Concurrency), RFC-002 (Webhooks & Reconciliation), RFC-003 (Multi-Rail Subscriptions & Refunds), ADR-001 (Architecture Reset) |

## **Executive Summary**

Rooqx Pay is an open-source, embeddable, framework-agnostic TypeScript billing and payment engine ("Better Auth for Payments"). It allows developers to drop payments, credit wallets, subscriptions, entitlements, and refunds directly into their existing web application and PostgreSQL database—without routing secret keys through a third-party SaaS middleman or maintaining an external billing microservice.

Developers configure one or more payment rails (Stripe, Paystack, Flutterwave) via environment variables by default, or via an optional AES-256-GCM encrypted database vault for dashboard-managed credentials within a single application installation. Guided by John Ousterhout's "Deep Modules" philosophy (*A Philosophy of Software Design*), Rooqx Pay exposes a tiny, zero-headache public API while encapsulating financial correctness, idempotency, row-level locking, webhook signature verification, and multi-provider normalization underneath. It ships with an embeddable Admin Dashboard (plus a fail-closed standalone fallback), a CLI, and an official AI Agent Skill (`SKILL.md`) so developers and AI coding assistants can integrate safe monetization in minutes.

# **2\. Problem Statement & Market Wedge**

## **The Problem**

Modern indie developers and AI-assisted builders consistently avoid or break payment integrations because billing is deceptively hard:

1. **Security & Financial Footguns:** Trusting browser `onSuccess()` callbacks instead of server-verified webhooks, using floating-point arithmetic for currency, missing webhook replay protection, and allowing race conditions on credit deductions.  
2. **Multi-Rail Fragmentation:** Builders serving both African and global markets (e.g., Paystack for NGN, Flutterwave for pan-African/USD rails, Stripe for global USD/EUR) end up writing incompatible webhook handlers, customer mappings, and state machines for each rail.  
3. **High Operational & Trust Friction:** Existing open-source billing engines (such as Lago or Hyperswitch) require deploying and maintaining a separate backend service—creating an extra failure point and operational burden. Meanwhile, lightweight multi-rail SDKs stop at raw API wrappers and provide no database schema, credit ledger, subscriptions, or entitlement checks. Auth-coupled payment plugins create provider-specific tables and lock billing tightly to one auth provider.

## **Our Market Wedge**

Rooqx Pay occupies the unserved intersection of four properties:

* **Embedded First (Zero Middleman):** Runs directly inside the developer's existing app (Next.js, Hono, Express, Fastify, NestJS, Bun, or standalone Docker) using their own PostgreSQL database—no external service outage can break checkout, and no keys ever leave their infrastructure.  
* **Full Billing Engine, Not a Thin Wrapper:** Ships complete database-backed state machines for one-time checkouts, double-entry credit wallets, normalized subscriptions, entitlements, and refunds.  
* **Global \+ African Multi-Rail Out of the Box:** First-class unified support for Stripe, Paystack, and Flutterwave with deterministic currency routing.  
* **AI-Agent Native Distribution:** Built from day one with a declarative config, CLI migrator, and `SKILL.md` so AI coding agents wire up secure, idiomatic monetization without hallucinating money math or webhook cryptography.

# **3\. Goals, Non-Goals & Strict v1 Boundaries**

## **Product Goals (Measurable Targets)**

* **Time to First Safe Checkout:** A developer or AI coding agent goes from `pnpm add` to a verified end-to-end test payment in under 5 minutes.  
* **Zero-Crypto / Zero-SQL Boilerplate:** Developers never write raw webhook HMAC verification, `SELECT ... FOR UPDATE` locks, or raw SQL migrations.  
* **Deep Module Simplicity:** The entire daily-use SDK fits inside 5 predictable namespaces (`checkout`, `credits`, `subscriptions`, `entitlements`, `refunds`).  
* **Safe-by-Default Production Posture:** Fail-closed admin authentication, strict PCI-DSS SAQ A compliance (zero raw card handling), isolated Postgres schema (`rooqx_pay.*`), and automatic secret redaction in logs.  
* **Serverless Ready:** Full compatibility with Vercel, Neon, Supabase, and edge/serverless runtimes without requiring Redis or always-on background workers.

## **Explicit Non-Goals (Strict v1 Guardrails)**

To ship a rock-solid, maintainable v1.0, the following are explicitly OUT OF SCOPE:

* **No Raw Card / PAN / CVV Collection:** Rooqx Pay never collects card details directly. All sensitive payment capture occurs on provider-hosted checkout pages to stay strictly within PCI-DSS SAQ A.  
* **No Inline Popup Checkout Modals in v1:** Checkout uses full page-based flows (`hosted_page`, `redirect`, or `custom`) rather than third-party JS iframe popups, eliminating cross-origin CSP/WebView friction and third-party client script bloat.  
* **No Marketplace Splits, Escrow, or Stored-Value Payouts:** No seller subaccount payouts, P2P wallet transfers, or custody ledgers (deferred to post-v1 plugins).  
* **No Multi-ORM Schema Generation in v1:** No Prisma or Drizzle schema codegen in v1.0. Rooqx Pay owns its isolated `rooqx_pay.*` PostgreSQL schema via Kysely migrations to prevent schema tampering and ORM version breakage.  
* **No Non-PostgreSQL Databases in v1:** MySQL and SQLite/Turso adapters are deferred to v2 (isolated behind an internal `StorageAdapter` contract).  
* **No Custom Dunning / Self-Managed Subscription Billing Clock in v1:** Provider-native subscription engines handle card charging and retry schedules; Rooqx Pay owns normalized local state and entitlements.  
* **No Centralized Multi-Project Operation:** Each application installs Rooqx Pay independently with its own database configuration and credentials. Retain the seeded default project and scope constraints. Centralized multi-project hosting and management are deferred. The standalone dashboard and optional single-app Docker wrapper remain in scope.  
* **No QStash Integration in v1:** PostgreSQL outbox is the default; BullMQ remains an optional integration after the default path is proven. External HTTP schedulers remain usable.  
* **No Advanced Admin or Vault Features:** Advanced analytics, custom reporting, administrative team management, automated key rotation, external KMS and advanced credential policies are deferred.  
* **No Built-In Tax Calculation Engine:** Tax/VAT calculation relies on provider settings or future integrations.  
* **No Hybrid Credit Subscriptions (Recurring Credit Grants on Renewal) in v1:** Normal recurring subscriptions (entitlement-based) and one-time credit packs are kept strictly separate in v1.0. Automatic recurring credit top-ups tied to subscription renewal cycles are deferred to post-v1.

# **4\. Target Personas & End-to-End User Journeys**

## **Persona A: AI-Assisted Builder / "Vibe Coder"**

* **Profile:** Building an AI SaaS wrapper on Next.js \+ Supabase/Neon using Cursor, Claude Code, or Lovable. Needs credit packs and a monthly Pro plan without touching webhook math.  
* **Journey:** Installs `@rooqx-pay/core` \+ provider plugin \-\> loads `SKILL.md` \-\> runs `npx rooqx-pay init` and `npx rooqx-pay migrate` \-\> sets `DATABASE_URL` and `STRIPE_SECRET_KEY` (or `PAYSTACK_SECRET_KEY`) in `.env` \-\> mounts `/api/pay/[...all]` \-\> links users to `/api/pay/checkout/:sessionId` and checks `pay.credits.deduct()` / `pay.entitlements.check()`.

## **Persona B: Global / African Indie or E-Commerce Developer**

* **Profile:** Selling digital products, physical goods, or SaaS to customers in both Nigeria/Africa and the US/Europe. Uses Paystack for NGN and Stripe or Flutterwave for USD.  
* **Journey:** Configures multiple providers with declarative `routing.byCurrency` rules \-\> generates branded checkout pages (`hosted_page`) or wires their custom cart (`custom`) \-\> embeds `<RooqxDashboard />` directly inside their existing `/admin` route secured by their existing auth (`authorize` callback) \-\> issues partial or full refunds directly from the dashboard.

## **Persona C: Solo Founder Without an Admin Panel**

* **Profile:** Shipped an MVP fast and has no internal `/admin` UI yet, but needs to inspect transactions, verify failed webhooks, and issue customer refunds.  
* **Journey:** Sets `ROOQX_ADMIN_SECRET` in `.env` \-\> visits `/api/pay/admin` \-\> authenticates via the built-in fail-closed login screen (`HttpOnly` signed session cookie) \-\> views transactions, credit ledgers, subscriptions, and manages refunds or DB-encrypted provider keys.

## **Persona D: Single-App Self-Hoster**

* **Profile:** Runs one application and prefers a self-hosted billing deployment behind Docker.  
* **Journey:** Deploys the lightweight Hono standalone server wrapper around `@rooqx-pay/core` \-\> uses environment credentials or manages encrypted credentials for the default project via the Admin Dashboard. Each additional application installs its own Rooqx Pay instance.

# **5\. Public Developer API & Deep Module Contract (DX Spec)**

Following Ousterhout's Deep Modules design, all configuration lives in one declarative factory, and all runtime usage happens through five clean namespaces.

## **5.1 Configuration (`createPay`)**

```
import { createPay } from '@rooqx-pay/core';
import { paystack } from '@rooqx-pay/core/paystack';
import { stripe } from '@rooqx-pay/core/stripe';
import { flutterwave } from '@rooqx-pay/core/flutterwave';

export const pay = createPay({
  database: process.env.DATABASE_URL!, // or existing pg.Pool; defaults to schema 'rooqx_pay'
  schema: 'rooqx_pay', // optional override for restricted Postgres environments

  // Reads env keys automatically by default; supports optional DB-backed BYOK vault
  providers: [stripe(), paystack(), flutterwave()],

  // Optional deterministic routing (overrides array-order tie-breaking)
  routing: {
    byCurrency: {
      USD: 'stripe',
      EUR: 'stripe',
      NGN: 'paystack',
      KES: 'flutterwave',
    },
    fallback: 'stripe',
  },

  // Optional one-time customer resolver hook (caches into rooqx_pay.customers)
  resolveCustomer: async (externalId) => {
    const user = await db.users.findUnique({ where: { id: externalId } });
    return { email: user.email, name: user.name };
  },

  // Declarative plans & credit packs
  plans: {
    pro_monthly: {
      amountMinor: 2000,
      currency: 'USD',
      interval: 'month',
      entitlements: ['pro'],

      trialDays: 14, // optional trial duration
    },
  },

  // Fail-closed admin protection
  admin: {
    authorize: async (req) => {
      const user = await getCurrentUser(req);
      return user?.role === 'admin';
    },
  },
});
```

## **5.2 Framework Mounting (Single Catch-All Handler)**

Because the HTTP layer is built on Web Standard `Request -> Response` (Hono), mounting requires 1–3 lines across any modern JS runtime:

* **Next.js App Router (`/api/pay/[...all]/route.ts`):** `export const { GET, POST, PATCH, DELETE } = pay.nextHandler();`  
* **Hono:** `app.route('/api/pay', pay.honoHandler());`  
* **Express / Fastify / NestJS:** `app.use('/api/pay', pay.nodeHandler());`

## **5.3 Mounted HTTP Surface**

| Route | Method | Purpose |
| :---- | :---- | :---- |
| `/api/pay/webhooks/:provider` | POST | Raw-body signature verification, deduplication, and atomic state transitions |
| `/api/pay/checkout/:sessionId` | GET | Pre-built Rooqx Checkout Page (order summary, email, provider handoff) |
| `/api/pay/checkout/:sessionId/start` | POST | Server-side provider session initialization & redirect handoff |
| `/api/pay/sessions/:sessionId/status` | GET | Authoritative server-side status check for post-redirect confirmation UI |
| `/api/pay/cron/reconcile` | POST | Serverless-friendly reconciliation endpoint (protected by `RQXP_CRON_SECRET`) |
| `/api/pay/admin/*` | GET/POST | Fail-closed Admin API and optional standalone fallback Dashboard UI |

## **5.4 Core SDK Namespaces (5 Deep Modules)**

1. **`pay.checkout`**:  
   * `pay.checkout.create({ customerId | customer, mode: 'payment' | 'credits' | 'subscription', presentation?: 'hosted_page' | 'redirect' | 'custom', amountMinor?, currency?, planId?, creditAmount?, lineItems?, provider?, successUrl, cancelUrl, idempotencyKey? })` \-\> returns `{ sessionId, checkoutUrl, provider, reference }`.  
   * `pay.checkout.getSession(sessionId)` \-\> authoritative session & payment status.  
2. **`pay.credits`**:  
   * `pay.credits.getBalance(customerId)` \-\> current integer balance derived from immutable double-entry ledger.  
   * `pay.credits.grant({ customerId, amount, reason, expiresAt?, idempotencyKey? })` \-\> atomic credit grant.  
   * `pay.credits.deduct({ customerId, amount, reason, idempotencyKey? })` \-\> atomic `SELECT ... FOR UPDATE` deduction; rejects insufficient balance without negative race conditions.  
   * `pay.credits.getHistory(customerId, pagination)` \-\> full audit trail.  
3. **`pay.subscriptions`**:  
   * `pay.subscriptions.startTrial({ customerId | customer, planId, days?, trialEnd?, idempotencyKey? })` \-\> starts a cardless local trial (`status: 'trialing'`) that works uniformly across Stripe, Paystack, and Flutterwave.  
   * `pay.subscriptions.extendTrial(subscriptionId, { days? | trialEnd?, reason? })` \-\> extends an active trial (updates local `trial_end` with an immutable audit event, and syncs `trial_end` via API for Stripe-native card-first trials).  
   * `pay.subscriptions.list(customerId)` / `pay.subscriptions.get(subscriptionId)`.  
   * `pay.subscriptions.cancel(subscriptionId, { atPeriodEnd?: boolean })`.  
4. **`pay.entitlements`**:  
   * `pay.entitlements.check(customerId, featureKey)` \-\> fast local boolean check across active/trialing subscriptions and grants.  
   * `pay.entitlements.list(customerId)` \-\> all active entitlements and remaining credit balance.  
5. **`pay.refunds`**:  
   * `pay.refunds.create({ paymentId, amountMinor?, reason?, idempotencyKey? })` \-\> initiates full (omit `amountMinor`) or partial refund; transitions asynchronously via webhooks.  
   * `pay.refunds.list({ paymentId? })` / `pay.refunds.get(refundId)`.

# **6\. Functional Requirements (Prioritized P0 / P1 / P2)**

## **FR-1: Zero-Friction Setup & Hybrid Key Management (P0)**

* **`.env` Default:** Automatically resolves provider credentials from standard environment variables (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `PAYSTACK_SECRET_KEY`, `FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_WEBHOOK_SECRET`) with strict Zod startup validation.  
* **Optional DB-Backed BYOK Vault:** Environment credentials remain the default. The optional dashboard vault supports one installation's provider credentials only, with AES-256-GCM encryption/decryption, HKDF and AAD binding, a master key held outside the database, credential validation, strict admin authorization, test/live isolation, masked responses and log redaction, audit logs, safe replacement/revocation, historical payment/refund compatibility, and basic manual key rotation and backup/recovery. Automated rotation, external KMS, advanced credential policies and multi-project credential management are deferred.  
* **Immutable Key Rotation:** Replacing an active provider key marks the old row `revoked` and inserts a new row with a new UUID; historical payments remain bound via `merchant_account_id` so historical verifications and refunds always use the exact credential set that authorized the original charge.  
* **Fail-Closed Credential Verification:** Connecting new BYOK keys verifies them live against the provider API and rejects on auth, timeout, or 5xx errors.

## **FR-2: Unified Page-Based Checkout & Multi-Rail Routing (P0)**

* **Single Primitive (`CheckoutSession`):** Unifies one-time payments, credit pack purchases, and subscriptions under one session model supporting three page-based presentation modes:  
  * `hosted_page` (default for one-time e-commerce & credit purchases): Serves a clean, responsive, brandable checkout page at `/api/pay/checkout/:sessionId` showing line items, total, customer info, and optional currency/provider selection before handing off to the provider's secure payment page.  
  * `redirect` (default for subscriptions; supported for all modes): Sends the customer directly to the provider's hosted checkout page (Stripe Checkout, Paystack Checkout, Flutterwave Standard).  
  * `custom` (headless): Allows developers with their own custom checkout page UI to initialize sessions server-side and redirect/render status themselves.  
* **Deterministic Routing Hierarchy:**  
  1. Explicit per-call `provider` override always wins.  
  2. Declarative `routing.byCurrency` map \+ `fallback`.  
  3. Array order in `providers: [...]` acts as deterministic tie-breaker; startup logs a clear notice whenever configured providers overlap on a supported currency without an explicit `byCurrency` rule.  
* **Customer Resolution:** Maintains an internal `rooqx_pay.customers` mirror table \+ `customer_providers` mapping. Supports both inline lazy upsert (`customer: { id, email, name }`) and a one-time `resolveCustomer(externalId)` config hook—zero direct coupling to the developer's `users` table or ORM.

## **FR-3: Payment Lifecycle, Webhooks, Idempotency & Reconciliation (P0)**

* **Authoritative State Machine:** `pending` \-\> `processing` \-\> `succeeded` \| `failed` \| `cancelled` \| `disputed`, plus separate refund states (`refund_pending`, `partially_refunded`, `refunded`).  
* **Pre-Recorded Attempt Ledger:** Persists `payments` and `provider_transactions` rows BEFORE invoking the external provider API (outside open DB transactions so network latency never holds DB locks).  
* **Uncertainty & Discrepancy Protection:**  
  * Network timeouts / 5xx responses during initialization record an `initialization_uncertain` event and leave the attempt `pending` for reconciliation rather than falsely marking it `failed`.  
  * Verification checks `providerReference`, `status`, `amountMinor`, and `currency` strictly. Any amount or currency mismatch quarantines the payment as `disputed` and logs a `payment.financial_discrepancy` event without fulfilling the order.  
* **Webhook Processing:** Verifies raw request body signatures (Stripe `Stripe-Signature`, Paystack `x-paystack-signature` HMAC-SHA512, Flutterwave `verif-hash` / v4 signature), persists and deduplicates events in `rooqx_pay.webhook_events` via unique `(provider, provider_event_id)` constraint, and executes state transitions inside an ACID DB transaction with `SELECT ... FOR UPDATE` row locks.  
* **Layered Idempotency:** Outbound provider calls, webhook ingestion, and HTTP `Idempotency-Key` headers are 100% abstracted internally. SDK mutations accept an optional `idempotencyKey?: string` for exact-once application-level retry safety.  
* **Serverless Reconciliation (P1):** Exposes an authenticated `POST /api/pay/cron/reconcile` endpoint (callable via Vercel Cron, GitHub Actions, or other external HTTP schedulers) that polls stale `pending` / `uncertain` transactions and unresolved refunds against providers to self-heal missed webhooks.

## **FR-4: Double-Entry Credit Ledger (P0)**

* **Immutable Ledger Architecture:** Stores balances via an append-only `credit_ledger_entries` table (signed integer deltas, `balance_after`, `reason`, `reference_type`, `reference_id`, `idempotency_key`) plus a row-locked `credit_accounts` balance cache for O(1) reads.  
* **Concurrency Safety:** Every `deduct` runs inside a Postgres transaction acquiring `SELECT ... FOR UPDATE` on the customer's credit account row, strictly enforcing `balance >= deductAmount` so parallel requests can never drive balances negative.  
* **Automatic Fulfillment:** Completing a credit-pack checkout automatically credits the customer's ledger within the same atomic transaction that marks the payment `succeeded` (manual grants are also supported via `pay.credits.grant()`).  
* **Credit Expiration (P1):** Optional `expiresAt` support for promotional or monthly-resetting credit buckets.

## **FR-5: Provider-Native Subscriptions & Entitlements (P0)**

* **Provider-Managed Billing Clock:** Delegates recurring charging, card-expiry handling, and dunning retries to Stripe, Paystack, and Flutterwave native subscription engines.  
* **Normalized Local Mirror:** Syncs subscription lifecycle events via webhooks into `rooqx_pay.subscriptions` using unified states (`trialing`, `active`, `past_due`, `canceled`, `expired`) with `currentPeriodStart`, `currentPeriodEnd`, and `cancelAtPeriodEnd`.  
* **Entitlements Engine:** Derives feature access (`pay.entitlements.check(customerId, 'pro')`) purely from local Postgres state in sub-millisecond reads—zero live provider API calls on the hot path.  
* **Plan Mapping:** Declarative `plans` config maps friendly plan IDs to provider plan/price codes (with optional CLI sync helper to create missing provider plans automatically).  
* **Trials & Trial Extensions (P0):** Supports two clean trial paths: (1) **Cardless Local Trials** (`pay.subscriptions.startTrial()`), managed entirely in `rooqx_pay.subscriptions` (`status = 'trialing'`) so developers can offer and extend free trials (`pay.subscriptions.extendTrial()`) identically across Stripe, Paystack, and Flutterwave without requiring upfront card collection; and (2) **Provider-Native Card-First Trials** on Stripe (`trialDays` passed to Stripe Checkout, with `extendTrial()` updating Stripe's `trial_end` via API). Because Paystack and Flutterwave lack native trial-period and trial-extension subscription parameters, card-first trials on those rails are explicitly rejected with a clear typed error in v1 rather than using brittle micro-charge workarounds. `pay.entitlements.check()` grants access while `status === 'active'` or (`status === 'trialing'` and `trial_end > NOW()`). Trial extensions are also exposed in the Admin Dashboard and logged in the audit trail.

## **FR-6: Full & Partial Refunds (P0)**

* **First-Class Domain Object:** Maintains a dedicated `rooqx_pay.refunds` table with lifecycle states (`pending`, `processing`, `needs_attention`, `succeeded`, `failed`).  
* **Cumulative Guardrail:** Enforces atomically via row lock that `SUM(non_failed_refunds) + requested_amount <= payment.amount_minor`.  
* **Asynchronous Truth:** Calling `pay.refunds.create()` creates a `pending` refund record and invokes the provider API; payment status transitions to `partially_refunded` or `refunded` only upon authoritative provider confirmation/webhook (handling Paystack `refund.processed` / `refund.failed` / `refund.needs-attention`, Stripe `refund.updated` / `charge.refunded`, and Flutterwave refund webhooks/polling).  
* **Credit Clawback Option (P1):** Optional flag `revokeCredits?: boolean` when refunding a credit-pack purchase to record a compensating ledger entry.

## **FR-7: Embedded & Standalone Admin Dashboard (P1)**

* **Embeddable React Component (`@rooqx-pay/dashboard`):** Exported `<RooqxDashboard apiBaseUrl="/api/pay/admin" />` component that developers drop directly into their existing `/admin` route.  
* **Lightweight Standalone Fallback:** Pre-built SPA served directly at `/api/pay/admin` for founders without an existing admin panel.  
* **Core Capabilities:** Search/filter payments, inspect immutable `payment_events` timelines, view/adjust customer credit ledgers, inspect/cancel subscriptions, trigger full/partial refunds, inspect webhook delivery logs, and manage the scoped BYOK provider credentials. Expose the same essential management capabilities in embedded and standalone mode, without advanced analytics, custom reporting or team management.  
* **Fail-Closed Security Model:**  
  1. If `admin.authorize(req)` is configured, every `/api/pay/admin/*` API request runs `authorize(req)` server-side (protecting backend routes even if someone bypasses frontend `/admin` guards).  
  2. If `ROOQX_ADMIN_SECRET` is configured, standalone login issues an `HttpOnly`, `SameSite=Strict`, `Secure` signed session cookie.  
  3. If neither is configured: permitted on `localhost` in `development` mode with a loud warning banner; **hard-locked with `403 Forbidden` in `production`** alongside a log message showing the exact 3 lines required to secure it.

## **FR-8: CLI & AI Agent Distribution (P1)**

* **`@rooqx-pay/cli`:**  
  * `npx rooqx-pay init`: Interactive setup generating `pay.ts`, route handler snippet, and `.env.example`.  
  * `npx rooqx-pay migrate`: Runs versioned SQL migrations inside the dedicated `rooqx_pay.*` schema.  
  * `npx rooqx-pay verify-env`: Validates DB connection, schema state, and live/test provider credentials.  
  * `npx rooqx-pay webhook-test`: Sends signed synthetic webhook payloads locally to test fulfillment without exposing localhost.  
* **Official AI Agent Skill (`SKILL.md`):** Concise, deterministic integration instructions bundled in the repo and npm package for Cursor, Claude Code, Codex, and Windsurf—enforcing minor-unit amounts, page-based checkout handoff, webhook-only fulfillment, and natural idempotency keys.

# **7\. Provider Capability Matrix (Stripe vs. Paystack vs. Flutterwave)**

| Capability | Stripe | Paystack | Flutterwave (v3 / v4) | Rooqx Pay v1 Normalization |
| :---- | :---- | :---- | :---- | :---- |
| **Primary Regions & Currencies** | Global (135+ currencies; USD, EUR, GBP, etc.) | Africa (NGN, GHS, ZAR, KES, XOF \+ eligible USD) | Pan-Africa \+ Global (30+ currencies; NGN, KES, GHS, UGX, ZAR, USD, GBP, EUR) | Deterministic routing via `byCurrency`, `fallback`, or provider array order |
| **One-Time Checkout** | Checkout Sessions (`mode: 'payment'`) | `POST /transaction/initialize` \-\> `authorization_url` | Standard Hosted Checkout (`POST /v3/payments` / v4 checkout) \-\> hosted link | Unified `CheckoutSession` (`hosted_page`, `redirect`, `custom`) |
| **Amount Unit** | Integer minor units (cents; zero-decimal currencies handled) | Integer minor units (kobo/pesewas/cents) | Major decimal units in API payload (converted safely at adapter edge) | Core stores **strict `bigint` minor units**; Flutterwave adapter converts cleanly at boundary |
| **Subscriptions** | Checkout Sessions (`mode: 'subscription'`) \+ Prices/Subscriptions API | Plans \+ Subscriptions API (`plan` code on initialize) | Payment Plans \+ Subscriptions API | Provider-native billing clock mirrored into local `subscriptions` \+ `entitlements` |
| **Trials & Trial Extensions** | Native `trial_period_days` \+ `trial_end` updates via API; also supports Rooqx cardless local trials | No native `trial_days` or trial-extension API (supports Rooqx cardless local trials cleanly) | No native trial-period API on payment plans (supports Rooqx cardless local trials cleanly) | Unified cardless local trials (`startTrial` / `extendTrial`) across all 3 rails \+ native card-first trial sync on Stripe |
| **Full & Partial Refunds** | `POST /v1/refunds` (full or partial `amount`, idempotency header) | `POST /refund` (full or partial `amount`, custom `reference`; 180-day window; `needs-attention` state for bank details) | `POST /v3/transactions/:id/refund` & v4 `POST /refunds` (full/partial; min thresholds e.g. NGN 100 / KES 10; channel-specific timelines) | Unified `pay.refunds.create()` with async webhook confirmation & `needs_attention` surfacing |
| **Webhook Verification** | `Stripe-Signature` (HMAC-SHA256 \+ timestamp replay tolerance) | `x-paystack-signature` (HMAC-SHA512 over raw body) | `verif-hash` (v3) / HMAC signature (v4) over raw body | Adapter-specific raw-body verification before JSON parsing |
| **Test vs. Live Isolation** | Distinct `sk_test_` / `sk_live_` keys | Distinct `sk_test_` / `sk_live_` keys | Distinct sandbox / live credentials | Strict `environment` (`test` \| `live`) column \+ DB `CHECK` constraint |

# **8\. Non-Functional Requirements & Financial Security Invariants**

These 10 engineering invariants are non-negotiable across every RFC, ADR, and pull request:

1. **Integer Minor-Unit Money Only:** All monetary columns use 64-bit PostgreSQL `BIGINT` in minor units with `CHECK (amount_minor > 0)`. Floating-point arithmetic is banned everywhere in core logic.  
2. **Schema Isolation (`rooqx_pay.*`):** All tables reside in a dedicated PostgreSQL schema, protecting financial state from accidental ORM mutations and Supabase `public` PostgREST exposure.  
3. **Never Trust Client Callbacks:** Browser redirects (`successUrl`) are UX signals only. Fulfillment, entitlements, and credit grants occur solely after server-verified webhooks or authoritative provider API verification.  
4. **Atomic Row-Locked Transitions:** Every payment status transition, credit deduction, and refund cap check executes inside an ACID transaction with `SELECT ... FOR UPDATE` to eliminate concurrent double-fulfillment or double-spend races.  
5. **No Network Calls Inside DB Transactions:** External HTTP calls to Stripe, Paystack, or Flutterwave must never hold an open PostgreSQL transaction or connection lock.  
6. **Strict Reference, Amount & Currency Verification:** Provider `HTTP 200` is never sufficient. Verification checks exact `providerReference`, normalized `status === 'success'`, exact `amountMinor`, and exact ISO-4217 `currency`; mismatches quarantine the record as `disputed`.  
7. **Immutable Financial Audit Trail:** Every state transition appends an immutable record to `payment_events` (and `credit_ledger_entries` for credits) with `source`, `correlation_id`, and metadata. Foreign keys use `ON DELETE RESTRICT`.  
8. **Fail-Closed Security Everywhere:** Raw-body webhook signature validation, fail-closed production admin authentication, fail-closed BYOK key verification, and mandatory non-default `ENCRYPTION_KEY` in production when BYOK vault is enabled.  
9. **Zero Secret Leakage:** Provider secret keys, webhook secrets, authorization headers, and raw encryption keys are strictly redacted from logs, API responses, and error payloads.  
10. **Provider Failure Resilience:** Timeouts and 5xx errors are classified as `uncertain` (never falsely `failed`), preserving recovery via idempotent webhooks and scheduled reconciliation.

# **9\. High-Level Architecture & Package Topology**

Rooqx Pay resets from a NestJS-coupled backend into a clean `pnpm` \+ Turborepo TypeScript monorepo with zero heavy runtime framework dependencies:

| Package | Responsibility |
| :---- | :---- |
| `@rooqx-pay/core` | Pure TypeScript domain engine, Kysely Postgres storage & migrations (`rooqx_pay.*`), Hono Web Standard HTTP router & framework adapters (Next.js, Node/Express, Hono, NestJS), AES-256-GCM encryption vault, state machines, credit ledger, entitlements, and subpath provider adapters (`/stripe`, `/paystack`, `/flutterwave`). |
| `@rooqx-pay/dashboard` | Pre-built React `<RooqxDashboard />` component for embedding in developer `/admin` routes \+ lightweight static bundle for `/api/pay/admin` standalone fallback. |
| `@rooqx-pay/cli` | `init`, `migrate`, `verify-env`, `webhook-test`, and AI `SKILL.md` scaffolding. |
| `apps/standalone` | Optional thin Hono \+ Docker server wrapping `@rooqx-pay/core` for optional single-application self-hosting. No centralized multi-project service in v1. |

## **Assets Retained From Existing Codebase**

Core financial domain patterns already implemented in `rooqx_pay-main` are preserved and migrated into `@rooqx-pay/core`: minor-unit `bigint` schemas, composite tenant foreign keys, append-only payment\_events, pre-recorded provider\_transactions, uncertain timeout classification, `disputed` mismatch quarantine, immutable BYOK key rotation, and AES-256-GCM encryption. NestJS DI wrappers, legacy Paystack-only global env requirements, and stale marketplace docs will be retired (documented in ADR-001).

# **10\. Phased Delivery Plan, Exit Criteria & Risk Register**

## **Phased Vertical Slices (v1.0 Roadmap)**

* **Slice 1 — Foundation & Core Payment Pipeline (v0.1):** Monorepo reset, Kysely `rooqx_pay.*` schema & migrator, `.env` \+ BYOK provider registry, Stripe \+ Paystack \+ Flutterwave adapters, unified page-based `CheckoutSession` (`hosted_page`, `redirect`, `custom`), raw-body webhook ingestion with row-locked state transitions, `pay.checkout`, and `npx rooqx-pay migrate`.  
  * *Exit Criteria:* End-to-end sandbox payment passes on all 3 rails with duplicate-webhook and concurrent-verify race tests passing.  
* **Slice 2 — Double-Entry Credit Ledger (v0.2):** `credit_accounts` \+ `credit_ledger_entries`, atomic `grant`/`deduct`/`getBalance`/`getHistory`, automatic checkout-to-credit fulfillment, concurrency stress tests.  
  * *Exit Criteria:* 100 concurrent `deduct` calls against a limited balance produce zero negative balances and exact ledger reconciliation.  
* **Slice 3 — Subscriptions, Entitlements, Refunds & Reconciliation (v0.3):** Normalized `subscriptions` \+ `entitlements.check()`, cardless & Stripe-native subscription trials plus `extendTrial()`, `pay.refunds` (full/partial \+ webhook sync \+ `needs_attention` handling), and `POST /api/pay/cron/reconcile`.  
  * *Exit Criteria:* Full lifecycle verified across Stripe, Paystack, and Flutterwave test environments including cancellation, trial creation and trial extension, and partial refund cap enforcement.  
* **Slice 4 — Admin Dashboard, CLI Polish & AI Skill GA (v1.0):** Embeddable `<RooqxDashboard />`, fail-closed standalone `/api/pay/admin` fallback and scoped dashboard credential vault, `npx rooqx-pay init` / `webhook-test`, official `SKILL.md`, comprehensive documentation, and security audit checklist.  
  * *Exit Criteria:* Fresh Next.js \+ Postgres app reaches working checkout \+ credit wallet \+ secured admin panel in under 5 minutes using only the CLI and `SKILL.md`.

## **Top Risks & Mitigations**

| Risk | Impact | Mitigation |
| :---- | :---- | :---- |
| **Serverless Missed Webhooks** | Paid orders stay `pending` if app times out or webhook URL was briefly down | Ship `POST /api/pay/cron/reconcile` \+ `GET /api/pay/sessions/:id/status` fallback verification against the provider API when a user returns to `successUrl`. |
| **Flutterwave v3 vs. v4 API Drift & Major-Unit Rounding** | Silent decimal rounding bugs or breaking auth headers | Isolate decimal \<-\> `bigint` minor-unit conversion strictly inside the Flutterwave adapter using integer string math (never JS floats) and target a pinned API version contract with contract tests. |
| **Exposed Admin Dashboard in Production** | Attackers trigger unauthorized refunds or inspect customer data | Enforce fail-closed middleware: refuse `/api/pay/admin/*` in production unless `admin.authorize` or `ROOQX_ADMIN_SECRET` is explicitly configured. |
| **BYOK `ENCRYPTION_KEY` Loss or Weak Key** | Encrypted merchant keys become unrecoverable | Keep `.env` as the zero-friction default; reject weak/default `ENCRYPTION_KEY` at boot in production; document key-rotation and backup procedures clearly. |
| **Provider Subscription Edge-Case Divergence** | Complex upgrades/proration fail unevenly across Stripe vs. Paystack/Flutterwave | Restrict v1 subscription abstraction to the clean common denominator (fixed-interval plans, cancel at period end, normalized statuses) with a typed `providerOptions` escape hatch. |

