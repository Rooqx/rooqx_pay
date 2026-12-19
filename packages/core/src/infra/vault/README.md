# infra/vault

Internal metadata and ciphertext services, not SDK exports. Callers use
the existing schema-scoped database transaction helper and the provisioned
runtime role for metadata, credential-worker role for credential writes and
ciphertext. The worker cannot read payments; runtime cannot read ciphertext.
No secret values are stored for the default environment credential source.

Merchant identities are immutable, verified scoped bindings. Version proof
must be a trusted server observation of the same actual credential, account,
purpose, mode and version (or independently audited operator evidence).
Provider identity reads, credential-material-to-version mapping, recent owner
reauthentication, the audit sink, and independently surviving revocation
authority must be wired by the coordinator. The proof objects here are
internal contracts, NOT bearers, proof verification, or caller-supplied
authorization. Unknown, duplicate or revoked evidence is denied; no default
proof provider is supplied. An old database alone cannot authorize anything.
Keep evidence fresh and fence recovery before re-enabling dispatch.

Stage environment or already sealed vault credentials, activate atomically
under the account lock, and set the prior current version's retirement
deadline (default immediately). Explicitly select a retiring version only
before its deadline and with same-account evidence. Do not fall back after
auth failure. Revoke first in independent surviving authority, then mirror
in the local transaction; the mirrored status and times must agree. Audit
references must refer to separately protected authorized records covering
the exact change including overlap deadline. Migration 001 gives the
credential worker no audit-log insert permission; don't elevate its role.
No live provider calls, scheduling, dashboard or audit storage is supplied.

## Cipher and rotation

Use the existing validated keyring. HKDF-SHA256 uses an operator-provisioned
stable deployment salt (at least 16 bytes) and length-framed purpose label,
AES-256-GCM with random 96-bit nonce and 128-bit tag. Length-prefixed UTF-8 AAD
binds app, project, mode, provider, merchant and account, secret identity,
purpose, credential version and master version separately. No key is persisted
or exposed; a trusted synchronous consumer gets verified bytes only, which
are wiped after use (copies by consumer are its responsibility). Generic
errors never attach crypto causes.

**Required external authority:** the existing unique tuple is
(project_id, environment, key_version, nonce). It neither covers shared
effective keys across modes/versions nor remembers overwritten or rolled
back ciphertext. A per-process set or changing AAD does not fix this.
`sealSecret` therefore requires a durable, independently committed nonce
reservation keyed by a SHA-256 fingerprint of the effective 256-bit random
derived key and nonce, before any encryption. This is an internal
capability contract, not an implemented reservation store or an approved new
key derivation rule. The coordinator must approve the durable global
reservation mechanism and its backup/fencing rules before real use.
No process-local production fallback. An error or uncertain reservation
never permits encryption with that nonce. The synthetic test authority is
not a durable guarantee.

Rotate by reading a scoped candidate with verified metadata, preparing the
rewrap outside the transaction (burn the fresh nonce even if the update
never commits), then comparing the exact old tuple under the account lock.
Authenticate and compare both payloads before the swap. Stale workers reload
rather than reuse their nonce. Already-current data verifies and needs no
replacement. Each row is a resumable unit; caller inventories every row and
key version before retirement. Reconcile unknown commits by rereading the
row. Compromised keys are barred from normal use including rewrap; affected
provider secrets require independent revoke/replace, not just encryption.
Planned retired keys may decrypt only under current independent approval
for authorized historical recovery. Keep old backups encrypted, key recovery
independent, reapply revocations before access and verify coverage before
removing historical keys. No default authority, recovery orchestrator or
global reservation store is included.
