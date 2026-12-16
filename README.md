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

Read [ARCHITECTURE.md](ARCHITECTURE.md), [ADR-001](docs/ADR-001.md), the [PRD](docs/PRD.md) and [ROADMAP](docs/ROADMAP.md) before implementing any slice. All specifications in `docs/` are the full Google Docs Markdown exports. Legacy code is archived at `archive/nestjs-v0` / `archive/nestjs-v0-snapshot`.
