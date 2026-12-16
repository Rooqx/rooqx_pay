# Production operations and open-source releases

**v1 requirements · 16 December 2026.** These are release gates and procedures to exercise. Assign an incident lead, merchant support contact, database owner, credential owner, release maintainer and privacy contact per installation. Record a backup owner for each duty. The [acceptance suite](verification/ACCEPTANCE.md) requires evidence.

## Service health

Use allowlisted structured events with UTC time, correlation ID, safe resource type and opaque ID, action, result code, latency, attempt number and owner generation. Keep high-cardinality identifiers out of metric labels. Separate test and live measurements, and keep totals scoped to each merchant and currency. Never aggregate different currencies into one value. Redact before instrumentation, including thrown errors, retry logs, proxy paths and CLI output.

Trace one correlation ID across checkout, adapter, inbox, settlement, outbox and worker. Count attempts and successes, rejections and unknowns by operation, rail and mode. Record intake lag, process duration, retry and dead-letter count, queue depth, age, confirmed value without a disposition, reconciliation age and scrub failures. Restrict support exports to redacted IDs, safe reasons, versions, timestamps and aggregate counters. Audit the requester and expiry.

## F30

**Make recovery measurable and rehearsable**

Measure paid-but-unfulfilled age, unknown outcome age, pending value per currency, failed deliveries, backlog age, lease health, pool pressure and invariant mismatches. Trace using opaque correlation IDs. Page immediately on duplicate fulfillment or cross-scope evidence. Initial alarms are five minutes for unexpected confirmed-but-unfulfilled purchases and two missed scheduler intervals. Tune after measuring the installation.

Create incident and restoration procedures with named ownership. Pause outbound effects, isolate the restore, recover the right key versions, reapply revocations and privacy decisions, compare an overlap of provider activity and host receipts, reconstruct ledger projections, and resolve inconsistencies before resuming. If a past host effect cannot be verified, keep it for review. Set loss and recovery objectives per deployment.

**Acceptance test**

Recover from a snapshot that predates successful remote transactions. Demonstrate no repeated sends or lost captures. Record actual restoration duration, missing local history and corrective outcomes. Repeat after important schema and key changes.

