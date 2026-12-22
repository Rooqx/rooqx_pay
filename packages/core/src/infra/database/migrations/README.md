# Internal installer contract

Import `installationMigrations` from `002_recovery_backlog.ts` for fresh installs and upgrades. Version 2 adds nullable scoped sweep backlog measurements and only runtime column UPDATE grants. Existing samples are unknown; failed migration transactions roll back DDL and history together. Do not edit applied migration definitions.

`createInitialMigration(roles)` defines version 1, `001_init`, for the unchanged
`runMigrations` installer. This is an internal source consumer, with no SDK export
and no CLI wiring. Importing it performs no database or filesystem operations.
The runner owns schema creation, history, the pinned connection, transaction,
search path, advisory lock and timeouts. Pass exactly this definition; never
execute `001_init.sql` directly or wrap it in another connection/transaction.

```ts
const roles = {
  owner: 'pay_owner', runtime: 'pay_runtime', credentialWorker: 'pay_credentials',
  reporting: 'pay_reporting', cleanup: 'pay_cleanup',
  reportingEnvironment: 'test' as const
};
const authority = createMigrationAuthority({
  pool: dedicatedOwnerPool, schema: 'merchant_pay', expectedOwner: roles.owner
});
try {
  const result = await runMigrations({
    authority, migrations: installationMigrations(roles), lockTimeoutMs: 10_000
  });
  // Inspect the explicit result; an unknown commit requires reconciliation.
} finally {
  await authority.close(); // The host still owns an injected pool.
}
```

Provision the five roles outside this library. Use dedicated credentials and
verified TLS for remote connections. Restricted roles must be distinct existing
roles without memberships, superuser, role/database creation, replication or
RLS-bypass privileges. Keep owner credentials out of runtime. The migration
checks the actual owner and role catalog before application DDL. Under the same
installation lock it rejects effective schema CREATE or grantable CREATE/USAGE
for any restricted role, including preexisting direct grants on an empty schema.
Ordinary direct USAGE and unrelated grants are preserved: granting USAGE alone
cannot remove prior CREATE or delegation rights. It rejects custom owner default ACLs rather than silently accepting inherited object grants;
provision a dedicated owner with unmodified defaults. No role is created and no
membership or cluster setting changes. Schema and object names are qualified;
deployment names are canonical lower-case identifiers, never SQL fragments.

| Role | Minimum operations and tests |
| --- | --- |
| Owner | Owns isolated schema, functions, tables and history; installs DDL. Catalog and T09 tests verify ownership. |
| Runtime | Reads and inserts application state/facts; column updates only on mutable projections, leases, contact ciphertext and permitted late bindings. Reads account/version metadata, never vault ciphertext. Runtime positive graph and denied-operation tests cover F23. |
| Credential worker | Reads/inserts account, credential version and encrypted-secret records; updates verification/disable times, lifecycle times and rewrap fields. Reads the project root. No financial-table access. Worker rotation test covers both directions. |
| Reporting | SELECT only on `payment_report`: project/mode/currency/status aggregates, without customer/provider identifiers, payloads or secrets. Fixed to `reportingEnvironment` and the singleton default project. View-isolation test uses both modes. |
| Cleanup | EXECUTE only on `cleanup_expired()`: deletes expired checkout capabilities and admin sessions, clears expired response caches while retaining command identity. No raw table rights, arbitrary predicate or caller-supplied clock. Eligibility test preserves unexpired controls. |

Grant policies name each object; none grant across all schema tables. PUBLIC
has no schema/object/function access. History has no non-owner write grants.
The nine reference history triggers reject UPDATE, DELETE and TRUNCATE even for
the ordinary owner unless it deliberately disables or drops protection. Runtime
cannot change triggers or DDL. Column grants protect scope, approved terms,
initial lot sizes and movement deltas. Four row triggers additionally permit
nullable provider identities to bind once and reject replacement or unbinding.
They allow an idempotent same-value update. Runtime may first bind a verified
`trial_start` on an existing incomplete card-first subscription, together with
its verified end and state. Once set, the start cannot be changed or cleared;
approved end extensions remain possible. This is persistence permission only:
provider verification, trial eligibility and event recording remain coordinator
obligations, and no dates are inferred. A different real capture requires a
separate payment, and a different merchant requires a separate binding.

The owner remains privileged: it can alter grants, disable triggers, modify
history, replace functions or drop the schema. This is runtime append-only
protection, not privileged tamper evidence. Independently protected signed
checkpoints and restore comparison belong to the operations/release gates.
Keep this schema out of host ORM migrations and automatic REST exposure.

`001_init.sql` is authoritative. Explicit `-- rqxp:step` boundaries keep function
bodies intact. `001_init.ts` embeds its exact UTF-8 contents as a generated JSON
string constant; the unit parity test compares every byte and the reference DDL.
To change an unreleased definition, regenerate only that constant with
`JSON.stringify` (or an equivalent JSON encoder) from the SQL bytes and rerun
parity tests. Never split SQL on semicolons. No `.sql` file must be copied at
runtime. The bridge is independently bundled and executed in both ESM and CJS
by the offline test. A later packaging owner must wire the internal installer
into a shipped entry point and run packed-consumer tests; current package
exports and files are intentionally unchanged by Task 010.

Checksums include exact ordered SQL templates, deployment role names and the
reporting mode; generated UUIDv7 seed values are bound parameters and excluded.
A reinstall with the same mapping preserves checksum, history identity and the
one default project ID. Changing a role mapping requires a new reviewed migration,
not rewriting an applied version. Correction 01 changes the unreleased v1
checksum; a database installed with the prior review definition will correctly
fail checksum verification and must not have its history edited to bypass it.
Actual privilege drift after version 1 needs an operator audit; a no-op reinstall does not reapply grants or rerun role preflight.

On a confirmed rollback, fix the cause and rerun the identical definition on a
fresh connection. On advisory lock timeout, report contention and retry explicitly
when appropriate; the runner does not blind-retry. After lost commit confirmation,
reconcile history/checksum and seed through a fresh owner connection before any
retry. A checksum mismatch stops before pending effects. PostgreSQL DDL, seed,
grants and history commit or roll back together.

The reference DDL supplies all 33 tables, checks, keys, composite relations and
three partial unique indexes. The extra binding guards enforce the F23
identity rule. The coordinator still owns currency equality, exact totals,
refund caps, ledger/projection reconciliation, legal transitions, leases,
verified observations, JSON purpose validation and coverage under locks. A
structurally valid fixture is not proof of a settled purchase. Internal Kysely
types use exact string int8 reads/writes (`encodePgInt8`/`decodePgInt8`), `Date`
timestamps, `Buffer` binary fields and serialized JSON writes; preserve the
standard pg parsers for other types when injecting a pool. No JS number writes
are accepted for int8 columns. SQL constraints remain the final validation.

Cleanup deliberately has no financial deletion, customer erasure, identifier
unlinking, login-attempt retention or diagnostic-body purge capability. These
need retention/hold/suppression coordination in the privacy and recovery work;
none can be inferred from age alone. The narrow function only removes expired
security capabilities and disposable response caches, preserving facts and
business command identities. Restore/previous-reader drills, legal holds and
privileged tamper evidence remain owned by their later gates.
