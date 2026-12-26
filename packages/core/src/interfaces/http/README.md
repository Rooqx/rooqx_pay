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
  a functioning scheduler until full installation qualification is proven. Task 036 owns hosted GET/start,
  capability use, CSRF, approved return URLs and provider dispatch; Task 037
  owns admin actions. All unregistered routes deny.
