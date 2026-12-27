# Hosted checkout (Task 036)

This module is the presentation/first-send composition for the existing
SDK and domain. It neither verifies captures nor settles them. It uses
lockCheckout, claimCheckout, saveCheckoutResponse and markCheckoutUncertain;
only a definite committed claim from the current invocation can send once,
after the host-fenced check and a final fresh core gate. Failed or ambiguous calls never reacquire
that claim. The existing workers recover the original reference.
Subscription mode and marked conversion are explicitly refused, including
saved redirects.

## Test installation only

PayConfig.checkoutStart must be omitted unless a trusted local test
installation has independently approved a synthetic scoped transport and
a durable host approval reader. It is rejected outside local test mode.
Its metadata binds the project, environment, installation, restore nonce,
registered merchant account, explicit credential evidence (source/version),
qualified method/region/API version, limits/currency/endpoints, expiry
and exact synthetic HTTPS origins. The shared provider router and
credential selector enforce the supplied evidence and database eligibility
before claim. Account registration alone is not credential qualification.
The SDK never creates a rail proof, configures a real adapter or opens a
live/sandbox transport. Do not simply set kind on a real adapter.

The installed withApproval service must lock its own independently stored
merchant order/reservation, read current approval under that lock, invoke
the callback once, await it (including the core transaction commit), and
then release its lock. It must resolve a real registered guest mapping
before returning the approval, not trust a submitted identity. Missing,
replaced, revoked or released approval returns null. The host must fence
all competing reservation changes with the same lock. Core does not
invent merchant stock or authorization, and no caller-supplied generic
HTTP callback becomes dispatch authority. The synthetic test fixture
uses a separate disposable host database. In deployment, host/core
cancellation and restore must be coordinated; external stock loss after
a possible send still requires merchant receipt review, not a new charge.

Core independently rechecks token hash, session, expiry and revocation,
current installation epoch, frozen revision, original completed command
hash, original actor audit, owner, active account, qualified credentials,
route and expiry, exact approved merchant destinations/presentation,
policyRef, effective terms hash and reservation under the checkout lock.
It also checks the latest revision and recorded attempt route, including
saved redirect reuse.

Correction 01: the host wrapper can release its approval fence
asynchronously after the inner core commit. A successful inner result is
not itself permission to send or hand out a redirect. Once the wrapper
returns normally, the SDK makes one fresh core-only transaction using
the same detached, independently approved snapshot. It reacquires
customer/order/session, token, payment and attempt locks in the existing
order, repeats scope, authorization/terms, readiness, account/credential,
route and deadline checks, and verifies the original sending owner and
generation or that the exact attempt is still usable. A cancellation
committed during host release is therefore observed before the still-
avoidable external action. No new claim, host callback loop or provider
I/O runs inside the final transaction.

The **final core commit** is the external-action decision point. Its
monotonic elapsed duration and abort/deadline are checked before the
synchronous handoff or start of transport; this is not atomic with
provider I/O. Cancellation ordered after that gate cannot retract a
possible send. Keep the attempt blocking and use existing
saveCheckoutResponse/markCheckoutUncertain and reconciliation evidence;
for a genuine later capture only the existing settlement/recovery path
accounts money without improperly activating or fulfilling a cancelled
order. Host changes after approval-fence release must be coordinated
with the authoritative core cancellation/hold and restore fence; the SDK
does not infer external inventory state or repeatedly reauthorize against
an arbitrary host callback. The host must independently persist the effective
Task 035 terms without policyRef and not recreate them from the lookup.
The lookup supplies scoped identity and IDs only. A provider request
contains the persisted reference, integer amount and currency, bound
route/account/version, immutable request hash, merchant destinations and
deadline. It contains no capability, form proof, customer email, PAN,
CVV or grant instructions. The synthetic transport must honor cancellation,
the deadline and single dispatch; it must not retry independently.
Actual rail-specific credential use, endpoint mapping, request/response
binding and provider-specific customer identifiers remain a qualification
dependency, not a generic production callback.

The temporary URL uses the existing authenticated vault cipher with a
dedicated temporary key, installation/epoch salt, account, attempt and
credential-bound AAD. The host supplies independent reserveNonce and
synchronous isTempKeyActive authority. The nonce reservation must commit
outside the core transaction and live outside the restored payment
database and its backup lifecycle. The separate disposable test DB proves
independent commit and uniqueness, not the production restore rehearsal.
Only a still-usable URL can decrypt/redirect; expiry, account revocation,
corruption, epoch/key change, origin or approval mismatch never authorizes
a resend. The 30-minute maximum is further bounded by provider/session,
reservation and qualification expiry. Existing cleanup owns ciphertext
retention; no alternate ledger, worker or migration was added.

## Browser boundary

The GET displays a scoped immutable order summary and at most one form.
No scripts, card fields or remote media. Browser status conveys no
receipt or fulfillment authority. POST accepts exactly one canonical
URL-encoded proof; it checks the exact configured Origin, same-origin
Fetch Metadata when present, short-lived HMAC and bounded body. It either
returns 303 with a freshly revalidated HTTPS URL or a safe pending/denied
page. Refresh/back never independently sends again.

**Browser policy interaction:** a form document with effective
no-referrer sends Origin: null on ordinary no-JavaScript navigation
POST in Chromium. The supplied browser regression reproduces 403 before
the fix. The GET still sends the required Referrer-Policy: no-referrer
header; only its actual form document declares strict-origin in a
meta referrer policy, so the form includes the exact Origin and at most
the bare merchant origin as Referer, never the capability path. All
other pages and the redirect response retain no-referrer, and CSP bars
scripts/frames/external media. Do not accept a null/missing Origin as a
workaround. Independent review should confirm this precise effective
form policy interpretation of RFC-006; no real-provider navigation
qualification is implied by the synthetic browser harness.
