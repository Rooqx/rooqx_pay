# Internal installer contract

Import `installationMigrations` from `007_plan_bindings.ts` for fresh installs and upgrades. The registration in `002_recovery_backlog.ts` remains the historical v1/v2 sequence for upgrade tests. Version 2 adds nullable scoped sweep backlog measurements and only runtime column UPDATE grants. Existing samples are unknown; failed migration transactions roll back DDL and history together. Do not edit applied migration definitions.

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
| Cleanup | v4 retires legacy `cleanup_expired()`. EXECUTE only on scoped readiness, backlog and single-target fenced cleanup functions. |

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


## Version 3: scoped capacity indexes

The refund index filters static nonterminal statuses and retains missing dates.
The status-rate index matches the existing project/environment/action/hash/time
count. The 1,000,000-row synthetic PostgreSQL 16 experiment selected these two
indexes from six candidates. Subscription plans did not show consistent
improvement; separate missing-date and customer-history proposals are not
installed because those standalone selectors are not wired into runtime yet.

Index builds use ordinary transactional DDL, not CONCURRENTLY. Schedule them in
a maintenance window with repair and purchase writers paused. Size free disk
and WAL headroom on a representative restore; validate build duration against
the installer's bounded lock and statement timeouts. For example, start with
10 seconds for lock admission and a reviewed statement budget (maximum 300
seconds). If the representative build cannot fit, stop and escalate to the
installer owner; do not bypass the installer or loosen limits indefinitely.
Resume only after confirming version 3 and unchanged v1/v2 checksums. On a
confirmed rollback, retry the same sequence after resolving contention. If
commit is uncertain, inspect history and index validity from a fresh owner
connection before retrying.

These indexes are non-unique and enforce no new financial rules. A software
rollback to a v2 reader can leave them present, but an older installer must
not run against newer migration history. To remove them after a successful
upgrade, ship a new reviewed forward migration with scoped DROP INDEX steps
under the same installer lock and timeout policy; never rewrite v3 history.

### Version 4 privacy installation

Upgrade through `004_privacy_storage.ts` with the existing owner mapping. Version 4 does not
provision identities or mark any scope ready. Fence old schedulers before the upgrade:
the migration refuses existing direct cleanup table or column grants until the owner
remediates drift. The old global routine is deliberately disabled, including for old clients. Keep its
historical migration and checksum unchanged. The cleanup role may execute only the
schema-qualified readiness, aggregate backlog and one-target cleanup routines. No
table grants, lease update rights or retention timing inputs are needed. The one-target
procedure checks the current sweep lease, database clock, scope binding, hold and
eligible record before mutation and caps committed admissions at 25 per generation.

Provision each approved installation/project/mode binding as owner using bound
parameters; set `network_window_ms` only from an approved retention decision (null means
disabled). No automatic approval is seeded. The protected operator must import current
authoritative holds separately from the application backup. Use a distinct, trusted
NOLOGIN role (or equivalently protected service login) for rights operations:
`USAGE` on the validated installation schema; `SELECT, UPDATE(mutex,ready,readiness_nonce)` on
privacy_scopes; `SELECT, INSERT, UPDATE(outcome,export_facts)` on privacy_requests;
`SELECT, INSERT, UPDATE(released_at,released_by)` on privacy_holds;
`INSERT` on privacy_corrections; `SELECT, UPDATE(contact_ciphertext,scrubbed_at)`
on customers; `SELECT` on payments. Never grant this role to the ordinary runtime,
cleanup or reporting roles. Restrict operator credentials, verifier and export handoff
to the host's protected rights service. No arbitrary DELETE or financial UPDATE.

Install `privacy-journal.sql` in a **separate database and restore domain**, not via the
app migration runner. Under its separate owner and a validated schema search path,
grant the append-only writer USAGE on that schema, SELECT on privacy_journal_scopes,
and SELECT/INSERT on privacy_suppressions only. Revoke PUBLIC access, prohibit default
grants and inherited elevated roles; bind the exact same installation/project/mode
from the protected catalog. For legacy evidence apply `privacy-journal-upgrade.sql`
while fenced; count conflicts using the exact five-field CHECK, retain original
evidence and investigate rather than editing or inventing approvals. Validate only
after independently approved reconciliation and full decoded replay. A missing
or corrupt row blocks readiness. A legacy subject-only marker cannot be upgraded
without verified request evidence.

