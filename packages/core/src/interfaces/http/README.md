# interfaces/http

Slice 2: thin Hono router and host adapters.

## Task 035 SDK mounting contract

The server constructs a scoped SDK with an authenticated host authorization
callback, verified account registrations and an installed runtime role plus
privacy epoch. This task does not migrate or grant privileges. The host
backs each customer/command authorization with its own persisted facts.
The receipt DTO is for authorized server code only; the status endpoint
returns state and polling delay, never a receipt or provider identifier.

- Next: export GET, POST, PATCH and DELETE from `pay.nextHandler()` in the
  Node-runtime catch-all under `/api/pay`.
- Hono: `app.route('/api/pay', pay.honoHandler(new Hono()))`. The host
  provides its Hono instance so core does not load a framework package.
- Node: mount `pay.nodeHandler()` at `/api/pay` before body parsers.
  The configured application origin is used to construct Fetch requests.
  Do not accept untrusted forwarded IP headers; supply a trusted address
  resolver if status is enabled.
- Register a separately authorized exact GET scheduled route using
  `pay.scheduledHandler()`; it does not exist in the general catch-all.
  POST uses RQXP_CRON_SECRET; GET uses CRON_SECRET. No fallback or sharing.
- Qualified provider adapters and the host's distributed admit callback
  may be registered for raw signed webhook intake. Signature verification
  is the existing adapter handler; an ACK confirms only durable intake.
  The SDK does not qualify a rail or create provider credentials.
- Use `pay.deliverHooks()` from trusted host code to poll only the SDK
  receipt destination. A callback resolves only after its idempotent host
  transaction commits. Core fulfillment is already complete.
- The installed protected recovery runtime requires the actual qualified
  payment, refund, subscription and conversion-reader/cleanup wiring.
  Pass the already installed trusted `PayConfig.recovery` binding (exact
  project/environment/installation/nonce and bound reconcile function).
  Enabling either route without this binding rejects startup. The SDK
  checks restored scope and cancellation before/after the existing service;
  it does not duplicate its budget, cooldowns or worker authority. Invalid
  credentials deny before admission; failures are redacted 503. Existing
  recovery runtime and conversion endpoint are unmodified. Do not replace
  a functioning scheduler until full installation qualification is proven. Task 036 adds protected hosted GET/start
  under the explicit local synthetic binding; Task 037
  owns admin actions. All unregistered routes deny.


## Checkout mounting (Task 036)

The existing Next catch-all, Node middleware and Hono adapter mount
GET /api/pay/checkout/:token and POST /api/pay/checkout/:token/start using
the exact canonical 43-character capability string. Other methods are
denied. The underlying checkout service is unavailable unless the scoped
local synthetic installation is configured. The same router serves
custom forms and hosted pages; direct redirect initiation is server-only
via the SDK and not a browser route.

Mount before body parsers. Reject malformed/ambiguous raw paths, duplicate
headers and oversized or slow bodies at the HTTP proxy; never normalize
an ambiguous path into an authorized route. The SDK validates the exact
application Origin, Fetch Metadata and bounded form (one proof field).
Do not accept forwarded Origin/Host from untrusted clients. Do not cache
responses or enable cross-origin submission. Redact capability path
segments in access logs, traces, error exports, upstream metrics, request
and response body/headers, and any Referer before logging. Never retain
Location, proof, checkoutUrl or provider credentials in proxy
diagnostics. The form-document origin-only meta policy avoids the browser
sending Origin:null while preventing a bearer referrer; the POST and
provider redirect response retain no-referrer. See
[hosted checkout](../hosted-checkout/README.md) for the browser evidence
requirement and test-only boundaries.

## Shared administration (Task 037)

`/api/pay/admin/<exact-action>` is served by the same handler mounted by
`createPay` in Node, Fetch/Next and Hono. `pay.adminHandler()` uses that
identical request/authorization boundary for server integrations. The
default is disabled (403 on recognized routes, 404 unknown); no dashboard
UI, no cross-origin credentialed access. See [administration contracts](../admin/README.md)
for modes, exact methods/inputs/outputs, strict CSRF and origin, session,
rate-limit, command and dependency behavior. The native Node adapter only
records actual direct socket data when the single Host and absence of
forwarded headers permit it; it appends administration Set-Cookie to any
existing host cookies. Proxy and Fetch hosts need independent trusted
transport evidence for standalone mode, never raw forwarded headers.
