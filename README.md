# Rooqx Pay

Framework-agnostic TypeScript billing engine for Stripe, Paystack and Flutterwave. **Slice 0 is an architecture scaffold, not payment software.** No payments, migrations, admin operations or live provider calls are implemented yet.

## Local quickstart

Prerequisites: Node.js 22.14+ (24 recommended), pnpm 11.25.0, Docker (PostgreSQL 16).

```sh
git clone https://github.com/Rooqx/rooqx_pay.git
cd rooqx_pay
corepack enable
corepack prepare pnpm@11.25.0 --activate
pnpm install
cp .env.example .env
# Replace LOCAL_PASSWORD in .env (both DATABASE_URL and POSTGRES_PASSWORD).
docker compose up -d postgres
pnpm build
pnpm migrate
pnpm dev
```

**Slice 0 note:** `pnpm migrate` intentionally exits nonzero, explaining that RFC-001 migration 001 arrives in Slice 1; do not run the legacy migrations or treat this as a provisioned database. Continue with `pnpm dev` independently to view the scaffold at http://localhost:3000. The playground does not need a database until Slice 1.

The standalone shell can be run with `pnpm --filter @rooqx-pay/standalone start` after building, or `docker build -f apps/standalone/Dockerfile -t rooqx-pay .` then `docker run --rm -p 127.0.0.1:3001:3001 rooqx-pay`. Its only active route is `/healthz`; all other routes fail closed.

## Exit gates

```sh
pnpm build
pnpm lint
pnpm architecture
pnpm publint
pnpm attw
pnpm test:integration # requires Docker; real PostgreSQL 16 smoke test
```

## Documentation

Start with the [documentation index](docs/README.md) for the product spec, architecture decisions, RFCs, roadmap, and slice verification reports. Read the [architecture overview](ARCHITECTURE.md) and [ADR-001](docs/adr/ADR-001.md) before implementing a slice.

The [documentation index](docs/README.md) tracks the revised v1 specifications. The [original imported specifications](https://github.com/Rooqx/rooqx_pay/tree/e47a95cc58c9fc2f1a4ce3e7d1b6c138ff75ff2d/docs) remain available verbatim in Git history. The pre-reset NestJS/Drizzle prototype is preserved at `archive/nestjs-v0` and `archive/nestjs-v0-snapshot`.
