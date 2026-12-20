# Slice 1 exit crash fixtures

Only `credit-exit.test.ts` and `vault-exit.test.ts` own these fixtures. They use
synthetic material, isolated PostgreSQL 16 and the actual migration and restricted
roles. They add no SDK export, default authority, transport or migration.

The child workers run with Node 24's TypeScript stripping. `loader.mjs` only
resolves relative source imports; it changes no application loader. The credit
worker suspends immediately before PostgreSQL receives COMMIT or immediately
after PostgreSQL acknowledges COMMIT, before the transaction helper or caller
receives it. IPC is the barrier. The parent verifies independent SQL visibility,
kills the child with SIGKILL, waits for exit, then replays through the real
command engine. The rotation worker commits exactly one rewrap before IPC;
the parent kills it before it can process another row. Boundary waits are bounded
and child cleanup runs on assertion failure.

The filesystem authority is a test deployment adapter for the existing
`VaultAuthority` contract. It uses separate private durable marker files and
synchronous uncached decisions. Exclusive creation plus file and directory fsync
burns nonces independently before encryption. Later revocation/retirement markers
override previous approval records. Missing authority fails closed. Reopening the
adapter never reconstructs trust from payment rows. This is not an approved
production authority service: provisioning, authorization, multi-host storage,
operator audit retention, tamper protection and machine/power-loss recovery need
separate deployment review. Do not copy it into core or enable it as a fallback.

The encrypted logical backup covers this dedicated fixture's four populated
application tables: projects, merchant accounts, credential versions and encrypted
secrets. It is taken at one repeatable-read snapshot, wrapped with a separate
random backup key and restored into another freshly migrated cluster through real
SQL and unchanged constraints. Master keys and authority files are excluded. No
provider or dispatch capability is supplied. The fixture is a vault restore drill;
it is not pg_dump/PITR, whole financial-history DR, provider-newer reconciliation,
RPO/RTO measurement, erasure suppression or an outbound recovery orchestrator.

Credit vectors are fixed: grant 8, or spend 8 from lots of 3 and 7 (the first has
an earlier expiry). UUIDs, PostgreSQL ports, temporary paths, backup key and AEAD
nonces remain fresh; assertions do not depend on those values. Lease/cache
boundaries are advanced by privileged test setup; production uses database time.
