# @rooqx-pay/dashboard — embedded administration

The package exports a client React component for a merchant's **existing authenticated host application**. It uses the installed Task 037 shared server-side Admin API and does not create a billing worker, login session, credential store, or provider client. The opt-in standalone subpath is a separate SPA for the same shared Admin API; the embedded component retains its host-owned authorization contract.

## Mount inside your authenticated application

```tsx
"use client";

import { RooqxPayDashboard } from "@rooqx-pay/dashboard";
import "@rooqx-pay/dashboard/styles.css";

// The host updates this opaque revision whenever its authenticated actor,
// role, application/installation scope or environment changes.
export function BillingAdmin({ authRevision }: { authRevision: number }) {
  return <RooqxPayDashboard
    apiBaseUrl="/api/pay/admin"
    environment="test"
    sessionVersion={authRevision}
  />;
}
```

Use the workspace React 19 peer (supported ^19.2.0); the package keeps React and JSX runtime external. The stylesheet is a separate bundler/host import (no CSS injected by JavaScript, no stylesheet CDN or global document reset). The package root has a client directive and ESM/CJS declarations; import CSS in the browser bundler, not as a Node-side require. The CSS uses prefixed `.rqxp-*` selectors and responds to both viewport and embedded container width.

| Prop | Default / rule |
|---|---|
| `apiBaseUrl?: string` | `/api/pay/admin`. Only that exact path, optional trailing slash, on the browser's actual origin (relative root path or same-origin absolute URL). HTTPS except direct local loopback HTTP. No cross-origin, query, fragment, URL credentials, traversal, redirects or arbitrary proxy target. |
| `environment?: "test" \| "live"` | Optional consistency check, not authority. If supplied, mismatch blocks all records. TEST/LIVE badge is from the verified session. |
| `sessionVersion?: string \| number` | Opaque host auth/scope **revision**, not role, identity or grant. Change it (or remount) before switching login/logout, same-role actor, role, project/installation or environment. The session DTO does not expose actor identity, so a host changing actor without signalling/remounting cannot be reliably detected by the component. Never pass a token or personal ID as this revision. |
| `onReauthenticate?: () => void` | Optional host-owned navigation/reauthentication callback. No credentials, proof, intent or other data are supplied. The component never attempts standalone login/reauth/logout. |

On the server configure `createPay` using the existing installed installation and `admin: {mode: "embedded", authorize, csrfKey}` (see core administration README). Keep `csrfKey` an independent random 32-byte **server-only** secret. The callback must check the host's own authenticated session, scoped permissions, opaque actor, approved currency cap/trial end and actual recent reauthentication on every action and replay. A boolean true grant is view only. Mount the actual shared handler in your server framework under `/api/pay/admin/*` on the host origin. Do not permit public CORS, expose a proxy or send credentials into React. This UI never invents delegated permissions, limits or provider qualification. An operator or owner role only permits showing the corresponding **request form**; the server remains final. A denied or expired proof clears the displayed records and prompts re-verification/host reauthentication. No role is inferred from props, cookies read by JS, or cached data.

## Supported flows and action disposition

All displayed data is projected from bounded, masked, same-origin JSON responses. Search by canonical internal UUIDv7 only; no PII, free provider reference or raw payload search. Amount and credit strings remain exact, never converted to floats or assumed to be 2-decimal currency. Payment, refund and dispute states are separate. Cursor pages use limit 25 with next/previous navigation; credential detail re-reads the selected bounded page (the same submitted filter, cursor and limit 25) and requires the selected metadata ID and account in the fresh response before showing it or offering validation. Refresh records re-reads that page; Back restores the originating search and cursor stack. A moved, missing, or denied record is never rendered from cached metadata. An access/session revision change clears that navigation along with the verified view.