On restore, fence all access, writers, dispatch and source replay externally; mark
the affected scope not ready, import current holds, replay the independent journal,
and verify protected attribution and financial data. The installed runtime starts
closed and requires the trusted restore callback before access or dispatch. Do not
use the legacy injected processor seam in a production privacy installation.
The coordinator writes a unique candidate nonce while readiness is false. Both the
runtime and cleanup roles must validate that exact candidate and the operator's physical
database endpoint before publication; an unsuccessful or superseded attempt cannot
publish or clear a successor. Publish readiness only for this candidate. Cleanup holds the sweep lease before the scope mutex, requires the active
nonce and an owner-controlled epoch stamp written by the sweep-admission trigger.
This stamp is set after the job row is locked, never by the cleanup worker; it binds
the generation to the active epoch independently of clock changes. Discard pre-restore
leases and acquire a new generation for current work. Scope and epoch are pinned for
protected export; check under the scope mutex before claim/read and again outside its
transaction before handing off. The host must fence transfers already handed off,
including an ambiguous delivery acknowledgement; the recipient adapter must remain
durably idempotent by scoped request ID. A readiness check cannot revoke external I/O.
A later restore invalidates earlier runtime instances; additional replicas call the internal
`activate(nonce)` with the current nonce supplied by the trusted restore coordinator,
not a nonce loaded from a restored database. Coordinate worker restart under
the host's recovery authority. If any step fails, remain offline and retain
all evidence. Roll back operationally by disabling workers and closing readiness;
never grant legacy EXECUTE, delete the journal, drop populated privacy tables,
or revert to a reader that accepts conflicting approvals.

### Version 5 trial conversion authority (isolated E2 Stage 1)

Use the new internal sequence only in disposable test databases for Stage 1.
Versions 1–4 and their checksums are unchanged. Legacy attempts remain unmarked;
no backfill, feature activation, provider calls or new financial effects occur.
An owner-reviewed future deployment must separately qualify the rollout.

Marked attempts are checkout-only, with exact scoped claim/customer/plan,
command, customer/account/remote link and inherited session/order/revision,
account, plan and API credential foreign keys. The insert-only policy snapshot
uses bounded_preexpiry_v1: finite authorization before T, exclusive capture
ceiling T+15 minutes, independent activation ceiling capture ceiling+72 hours.
A first send must be at/after authorization and before T. Aliases bind once,
are account-scoped unique, and invoice requires candidate subscription. A
single claim may have multiple distinct orders/sessions/commands. Existing
role grants remain; runtime may update only the two additional late aliases.
The schema does NOT certify consent, command owner/operation/hash, original
trial JSON terms/account/revision, order mode/price, credential eligibility,
provider proof, captured time, verified paid period, cancellation, winner or
settlement. These require later guarded application paths under locks; never
treat a structurally valid row as proof. No route is enabled.

The owner remains privileged. Upgrade with the pinned installer transaction
and advisory lock; confirm rollback or reconcile commit uncertainty against
history/checksum/catalog before retry. Build and validate indexes with a
representative restore and reviewed lock/statement budget before rollout.
Do not drop authority on downgrade or run pre-v5 readers with marked pending
attempts. Stop admission, retain recovery-compatible readers, and preserve
original money accountability. Keep E2 disabled until independent approval
of later stages and provider capability.

Version 6 appends immutable local plan preparations with scoped command, account and exact predecessor references. Runtime gains SELECT and INSERT on the new table only. The insert-only history trigger denies mutation even by ordinary owner SQL. Preparation is not a provider plan, command completion or send authorization. Prior versions remain unchanged; use a new migration for future schema changes.


Version 7 is local B1 binding only. Quiesce all plan writers for upgrade; the transaction locks command, preparation and audit tables before its preflight and holds them through guard installation. Unexplained historical plan states block the upgrade; do not rewrite history, backfill or drop bindings. Runtime has SELECT/INSERT on plan_bindings only. The original command.pending audit remains conservative and plan.binding is not dispatch authority. Rollback software only with writers fenced; never erase binding evidence. Database guards check structural transitions, not authenticated operator authority. No provider dispatch, CLI plans:sync, final outcome or financial effects.
