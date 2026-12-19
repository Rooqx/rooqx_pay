# Durable command identity (internal, RFC-003 F03)

The namespace is the exact tuple (project UUIDv7, test/live, authorized owner
scope, operation kind, business key). The actor is **not** part of that tuple:
the runtime appends opaque actor attribution to `audit_logs` on claim, replay,
release and completion. The key may come from a trusted derived identity, SDK
argument or HTTP header; all supplied sources must agree. No key is generated,
including in test mode. Keys and opaque subject/operation references are
case-sensitive visible ASCII, 1–128 characters, without whitespace. Callers
must supply non-sensitive identifiers, not customer contact information, raw
credentials or capability URLs.

## Input and calls

This is internal TypeScript only, not a new package export. The host must
authenticate the actor, validate operation-specific intent, select the
project/environment and resolve the authorized owner. The mandatory
`authorize` callback runs on every claim/replay before any command read;
it must independently check permissions and return trusted scope and opaque
actor, or null. It must not merely echo user input. The callbacks accept only
the existing pinned database transaction; no HTTP or provider capability.
Treat commands, leases, and outcomes as internal values; do not expose leases
or let untrusted callers manufacture them.

V1 digests SHA-256 over recursively sorted JSON object members, with array
order preserved, safe integer JSON numbers, and exact strings (use canonical
integer strings for amounts and units). Omission is distinct from null and
explicit amounts. Reject undefined properties, non-JSON objects, accessors,
proxies, sparse arrays, unsafe numbers and excessive depth/size. No trimming,
case folding, or number-string conversion. Supply only the approved **business**
terms in `intent.terms`: scoped customer, immutable product/order revision,
currency, amount or remaining-balance intent, destination and policy as
applicable. Transport timestamps, authentication, tokens and other ephemeral
metadata belong outside the terms, e.g. in the ignored `transient` envelope.
Neither envelope nor normalized JSON is persisted; only the version and digest
are stored. Operation-specific validation and exclusion of secrets from the
business projection belong to the caller, not a heuristic blacklist.

Example: a checkout keyed by an approved order/revision containing price
`"100"` must replay using **that persisted approved revision**, even if the
current catalog now says `"120"`. A different submitted snapshot for the same
key conflicts; a new order/revision key can represent an intentional identical
purchase. The concrete checkout/order owner must supply the immutable revision
and its terms on both initial and replay requests. No catalog lookup or
financial price decision is made here. Persist any necessary snapshot in the
domain resource, never in the response cache.

## Transaction protocol

1. Call `claimCommand` inside a short caller-owned `runTransaction` (default
   READ COMMITTED); inspect the committed result before proceeding. Unique
   insertion and row locks serialize the namespace. Existing rows are hashed
   using their saved version; an unknown version returns OUTCOME_UNKNOWN.
   A blocked result carries a typed error; commit the audit first, then surface
   the error. Do not treat a blocked result as permission to execute.
2. `execute` is a local-only unbound claim. Each admission increments an exact
   int8 generation and chooses a fresh UUIDv7 owner, independent of the actor.
   The lease expires after 60 seconds of post-lock database time. Renew or
   release only with the matching active lease.
3. Use `completeLocalCommand` in a caller-owned transaction. It locks the
   command first, invokes database-only work with the stable command UUID
   (available as the eventual credit group ID), and persists resource,
   compact outcome, terminal state and audit in the same transaction.
   The work callback must lock subsequent domain rows in F08 order and return
   an already persisted resource UUID; use the same approved terms as the
   claim. Never catch and commit a thrown work failure. The lease is checked
   again before completion; stale completion rolls back with the local work.
4. For later remote integrations only, `preparePossibleSend` similarly
   locks the command before local preparation and binds the resource as pending
   in that same transaction. Only a known successful preparation commit can
   precede dispatch. A pending reclaim is **recover**, never execute or
   permission to resend. `completeRecoveredCommand` requires independently
   verified evidence and binds only the original resource. Elapsed time,
   timeout and absent responses are not evidence. Pending without a binding
   moves to review, which is not automatically retired or retried.
5. On a known local rollback (including a no-effect insufficient-balance
   decision), the same unbound lease can be released and the same identity
   admitted again after a top-up. On an unknown commit, use a new authorized
   claim to look up the existing command; do not issue a new key, assume
   rollback, or dispatch again. An in-progress reply means wait/check status;
   a locked, expired unbound local claim cannot conceal an atomically
   committed local effect. A committed command is replayed, not reclaimed.
   The current transaction helper's unknown-commit result must be propagated.

## Outcomes and retention

Only resource UUID and fixed outcome (`applied` or definitively
`not_applied`) appear in the compact safe response. A terminal replay always
reconstructs that projection from the permanent columns and requires the
caller's `validateReplay` callback to check scoped resource existence,
permission, current availability and expiry under appropriate domain locks.
The method returns no token, URL or session secret; reissuing any capability
is a separate authorized domain action. An expired session yields
SESSION_EXPIRED, missing/inconsistent binding yields OUTCOME_UNKNOWN.
The optional persisted compact response expires no later than 48 hours after
completion; the installed restricted cleanup routine clears only the cache.
No replay extends the cache or lease. Unresolved claims and bindings are
never removed.

Retain identities and compact outcomes indefinitely until an approved
operation-specific retention policy covers all outstanding claims, refund and
dispute exposure, legal holds and restoration. No reuse or retirement API is
provided: retirement requires separate reviewed namespace/tombstone policy
that refuses delayed old keys. The cleanup role does not delete identities.
The runtime is trusted within its granted workflow columns, not protected
against a privileged DB owner. F23 history protection and restore/retention
drills remain distinct controls.

The fixture proves the local protocol only when executed against the actual
PG16 harness. Task 013 and the coordinator must run joint T02 with a real
credit deduction and stable group ID; checkout, refunds, dispatch, provider
reconciliation, capability issuance and retention/repair workers are later
owners, not implemented in this module.