| Shared Admin API row | Behavior |
|---|---|
| GET session | Required before any data. Verified environment and role; proof is memory-only, never rendered. |
| GET customers, payments, subscriptions | Masked ID search, optional customer filter, bounded pages; select actual server-returned target and re-read exact ID for detail. |
| GET balances, entitlements | Selected customer, available/held/expired exact units, spendable credits, masked feature codes and cap. Unsupported preview entitlement read remains unavailable. |
| GET timeline | Payment/subscription internal ID and customer; masked kind/date/event ID, bounded cursor. |
| GET backlog, health | Server-scoped capped counts and installation readiness/last successful job; never infer provider health or protected cleanup inventory. |
| GET credentials | Account filter, version/source/purpose/state/date and fixed mask only. |
| POST refunds | Operator/owner request from selected actual payment, exact positive minor string and reason. Host verifies delegated cap and recent proof. Stored reservation/state is displayed explicitly as **not proof of provider settlement**. |
| POST refunds/exceptional | Owner-only request from selected payment, optional reverse-units choice, same bounds and real server result. |
| POST subscriptions/cancel, extend-trial | Operator/owner local scheduled stop or explicit UTC ISO end; eligible local operations only; authoritative server completion/not applied. |
| POST hooks/replay | Operator/owner enters verified opaque existing delivery UUIDv7 from trusted dead-letter review; backlog has no delivery discovery endpoint. Never invent a selectable delivery. |
| POST credits/adjust | Owner-only selected customer, exact units, direction, optional upward expiry, confirmed server ledger result. |
| POST cases/resolve | Owner-only selected payment plus externally reviewed case ID, revision, allowlisted local disposition and evidence ID; no case discovery API or external dispute/loss resolution. Server verifies existing case, owner, original destination and observed command. |
| POST credentials/validate | Owner-only selected metadata account, purpose/version and optional paired known historical customer/payment IDs; server validates independently installed evidence; only eligible masked metadata. |
| POST refunds/retry-bank, exports, credentials/replace, rotate, revoke | Unavailable; no forms collecting bank details, credentials or protected exports, no pretend success. |
| GET/POST login, POST reauthenticate, logout, sessions/revoke | Standalone only; no invocation or credentials in embedded component. Host session guidance only. |

All writes undergo an explicit review step displaying scope-selected target IDs, exact requested units/minor amount and currency, UTC dates and allowlisted reason; no free-text notes or unexpected input keys. All output values are projected through documented DTO allowlists and no backend message, HTML, raw provider data or proof is inserted into the page. Success is displayed only from a validated server result with matching target and exact amount/currency. Not-applied, denied, invalid, changed-intent conflict, rate-limited, unavailable and unknown are distinct. A 403/read readiness denial clears previously displayed records. No app-level automatic retries. One canonical RFC 9562 UUIDv7 per immutable intent; synchronous single-fetch admission prevents repeated button dispatch. Explicit same-intent replay reuses its original ID; changed intent gets a different ID. Bounded in-memory book stores only hashed intent keys, command ID and state (not raw payload/PII). It survives view navigation/verification for one host actor revision. If the request is interrupted, do not conclude either failure or success; reconcile the actual server state before explicitly replaying the identical command. Browser transport itself can retry a connection before receiving a response; those wire attempts contain the same immutable command ID and the backend's idempotency/authority remains decisive. No persisted retry queue exists across unmount/logout/actor change; reconcile via host records rather than creating a new money command blindly. Book saturation refuses new intents rather than evicting unresolved identities.

Fetch uses same-origin mode/credentials, no-store, redirect:error, documented X-RQXP-Admin and X-RQXP-CSRF. Browser supplies Origin and Sec-Fetch-Site; never spoof them. GET no-referrer; POST strict-origin is intentional: WebKit otherwise sends Origin:null with no-referrer, rejecting legitimate writes. Strict-origin exposes bare origin only, never host path/query, and redirects are prohibited. No proof/storage/logging/standalone credentials. Host should also configure protective proxy, CSP and diagnostics according to the existing server contract.

