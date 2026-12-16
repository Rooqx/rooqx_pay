# Rooqx Pay architecture

Imports point downward. Foundation and infrastructure are the two sublayers of Layer 1.

Each application installs Rooqx Pay independently with its own database configuration and credentials. Keep the default project and scope constraints. Both embedded and standalone dashboards share the Admin API and support the optional single-app encrypted credential vault; environment credentials remain the default. PostgreSQL outbox is the default delivery mechanism, with optional BullMQ after that path is proven. Centralized multi-project operation, dedicated QStash integration and advanced admin/vault features are deferred.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  LAYER 4: INTERFACES (Entry Points — Zero Financial Business Logic)          │
│  • SDK Facade (createPay())  • Hono HTTP Router (next / hono / node)         │
│  • Hosted Checkout HTML      • Admin API Middleware   • npx rqxp CLI         │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  LAYER 3: ORCHESTRATION & TRIGGERS (Inbound Events & Self-Healing)           │
│  • webhooks/ (raw-body HMAC + dedupe)   • reconciliation/ (Pull + Cron)      │
│  • hooks/ (hook_deliveries outbox)      • idempotency/ (4-layer guard)       │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  LAYER 2: FINANCIAL DOMAIN (Pure Invariants, State Machines & Locks)         │
│  • settlement/ (THE single Protocol 1 coordinator: verify -> fulfill -> outbox)
│  • payments/   • refunds/   • credits/ (FIFO buckets + clawback)             │
│  • subscriptions/ (trials + immutable plans)  • entitlements/  • customers/  │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  LAYER 1: INFRASTRUCTURE & FOUNDATION (IO, Crypto, Rails & Primitives)       │
│  • database/ (Kysely rooqx_pay.*, BIGINT safe-int, UUIDv7, migrations)       │
│  • vault/ (AES-256-GCM + HKDF + AAD, .env dual-key rotation)                 │
│  • providers/ (Stripe, Paystack, Flutterwave v3 native fetch() + Zod)        │
│  • queue/ (optional BullMQ)           • foundation/ (money, refs, errors)    │
└──────────────────────────────────────────────────────────────────────────────┘
```

## **The 4 Non-Negotiable Architecture Laws (Automated in CI)**

1. **Strict Downward Imports Only:** Layer 1 (`foundation/` & `infra/`) **never** imports Layer 2 (`domain/`), Layer 3 (`orchestration/`), or Layer 4 (`interfaces/`). Enforced automatically on every PR via `.dependency-cruiser.cjs`.
2. **One Settlement Funnel:** Nothing outside `domain/settlement/` may transition a payment to `succeeded` or mint checkout credits/subscriptions—guaranteeing Webhooks, Pull-on-Return, and Cron behave 100% identically.
3. **Zero HTTP Inside DB Transactions:** `infra/providers/` is never called inside an open `db.transaction()`. All row locks obey the canonical order: `idempotency_keys -> customers -> payments -> subscriptions / credit_buckets`.
4. **Zero Framework Leakage in Core:** Express, Next.js, NestJS, and React never appear in Layers 1–3; only thin adapters in `interfaces/http/` and `packages/dashboard/` touch host frameworks.


## End-to-end payment trace (target behavior; Slices 1–4)

1. An SDK or HTTP entry point invokes checkout creation; validation happens at the boundary.
2. Idempotency claims the request and records the resource / provider attempt before network IO.
3. Provider routing chooses the eligible rail by currency and configured order.
4. Outside any database transaction, a native-fetch adapter initializes hosted checkout.
5. The customer pays on the provider-hosted page; no raw card data enters Rooqx Pay.
6. Provider webhook, pull-on-return or cron verifies evidence and deduplicates it.
7. Every confirmation path calls the same domain/settlement entry point.
8. Settlement locks rows in canonical order and checks amount, currency, tenant and environment.
9. In one transaction, settlement transitions state, fulfills credits or subscription and appends events plus hook_deliveries.
10. After commit, the outbox dispatches developer hooks with retries; reconciliation converges uncertain outcomes.

CI enforces import boundaries, cycles and framework isolation via dependency-cruiser and the source-level architecture checks. Settlement internals may only be reached through their public index; the source checks guard named settlement-write operations and direct provider/HTTP calls in transaction callbacks. Static analysis cannot prove arbitrary indirect network calls, state writes or lock ordering; real-Postgres concurrency and invariant tests are mandatory in Slice 1. No financial behavior is implemented in Slice 0.
