---
name: rooqx-security
description: Enforces tenant/mode/customer scope isolation, fail-closed Admin API authorization and sessions, raw webhook verification, hosted checkout CSP/CSRF, AES-256-GCM vault and rotation, log redaction, PostgreSQL role boundaries, privacy/erasure across restores, and synthetic-only test fixtures. Use when implementing auth, cryptography, HTTP routes, logging, containers, or DB roles.
---

# Rooqx Pay Security and Privacy

Assume every browser payload, proxy header, redirect URL, and unauthenticated request is untrusted.

## Inputs

- [RFC-001](../../../docs/rfc/RFC-001.md) (`F05`, `F20`, `F23`, `F26`), [RFC-002](../../../docs/rfc/RFC-002.md) (`Intake protocol`), [RFC-004](../../../docs/rfc/RFC-004.md) (`Return path`, `F18`), [RFC-006](../../../docs/rfc/RFC-006.md) (`Checkout`, `F21`, `F22`, `Configuration`)
- [OPERATIONS.md](../../../docs/OPERATIONS.md) (`F25`), [PRIVACY.md](../../../docs/PRIVACY.md) (`F24`), [CONTROLS.md](../../../docs/verification/CONTROLS.md) (`SEC-01`–`SEC-27`, `PRV-01`–`PRV-18`)

## Procedure

1. **Enforce composite scope and ownership**:
   - Include `project_id` and `environment` (`test`/`live`) in every table, query, key, and foreign key (`F05`). Never mix modes, merge customers by email, or infer ownership from provider metadata alone.
2. **Authenticate HTTP surfaces fail-closed**:
   - **Webhooks** ([RFC-002](../../../docs/rfc/RFC-002.md)): mount `POST /api/pay/webhooks/:provider` before JSON/form body parsers, cap streaming reads at 1 MiB, verify active endpoint secrets in constant time, and discard rejected payloads.
   - **Checkout** ([RFC-006](../../../docs/rfc/RFC-006.md)): store only 256-bit capability token hashes; `GET` is read-only; `POST /start` validates short-lived HMAC (token digest + session + purpose + expiry), exact `Origin`, same-site fetch metadata, and destination allowlist. Serve zero-JS HTML, `Cache-Control: private, no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and restrictive CSP.
   - **Cron** ([RFC-004#f18](../../../docs/rfc/RFC-004.md#f18)): `POST /api/pay/cron/reconcile` validates `RQXP_CRON_SECRET` in constant time; separate Vercel `GET` handler validates `CRON_SECRET`.
   - **Admin API** ([RFC-006#f21](../../../docs/rfc/RFC-006.md#f21)): share one server action map (`viewer`, `operator`, `owner`) across embedded and standalone modes. Embedded boolean `true` grants read-only `viewer`; writes require an identified `actorId` and fail closed on thrown errors. Standalone mode requires `ROOQX_ADMIN_SECRET` (`>= 32` random bytes), HKDF-SHA256 (`rqxp-admin-session`), revocable DB-hashed sessions (8h max, 5m reauth for sensitive writes), `__Host-rqxp_admin_session` (`Secure; HttpOnly; SameSite=Strict; Path=/`), exact `Origin` + CSRF + `X-RQXP-Admin: 1`, and cross-instance login rate limits (5 per keyed IP digest / 15m).
3. **Protect vault secrets and key rotation** ([RFC-001#f20](../../../docs/rfc/RFC-001.md#f20)):
   - Use 32-byte master keys (`ENCRYPTION_KEYS` format `2:<b64>,1:<b64>`), HKDF-SHA256 with deployment salt and distinct purpose labels, unique 96-bit nonces per `(project_id, environment, key_version)`, AES-256-GCM 128-bit tags, and length-delimited canonical AAD (app, environment, provider, merchant, secret ID, purpose, version).
   - Never fall back to another merchant or a revoked credential; revocation overrides overlap and restored backups immediately.
4. **Prevent sensitive data leaks and isolate containers** ([RFC-006#f22](../../../docs/rfc/RFC-006.md#f22), [OPERATIONS.md#f25](../../../docs/OPERATIONS.md#f25)):
   - Redact secrets, tokens, bearer checkout/redirect URLs, auth headers, bank details, PAN/CVV, and raw IPs across Pino logs, thrown errors, idempotency caches, hook payloads, queue jobs, CLI output, and proxy paths.
   - Pass only `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB` to PostgreSQL in Compose; keep non-root standalone container images free of secret files and dev fixtures.
5. **Enforce DB privilege boundaries and privacy holds** ([RFC-001#f23](../../../docs/rfc/RFC-001.md#f23), [PRIVACY.md](../../../docs/PRIVACY.md)):
   - Separate migration owner, restricted runtime, credential worker, and reporting/cleanup roles. Protect append-only history tables with `protect_history` triggers and missing `UPDATE`/`DELETE`/`TRUNCATE` grants for runtime.
   - Keep erasable contact ciphertext separate from financial history; enforce suppression records and legal holds across scrub and backup restoration (`T30`).
6. **Use synthetic fixtures only**: Never commit real API keys, tokens, webhooks, or customer PII; keep `.gitleaksignore` minimal and reviewed.

## Failure cases

- Express/Next body parsing consuming raw webhook bytes before signature verification.
- Accepting `admin.authorize` boolean `true` for refunds, credit adjustments, or credential edits.
- Caching a reusable `checkoutUrl` or raw bank account details inside `idempotency_keys.safe_response`, Pino logs, or BullMQ payloads.
- Reusing a nonce under `(key_version, nonce)` or skipping `merchant_ref` verification on credential rotation.
- Exposing public/wildcard CORS or unauthenticated preview writes outside trusted loopback test mode.

## Required evidence

- Negative tests for every role, session, CSRF, `Origin`, capability expiry, AAD-tamper, key-revocation, and erasure/hold scenario (`T07`, `T08`, `T28`, `T29`, `T30`, `ECO-01`).
- Diagnostic-sink inspection with synthetic secrets (`T29`) and Compose/image layer inspection (`F25`).

## When to pause

- An auth boundary, proxy trust rule, or market/privacy hold rule is unclear or conflicts with host assumptions—pause and record the decision.