## Development verification

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @rooqx-pay/dashboard test
pnpm --filter @rooqx-pay/dashboard lint
pnpm lint
pnpm architecture
pnpm publint
pnpm attw
pnpm test:unit
pnpm test:contracts
pnpm test:integration
```

The last three are core regression gates. Dashboard tests use Vitest for transport, DTO validation, session boundary, command identity and wire shape. Packed CJS/ESM/typed consumer plus actual browser and real synthetic PostgreSQL admin-handler harness commands are supplied in the private Task 038 review evidence, independently of dashboard runtime. Browser tests distinguish deterministic mocked requests from actual protected server effects; native PG evidence is supplemental and official integration requires Docker PG16. No live providers or production API calls.

## Downstream boundaries

Task 040 adds standalone serving/login; Task 042 owns playground/store integration; 043 owns runtime compatibility; 045 owns integrated Slice 4 exit, operational/legal/provider/deployment gates. This embedded package does not solve those. Keep B037-02 through B037-09, B036-02 through B036-05 and outstanding B035/Option B boundaries, as recorded in integrated handoff. No launch qualification or protected-source changes.


## Standalone installation (Task 040)

Use the production-built app in `apps/standalone`, not an embedded host login.
The standalone package export is a dedicated browser root with explicit configuration
(`standaloneAdminUI({mode:"standalone",environment:"test"})`). Missing or invalid
configuration throws; disabled mode serves only the unconfigured screen.
It requires the Task 040 service's exact same-origin `/api/pay/admin/` mount
and non-bearer `X-RQXP-Session-Revision` response/request contract. Do not mount
multiple standalone roots or mix this bundle into an embedded host. Its scoped
transport is compiled only into the standalone export; the root package remains
unchanged. Both module formats and the separate stylesheet are built locally.

The shell explicitly verifies a session or uses the core login challenge, submits
the transient installation secret to the same-origin login/reauth endpoint and
never stores it in JS storage. The server sets the HttpOnly cookie. Reauth,
sign-out and revoke-all require deliberate confirmation; revocation uses a stable
UUIDv7 and the allowlisted compromise reason. The role and test/live label come
from the validated shared session, not a browser-selected environment. On a cookie
replacement, the server refuses old revision requests before calling core; a
process restart likewise forces verification. The guard is not a credential and
does not grant authority. Core still checks every action, current installation,
actor, cookie, Origin, fetch metadata, proof, and role. In-flight UI work is
aborted on scope change, page hiding, expiry or access denial. Sibling tabs receive
only invalidation messages; a ten-second active-session check detects external
revocation even without a broadcast. No browser-side retry of commands.
Reconcile an ambiguous action using the installed records before deciding to replay
it; a new session is not a continuation of the prior intent book.

### Run with an existing installed database

1. Use Node 24 and pnpm 11.25.0. Run `pnpm install --frozen-lockfile` and
   `pnpm --filter @rooqx-pay/standalone... build`.
2. Export the runtime-only values from root `.env.example` manually or via your
   secret manager. Start with `RQXP_ADMIN_MODE=disabled` (no DB required for
   disabled smoke), `PORT=3001` and matching `RQXP_APP_ORIGIN`.
3. Provision the installation using the existing approved migration/restore process.
   Supply the **restricted runtime** DATABASE_URL, exact RQXP_SCHEMA, RQXP_PROJECT_ID,
   RQXP_INSTALLATION_ID and current RQXP_READINESS_NONCE from that installed scope.
   Do not use the PostgreSQL bootstrap/migration user. No startup DDL, readiness
   activation, provider registration, cleanup or recovery worker is installed here.
4. Explicitly select `RQXP_ADMIN_MODE=standalone`. Use a separate high-entropy
   `ROOQX_ADMIN_SECRET` (32–128 random bytes in canonical base64url/base64 or hex;
   e.g. generate locally using `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`).
   Handle the value privately, not as a shell argument, log, build argument,
   client configuration or checked-in file. Set `RQXP_ADMIN_SECRET_VERSION=1`
   initially and **increase monotonically** on replacement using the installed
   operational process. Do not roll back to an old key/version.
5. For local test only: `NODE_ENV=development`, `RQXP_DEPLOYMENT=local`,
   `RQXP_ENVIRONMENT=test`, `RQXP_BIND=127.0.0.1`, matching loopback HTTP origin.
   Run `pnpm --filter @rooqx-pay/standalone start`, visit its exact origin and sign in.
   Local preview instead uses `RQXP_ADMIN_MODE=local_preview`, no admin/provider
   credentials, actual direct loopback socket and no writes. Preview does not
   enable entitlement reads that could schedule repair.
6. Deployed mode: `NODE_ENV=production`, `RQXP_DEPLOYMENT=deployed`,
   exact HTTPS `RQXP_APP_ORIGIN`, explicit mode and environment. Supply runtime
   mounted TLS files via `RQXP_TLS_KEY_FILE` and `RQXP_TLS_CERT_FILE` (readable
   by non-root). Default bind is 127.0.0.1; use 0.0.0.0 only behind an approved
   network perimeter with direct TLS and correct Host. No forwarding headers are
   trusted; reverse-proxy TLS termination and multi-instance deployment require
   separately verified network/affinity integration. Do not send provider,
   checkout, vault or cron keys to this process. Core refuses unsupported provider
   environment keys rather than silently qualifying them. Standalone does not
   expose checkout, cron or webhook routes.

The public `/healthz` is liveness only (minimal status), not DB readiness or
provider health. Use the authenticated Admin API health and installation readiness
for operational checks. Configuration failures print only a generic startup
message; no request, cookie, secret or diagnostic dump is emitted. SIGINT/SIGTERM
stop admission, drain up to ten seconds, close remaining connections and the
SDK-owned pool. An interrupted response does not undo an already committed command.

### Local Compose / container

The Compose configuration is for **Linux local development only**: PostgreSQL 16
binds its configured POSTGRES_PORT to 127.0.0.1 and keeps its named volume.
PostgreSQL receives exactly POSTGRES_USER, POSTGRES_PASSWORD and POSTGRES_DB from
Compose, not the application environment. The standalone service uses host
networking so the shared core's direct-loopback HTTP policy is genuinely satisfied,
not bypassed via a bridge or spoofed forwarding header. Host networking on other
hosts is not a verified support target. Pick unused ports and a unique project
name before starting. Use a disposable runtime-only env file outside the repo
or environment variables: `docker compose --project-name rqxp040_local --env-file /private/local.env up --build`.
The default is disabled; a fresh volume does not contain an installed runtime or
ready scope. Provision independently before enabling access. For deployment build
`docker build -f apps/standalone/Dockerfile -t rqxp-standalone:local .` and
run with runtime settings, direct HTTPS and mounted TLS files. The image uses
only the compiled server, bundled assets and production core dependency graph;
no workspace source, dev store or environment files are copied into the final stage.

Rollback: stop the standalone service or set mode disabled and restart; preserve
the database volume and independent installation authorities. Do not run
`down -v` unless disposing of your own explicitly synthetic fixture. Do not
reuse an old secret version. To roll back app code, use the last independently
reviewed image against the same compatible schema and current secret version.

### Verification and boundaries

`pnpm --filter @rooqx-pay/standalone test` exercises the built listener with
disabled/default, unsafe preview, wrong Origin/forwarding metadata and no proof
negative controls. `pnpm --filter @rooqx-pay/dashboard test` covers transport
and retains embedded tests. The packed consumer preparation script generates
ESM/CJS bundles and rejects invalid configuration. Under a real isolated PG16
fixture, run `node apps/standalone/test/installed-session.mjs` with
RQXP_040_FIXTURE=synthetic and the installed fixture env (ports 30400–30402,
database name prefix rqxp040_). It rotates the fixture secret epoch intentionally;
discard only that synthetic installation afterwards. Browser harnesses:
`packages/dashboard/test/standalone/browser.mjs` (mocked protocol, packed both
formats) and `apps/standalone/test/browser.mjs` (actual production asset smoke).
Set RQXP_BROWSER_MODULE to a local Playwright module, RQXP_CHROMIUM to its actual
executable and provide output directories. Mocked protocol is not transaction
evidence. See the review handoff for actual executed/blocked gates.

Credential validation still requires installed independent credential evidence;
credential mutation, protected exports, bank retries, live rail dispatch and
independent cleanup/restore are not qualified by this app. Runtime matrix,
provider, deployment, privacy and full Slice 4 verification are deferred to
043/045 and separate operator authorities. No release or live-provider approval.
