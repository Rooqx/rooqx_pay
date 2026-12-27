# Shared administration (RQXP-037)

This server-only action map is the administration backend, not a dashboard,
provider client, or a second billing engine. The normal five SDK billing
namespaces are unchanged. `pay.adminHandler()` and the Node, Fetch/Next and
Hono mounts reach the same exact routes and checks. Task 038/040 should use
these contracts rather than infer access from UI state.

## Configuration

Default `admin: {mode:"disabled"}` denies recognized endpoints with 403.
Unknown paths, including `/api/pay/admin/users`, remain 404. No team
administration, startup DDL, or implicit provider qualification.

- **Embedded:** `admin: {mode:"embedded", authorize(request, context), csrfKey}`.
  Host uses its own authenticated session for every action and replay.
  `request` is a detached request with URL, method and headers (no body);
  `context` is the detached canonical action, configured project/environment
  and validated intent. Return false/null, boolean true (masked reads only),
  or a plain `{authorized:true, actorId, role, permissions, limits,
  reauthenticatedAt}`. Viewer default; actorId must be an opaque non-personal
  identifier; write permission is action-specific. Operators require the named
  action in permissions and for refunds an exact per-command currency cap
  `limits.refundMinor: {USD:"1000"}`; trial extensions require an absolute UTC
  epoch-ms `limits.trialEndBefore`. The domain still enforces cumulative money
  caps, trial/cancellation rules and original scope. Reauthentication is a
  trusted host assertion of an actual authentication instant (UTC epoch ms);
  no future timestamp or five-minute-old proof. No standalone fallback or
  second cookie. A separate 32-byte random CSRF key is required for embedded
  mutations; read-only embedding without it is allowed. Do not reuse other
  checkout, vault, status or cron keys.
- **Standalone:** explicit `admin: {mode:"standalone",secretVersion:1}`.
  `ROOQX_ADMIN_SECRET` is a canonical base64url/base64 or hex encoding of
  at least 32 and at most 128 random bytes; never a human password. Generate
  independently of checkout, provider, vault, status and cron keys. HKDF
  SHA256 label `rqxp-admin-session` and installation/epoch scope sign a
  random 256-bit session ID, issuance and expiry. Store only the presented
  token digest and separate actual session UUID. DB clock determines max 8h
  lifetime and strictly-less-than-5m sensitive proof. Reauthentication
  revokes the old session and issues a new random token with unchanged
  original expiry. No host or standalone session can impersonate another
  request's actor. `secretVersion` is a monotonic installation config version
  (default 1); increase when replacing the secret. An append-only scoped
  epoch marker carries only version and independent one-way non-bearer
  fingerprint; highest version rejects older instances, same version with a
  different fingerprint denies, higher version revokes old sessions before
  use. The independent restore coordinator must reapply current readiness
  and compromise state before reopening a restored database. The marker is
  not a substitute for backup recovery controls.
  Direct Node sockets are accepted only with one exact Host, matching TLS
  posture, valid remote address and no forwarded headers. Framework/proxy
  hosts must optionally provide `network(request)` from the server's actual
  authenticated socket/proxy chain; never read a browser-declared IP or trust
  arbitrary X-Forwarded headers. Accept only validated clientIp, configured
  host and secure flag. Unknown metadata fails closed. Plain HTTP is only
  the direct local test loopback exception. HTTPS cookie
  `__Host-rqxp_admin_session`, Secure, HttpOnly, SameSite=Strict, Path=/, no
  Domain; HTTP loopback uses distinct `rqxp_admin_loopback`. Append rather
  than overwrite host cookies.
- **Local preview:** explicit local/test configuration and loopback origin,
  actual direct Node loopback peer and exact host, no forwarded metadata,
  no writes or credentials; no Fetch-only preview fallback. Do not expose
  the loopback development listener through a proxy. The entitlement
  resolver can schedule missing-date repair even on a read, so strict
  preview deliberately denies that one route rather than mutate state.
  Existing SDK provider qualification denies unbound provider env secrets.