See [Google · SRE monitoring](https://sre.google/sre-book/monitoring-distributed-systems/).

### Incident procedure

| Signal | Immediate response | Recovery evidence |
| --- | --- | --- |
| Duplicate grant, negative lot or cross-scope observation | Page on first occurrence. Pause affected writes and dispatch. Keep safe intake durable. Isolate scope and determine the last consistent event. | Compare receipts, cases, signed movements and provider records. Append reviewed corrections. |
| Verified money without a disposition, overdue reservation or deadline | Alert at five minutes for unexplained paid orders. Notify the responsible operator immediately for a missed case deadline. | Assign a case owner and due time. Compare charge, receipt and store task before replay. |
| Two missed scheduler intervals or growing oldest work | Check authentication, leases, provider throttling and pool pressure. Run bounded authorized catch-up. | Confirm all work classes progress and oldest age returns to target. |
| Provider outage or webhook rejection spike | Pause new sends on the affected account. Check mode, keys and provider status. Preserve reservations. | Verify known references and replay scoped evidence. Reopen gradually after a successful probe. |
| Credential exposure or personal data incident | Restrict access, revoke versions and sessions, preserve minimal evidence. Invoke [privacy response](PRIVACY.md#incident-response). | Revalidate bindings and observe failed use of revoked versions. Record notification decisions. |

### Restore runbook

1. Agree on and record maximum tolerable data loss (RPO), restoration time (RTO), backup frequency, retention and alert ownership **before** live use. Use encrypted backups, protected point-in-time recovery material and independent key recovery. Test a restore without production egress.
2. Fence old writers and stop remote effects. Buffer authenticated intake in surviving durable storage or return retryable failures. Restore an isolated database at a known point, verify schema checksums and align binary versions.
3. Recover necessary key versions under controlled access. Reapply current compromise revocations, holds, erasure decisions and session invalidations from independent records. Never reactivate an old credential by restoring a backup.
4. Rebuild projections, balances and eligibility. Compare provider changes from before the restore point through recovery with active orders, refunds, subscriptions, receipts and merchant deliveries. Account for missing provider history manually. Reconcile uncertainty before any resend.
5. Record differences, irreversible actions, corrections, elapsed recovery and actual loss against objectives. Release one work class at a time after incident lead approval. Monitor duplicate effects, backlog, customer impact and notification obligations.

### Capacity evidence

Record latency p50, p95 and p99, errors, pool waits, lock waits, serialization retries, rate limits, memory, backlog arrival and drain rates and oldest pending value. Run steady state, peak bursts, hot customers, sustained soak and outage recovery with competing checkouts. Test at least one missed cron window. Specify the workload, SLO, duration, saturation limit and observed recovery in each report. Require sustained repair throughput above arrivals during catch-up without starving fresh requests. [RFC-004](rfc/RFC-004.md#f33) defines the query tests.

## F25

**Minimize the database and container environment**

Remove blanket env_file injection into PostgreSQL. Pass only POSTGRES_USER, POSTGRES_PASSWORD and POSTGRES_DB using explicit Compose environment mappings. Keep readiness interpolation consistent, retain loopback development binding and use synthetic values in tests. Keep provider, vault, cron and admin secrets available only to the process that needs them.

Copy only the deployable standalone output and required production dependencies into the final image. Keep the non-root user. Ensure the build excludes real secret files at every depth and credentials arrive at runtime through the operator's secret configuration.

**Acceptance test**

Review a rendered development configuration with sentinel values and inspect built layers and runtime contents. Verify absence of unrelated secrets, test fixtures and tools. Smoke-test health and the default denial of unavailable routes.

The existing Compose setup forwards `.env`. Use only disposable development values there. The intended container mapping is shown below. The implementation must update Compose, build exclusions and the final image and then pass the sentinel test.

```yaml
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_USER: ${POSTGRES_USER:?required}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?required}
      POSTGRES_DB: ${POSTGRES_DB:?required}
    ports: ["127.0.0.1:5432:5432"]
    healthcheck:
      test: ["CMD-SHELL", 'pg_isready -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"']
```

## F31

**Publish a tested support matrix for runtimes and drivers**

Start with the declared Node.js minimum and Node 24, PostgreSQL 16 and tested Node-hosted framework adapters. Test a pooled serverless deployment independently. Distinguish a portable provider HTTP adapter from a complete database-backed runtime. Label unsupported or untested Edge, Bun, Deno and framework combinations accurately until they pass.

For every supported combination exercise real transactions, raw webhooks, cryptography, networking, body limits, post-response execution and recovery. Declare pool ownership. Reuse an injected pool and do not close it automatically. Bound aggregate instance connections plus workers, migrations and operational headroom.

**Acceptance test**

Validate a clean install, checkout, signed webhook, transaction rollback, cold start and lost post-response task on every advertised combination. Measure peak connection demand against the configured database limit.

See [Vercel · Edge](https://vercel.com/docs/functions/runtimes/edge).

| Target | Current evidence | Release requirement |
| --- | --- | --- |
| Node 24 on CI, PostgreSQL 16 | Slice 0 scaffold and connectivity only | Real transaction, adapter and browser gates. |
| Node 22.14 minimum, Node 24, Next.js Node, Hono and Node middleware | Billing unverified | Record exact framework, pg driver and pool versions, supported raw-body mount and deployment proof. |
| Pooled serverless Node, including Vercel with Neon or Supabase | Unverified | Cold starts, lost tasks, connection contention, migration and cron delivery on each advertised combination. |
| Edge, Bun, Deno and other adapters | Outside current support claims | Verify the full matrix before promotion. |

Keep liveness (`/healthz`) independent of external providers. Readiness checks whether startup validation, compatible migrations, a short database probe and required keys succeeded. Deny affected writes if storage is unavailable. Report a provider outage as a degraded capability, preserve valid local reads and continue intake where safe. Return generic health responses publicly and detailed diagnostics only to authorized operators.

Calculate maximum concurrent app instances times pool size plus worker pools, migration slots and operational reserve. Keep the total within the configured database limit. Cap queues and acquire timeouts. On shutdown stop claiming, finish bounded commits and close only internally owned pools. Leave remaining work recoverable.

## F32

**Make releases verifiable and recoverable**

Keep the fixed Changesets group. Use a reviewed release workflow with minimum permissions, full commit pins for third-party actions, trusted npm publishing, verified package ownership and available provenance checks. Publish a support policy, private reporting path, dependency review rules and expiring exceptions. Validate package contents and include a dependency inventory.

Build once, inspect and install the actual tarballs together in a clean app. Publish an exact version to a staging distribution tag, verify the complete set and promote deliberately. Make release steps resumable per package. Consumers must tolerate a documented version window or fail before writes. Registry publications and tag updates can be partial.

**Acceptance test**

Interrupt publication after the first package. Recover by identifying already published artifacts, verifying integrity and completing missing artifacts or issuing a corrected version. Test a mixed install, CLI aliases and the documented recovery procedure.

See [npm · trusted publishing](https://docs.npmjs.com/trusted-publishers/) · [GitHub · Actions](https://docs.github.com/en/actions/reference/security/secure-use) · [NIST · SSDF](https://csrc.nist.gov/pubs/sp/800/218/final).

### Maintainer policy for v1

- Use [local setup](../README.md), frozen lockfiles and the [verification commands](verification/ACCEPTANCE.md). Require maintainer review and a financial-domain reviewer for money changes. Include affected control IDs, negative fixtures, compatibility and rollback steps. Assign ownership of each adapter and its version monitoring.
- Pin third-party automation by full commit, minimize token rights and isolate publishing from pull requests. Review dependency and license changes, lockfile diffs, scans and package contents on each release. Record exception owner, scope, mitigation and expiry. Never publish on an expired exception.
- Require a working private vulnerability intake and a published SECURITY policy before public release. Test receipt and escalation. Assign private triage, impact assessment, supported-version patches, coordinated disclosure and follow-up. Do not place credentials or customer data in issue reports.
- Use semantic versioning for the fixed package group. Support the current stable minor and the preceding minor within the same major during a documented migration window. Publish explicit end dates with each release. Announce incompatible changes, migration examples and deprecation windows before removal. Require exact package alignment unless a specific mixed set passes compatibility tests.
- Inspect provenance, integrity and installed aliases against a release manifest. On partial publication halt promotion, compare each existing tarball to the manifest and resume only missing matching versions. For incorrect artifacts issue a corrected release and move distribution tags to a verified complete set. Never assume a registry rollback can undo installed migrations.
