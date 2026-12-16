# Rooqx Pay architecture

**Slice 0** contains the package boundaries and CI guardrails. The payment flow below is the v1 design. Each application installs its own database configuration, default project, credentials, scheduler and dashboards. Test and live are independent scopes.

## Four layers

| Layer | Responsibilities | Boundary |
| --- | --- | --- |
| 4 · Interfaces | `createPay`, Hono and Node handlers, checkout HTML, admin, CLI | Authenticate and validate input. No price decisions or settlement writes here. |
| 3 · Orchestration | Idempotency, provider calls, inbox, hook dispatcher and reconciliation | Own durable work, timeouts and retries. Pass verified observations into the domain. |
| 2 · Domain | Customers, checkout, payments, settlement, refunds, credits, subscriptions, entitlements | Own transaction protocols, financial state and time-aware eligibility. |
| 1 · Foundation and infrastructure | Exact money, references, errors, Zod, Kysely, vault, native fetch adapters and optional queue | Provide primitives and scoped I/O. Keep external schemas and secrets private. |

Dependencies point down. Keep framework code out of layers 1–3. Expose only the settlement index to callers. Only `domain/settlement` may recognize captures, issue purchase receipts, apply purchase grants or advance paid coverage. Use the [canonical lock order](docs/rfc/RFC-001.md#f08). Supply no network capability to a transaction. Database locks end before HTTP begins.

## Trace a purchase

```mermaid
flowchart TD
  A[Server approves order] --> B[Commit attempt and claim]
  B --> C[Provider checkout]
  C --> D[Authenticated inbox]
  C --> E[Return or scheduled lookup]
  D --> F[Verify resource and ownership]
  E --> F
  F -->|Mismatch| G[Record review case]
  F -->|Pending| H[Set next check]
  H --> E
  F -->|Verified| I[Lock and settle once]
  I --> J[Commit receipt and grants]
  J --> K[Dispatch persisted hook]
  K --> L[Store claims receipt and queues delivery]
```

The receipt, events, grants and outbox commit in **one** financial transaction. A distinct late charge remains visible even when no new receipt may issue. [Order fulfillment](docs/ECOMMERCE.md) is a separate transaction in the merchant application. Store effects require their own durable deduplication.

## What CI can establish

Dependency-cruiser and source checks guard direction, cycles, framework dependencies, settlement entry points and selected direct calls. They cannot prove transitive I/O, access control, lock order or recovery. [Real database races, provider fixtures and recovery drills](docs/verification/ACCEPTANCE.md) remain required.

See [ADR-001](docs/adr/ADR-001.md) for topology, [PRD](docs/PRD.md) for the public surface and [the roadmap](docs/ROADMAP.md) for implementation order.