Login and reauth admission serialize across instances in the actual
PostgreSQL runtime role **before** comparing secret digests in constant time.
Per rolling 15 minutes: five failed attempts per canonical keyed IP, 20
total attempts per scoped single operator, 60 total across the schema
(global). Excess 429 (Retry-After: 900); no sleeping or process-local
counter. Independent HKDF label for IP digests; no raw IP, password or
token in logs/audit. Installed privacy cleanup owns removal of expired or
revoked sessions and login_attempts after configured network window (at
least 15m; local fixture uses 900000ms), honoring holds. Runtime cannot
change retention or grant itself cleanup authority. Production must configure
and verify the installed cleanup and independent restore authority. No
automatic worker is installed here.

## Shared HTTP contract

All paths below relative to **/api/pay/admin/**. GET query values are
canonical UUIDv7 IDs and decimal limit (1–100, default 25). Pages order by
ID ascending; opaque exclusive `cursor` is last returned UUID and
`nextCursor:null` at end. Cursor never authorizes access. Searches use
internal IDs (optional exact id/customerId); never raw contact or provider
reference queries. POST accepts one JSON object (UTF-8, max 8192 bytes,
5-second body deadline, no content-encoding or query); strict allowlist
schemas reject unknowns. GET query max 2048 bytes, duplicate parameters
reject. Exact route and method only. All output JSON, private/no-store,
Vary: Cookie, Authorization, no framing, referrer, sniffing or cross-origin
credentials/CORS. POST specifically requires configured exact Origin,
Sec-Fetch-Site: same-origin, X-RQXP-Admin: 1, and X-RQXP-CSRF containing
a short-lived signed proof from GET session (or GET login for login);
origin/site headers are not credentials. API clients supply the same
checks. Proof scoped to installation, origin, actor or session digest
(or keyed login IP), fresh random nonce and strictly <5m expiry.

200 actual masked result, 403 access/role/CSRF/network denial, 400 invalid
input, 404 unrecognized path, 405 known wrong method, 409 changed command
intent/in-progress/unknown outcome, 429 exhausted rate limit, 503 unavailable
qualified capability/dependency (no pretend success). Safe fixed codes only,
no raw DB/provider responses. Session-specific output never cached. No
redirects. `@rooqx-pay/core/types`: AdminAction, AdminConfig,
AdminAuthorizationContext, AdminAuthority, AdminInputMap, AdminResultMap,
AdminPage, AdminSessionView. GET login is the unauthenticated configured
standalone challenge exception; its result is only `{csrf}`.
All times are ISO UTC serialized strings; all money/units are decimal strings.

| Method/path | Action / role | Input and result |
|---|---|---|
| GET session | session / viewer | {} → role, environment, csrf or null, expiresAt or null |
| GET login | standalone challenge | {} → csrf (trusted network only) |
| POST login | standalone | secret → owner session, Set-Cookie, csrf, expiresAt |
| POST reauthenticate | standalone | secret + session/proof → replacement session, same expiry |
| POST logout | standalone | {} → revoked, clear cookie |
| POST sessions/revoke | standalone owner recent | commandId/reason → all sessions revoked, clear cookie; replay no new revoke |
| GET customers | viewer | page/id → id, createdAt, scrubbed |
| GET payments | viewer | page/id/customerId → id/customerId, amount/currency, safe payment/refund/dispute state, dates |
| GET subscriptions | viewer | page/id/customerId → internal IDs, state, trial/paid/cancel/revocation dates, autoRenew |
| GET balances | viewer | customerId → available/held/expired strings (shared ledger) |
| GET entitlements | viewer | customerId → at most 100 non-personal feature codes, capped, spendableCredits; shared authoritative resolver; preview closed |
| GET timeline | viewer | page/customerId/kind(payment or subscription)/resourceId → event id, allowlisted kind or other, observedAt |
| GET backlog | viewer | {} → scoped classes, counts capped at 1000, capped indicator |
| GET health | viewer | {} → ready, lastSuccessfulJobAt (not provider health guarantee) |
| GET credentials | viewer | page/accountId → scoped internal account/version, source/state dates, provider, purpose, constant masked hint |
| POST refunds | operator recent | commandId/reason/customerId/paymentId/amountMinor → stored reservation ID, paymentId, amount, currency, status; NOT confirmation |
| POST subscriptions/cancel | operator | commandId/reason/customerId/subscriptionId → completed or not_applied for local scheduled stop only |
| POST subscriptions/extend-trial | operator | same + end ISO UTC → protected local trial extension |
| POST hooks/replay | operator | commandId/reason/deliveryKey → requeue existing scoped dead letter, no new delivery identity |
| POST credits/adjust | owner recent | commandId/reason/customerId/direction up/down/units/optional expiry → groupId, completed; exact ledger |
| POST refunds/exceptional | owner recent | refund shape + optional reverseUnits → capped domain reservation only; dispute/hold still deny |
| POST cases/resolve | owner recent | commandId/reason/customerId/paymentId/caseId/revision/disposition/evidenceRef → local reviewed disposition only; original scoped case-transition delivery supplies existing destination; no confirmed provider dispute or financial correction |
| POST credentials/validate | owner recent | commandId/reason/accountId/purpose api or signing/optional version/optional paired customerId/paymentId → eligible metadata, version/source, masked hint only; independent configured evidence required |
| POST refunds/retry-bank | owner recent | commandId/reason/customerId/paymentId/refundId → 503 (no qualified bank retry/secure transfer binding) |
| POST exports | owner recent | commandId/reason/customerId/requestId → 503 (installed protected rights access/delivery/fence missing) |
| POST credentials/replace, rotate, revoke | owner recent | commandId/reason/accountId/purpose/version → 503 (independent worker/audit/revocation authority missing) |

Every command uses UUIDv7 commandId and an allowlisted reason code:
customer_request, duplicate, correction, operator_review, compromise,
rotation, privacy_request. No free-form descriptions or supplied actor
identifiers. Atomic refund/credit operations reuse domain and common
idempotency command admission/completion in the same runtime transaction;
failures roll back with no partial financial writes. Same immutable intent
and authorized replay reconstructs safe persisted result; changed intent
is 409 and unauthorized replay 403. Refund "pending" reserves money only:
no unqualified provider send. Credit adjustment never directly edits lots.
Trial, cancellation, hook and local case domain owners have their own
transactions. Commit a scoped, audited, fenced command admission first,
then invoke the existing local owner without provider services and finish
from its actual result. A crash/ambiguity between these commits leaves a
pending admission; authorized restart is **observation-only**, using the
exact domain command/fact/audit identity, never blindly re-executing a
possible effect. Unknown outcome remains 409 for review. No new economic
decisions, no claim of distributed atomic commit. Session/role freshness,
CSRF and readiness are checked again before the commit decision; after
a committed local admission a cancellation of authorization cannot undo
a possible committed domain effect, which remains accountable. No host
callback or provider network I/O inside a core transaction. The restore
coordinator must fence concurrent writers across installation transitions
as in the existing SDK.

Credential validation uses the installed runtime metadata and
`resolveCredential`; trusted optional `credentialEvidence(query)` must be
independently verified current merchant/account, project/environment,
purpose/version/source and revocation evidence, not browser input or proof
from the same restored DB. No secret material is accepted, decrypted or
returned. Historical payment binding is resolved from the original
customer/payment/account, never current routing. Validation rechecks current
proof on each replay, including overlap/revocation. Actual environment
stage/activate/revoke and vault rewrap require separate restricted
credential-worker role, independently durable approvals/revocation/nonce
journal, and a fenced audited cross-role service. Missing binding keeps
mutations unavailable; the admin must not elevate runtime or treat a
callback's arbitrary success as actual credentials. F20 fixture exercises
the existing worker operations independently with synthetic evidence only.

The completed server fixture is not production provider qualification,
deployed framework/proxy proof or full Slice 4 approval. See private handoff
for outstanding identified dependencies.
