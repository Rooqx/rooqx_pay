# Rooqx Pay

Framework-agnostic TypeScript billing engine for Stripe, Paystack and Flutterwave. **Slice 0 is an architecture scaffold.** No payments, migrations, admin operations or live provider calls are implemented yet.

## Local quickstart

Prerequisites: Node.js `>=22.14.0` package floor (`24` recommended via `.nvmrc`; `>=22.22.0` required for the PostgreSQL integration harness because `testcontainers@12.2.3` requires `>=22.22` and `undici@8.14.1` requires `>=22.19.0`), `pnpm@11.25.0`, Docker (PostgreSQL 16).

If your global default Node is older than `22.22.0`, select Node 24 for this repository without changing your global default (`nvm use`, `fnm use`, or `N_PREFIX="$HOME/.local/n" n 24 && PATH="$HOME/.local/n/bin:$PATH"`).

```sh
git clone https://github.com/Rooqx/rooqx_pay.git
cd rooqx_pay
corepack enable
corepack prepare pnpm@11.25.0 --activate
pnpm install
pnpm build
pnpm dev
```

Open [the playground](http://localhost:3000). It needs no database at this stage. For optional local Postgres, copy `.env.example` to `.env`, replace both occurrences of `LOCAL_PASSWORD` and run `docker compose up -d postgres`. Use disposable development values only. The current Compose file can forward the entire environment file to PostgreSQL. Keep all provider and application secrets out of it. See [container requirements](docs/OPERATIONS.md#f25).

`pnpm migrate` intentionally exits with an explanation until Slice 1. Do not run the archived migrations.

The standalone shell can be run with `pnpm --filter @rooqx-pay/standalone start` after building, or `docker build -f apps/standalone/Dockerfile -t rooqx-pay .` then `docker run --rm -p 127.0.0.1:3001:3001 rooqx-pay`. Its only active route is `/healthz`. All other routes fail closed.

## Exit gates

```sh
pnpm build
pnpm lint
pnpm architecture     # dependency-cruiser, AST guardrails, and architecture regression probes
pnpm publint
pnpm attw
pnpm test:unit        # isolated unit tests (no Docker or credentials)
pnpm test:contracts   # offline public-entry contract tests (requires pnpm build first)
pnpm test:integration # requires Docker + Node >=22.22.0; real PostgreSQL 16 connectivity & multi-client visibility
```

`pnpm test:integration` establishes real PostgreSQL 16 connectivity and multi-client transaction visibility only; financial scenarios `T01`–`T32` and `ECO-01`–`ECO-06` remain open for Slices 1–4.

## Documentation

Start with the [documentation index](docs/README.md) for the product spec, architecture decisions, RFCs, roadmap, and slice verification reports. Read the [architecture overview](ARCHITECTURE.md) and [ADR-001](docs/adr/ADR-001.md) before implementing a slice.

For product sales, read the [store integration design](docs/ECOMMERCE.md). The [audit register](docs/verification/CONTROLS.md) connects the 327 baseline checks to the revised requirements and the [acceptance plan](docs/verification/ACCEPTANCE.md).

The [original imported specifications](https://github.com/Rooqx/rooqx_pay/tree/e47a95cc58c9fc2f1a4ce3e7d1b6c138ff75ff2d/docs) remain available verbatim in Git history. The pre-reset NestJS/Drizzle prototype is preserved at `archive/nestjs-v0` and `archive/nestjs-v0-snapshot`.
