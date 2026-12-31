# Correction 02 — Next posture boundaries and evidence
The prior af99ab1 real Next production rows failed at actual route readiness because
the installed SDK denies production/local/synthetic. Both frozen validation
rules remain intact. This task does not provide deployed provider-start authority.

| Original row | New rows (both runtimes, each iteration) | Oracle |
| --- | --- | --- |
| node24-next-r1/r2, node22-min-next-r1/r2 | next-denial | Real next build/start, actual production/local/test/synthetic marker, precise VALIDATION_ERROR/not_applied, HTTP500 only with strict admission+rejection receipts, unchanged entire fixture schema and zero independent sends. Arbitrary 500 fails. |
| same | next-deployed | Real next build/start, actual production/deployed/test marker, reserved HTTPS application origin, no synthetic binding; deployed synthetic constructor denied. Only isolated loopback HTTP transport to actual Next server; never resolve reserved host or follow redirects. Exact server-side public SDK prepare/read, altered order denied, unavailable presentation/redirect exact SDK error and actual generated route 503/405, no effects. Raw signed orphan checkout hint durable unchanged on restart/replay, byte alteration/body limit rejected, local granted credit once. |
| same | next-local | Genuine next dev chooses NODE_ENV=development; local/test synthetic. Actual generated route returns 405 readiness, actual protected hosted flow, synthetic one send, pending candidate exact identity, signed hints replay, no captures/effects. |
| same | next-deployed-positive-production-start | **FAIL: required positive deployed start remains unresolved.** Not a supported pass. A negative control cannot satisfy the positive requirement. |

Every supported runtime row is a fresh installed external consumer, real PG16
and isolated capacity/rollback/cleanup. Deployed logical HTTPS origin is
configuration data; physical traffic is mapped to the private loopback assigned
port, manual redirects, no DNS/external/network provider operation. This is not
actual TLS-edge or hosted managed deployment qualification.

## Owner design decision — NOT implemented
Frozen foundation config requires deployed/test standard-port non-loopback HTTPS
origin; hosted checkout synthetic-checkout-v1 requires local/test. Minimal repro:
normal built Next Node with production marker rejects exact local synthetic
configuration; valid deployed/test configuration without synthetic binding
creates one pending checkout session, while presentation and redirect return
UNSUPPORTED_CAPABILITY and generated hosted GET/POST return exact 503 without
mutation. Adding the same synthetic binding to the deployed config is denied.

If positive deployed checkout must be qualified, a separate reviewed public
provider-start binding is required, not weakening NODE_ENV/local markers or
admitting synthetic dispatch into production. Owner/core interface/security and
financial owners must design a pinned independently qualified provider/account/
environment/API version/credential/route authority, trusted HTTPS admission,
server-approved intent, idempotent persistent claim and uncertain outcome
reconciliation, privacy and key custody, authenticated trusted callback and
capture verification. Risk: accidental real charges, cross-scope sends, blind
retry duplicates, unverified receipts/grants. Minimum tests: denied unqualified
bindings, exact account/credential/environment and origin isolation, one valid
authorized synthetic deployed fixture with external egress impossible, lost ACK
and duplicate audit, independently verified capture recovery and zero duplicate
money/receipts/grants, cancel/race/restart and real installed Next Node across
both runtimes. This is a design requirement only. No changes to production SDK.

## Exact evidence transfer
Use normal full runner. Focused prior reproduction and follow-up may use
--diagnose-next (all Next rows twice) or --focused-next (one each both runtimes).
An unresolved positive production-start row deliberately makes matrix/full
runner nonzero even if all supported checks and negatives pass. Preserve all
official gate outcomes separately.

After the runner exits, BEFORE deleting evidence/scratch/store:
```sh
node tests/compatibility/evidence-transfer.mjs pack "$RQXP043_EVIDENCE" /private/external/task043-runtime-evidence.zip
node tests/compatibility/evidence-transfer.mjs verify "$RQXP043_EVIDENCE" /private/external/task043-runtime-evidence.zip
```
The ZIP stores every generated safe file, source and transferred byte hashes,
exact archive entry set and explicit missing required receipts. It rejects raw
or unrecognized file types instead of silently dropping them. Collector checks
both source and archive and fails if a required inventory/row version/lock/
cleanup receipt was never generated. Negative test removes an actual archive
member and verification rejects. Retain archive even on failure (missing
receipts explicitly listed); do not delete evidence until transfer is verified.

### Focused runtime-discovered local Next origin mismatch
The first actual focused run on 73c63d0 passed both deployed and both strict-denial
rows, but both genuine Next development rows got HTTP400 from the hosted GET
after real 405 readiness. Frozen checkoutHandlers.valid requires exact
Request.url origin, no query/hash. To establish the host's actual canonical
loopback URL before creating any checkout/SDK policy, launch a separate actual
Next dev probe on the assigned port. A fixture-only diagnostic route returns
only Request.url origin. Admit only HTTP localhost or 127.0.0.1 on that exact
port, stop the probe and prove all fixture tables and zero sends unchanged.
The selected logical origin becomes the immutable SDK origin before issuance;
subsequent physical traffic remains strictly the assigned loopback socket with
the fixed logical Host and exact Origin on protected POST. Recheck actual Next
origin after the genuine restart. The CLI-generated pay route and frozen
exact 200/CSP/303 status/financial assertions remain unchanged. This is
pre-issuance controlled host configuration, not accepting arbitrary request
origins at the payment boundary.

All evidence sanitizers now redact 43-character checkout/status capability
path segments in bounded Next stdout, matrix logs and archive transfer. A
negative ensures the archive removes the capability without dropping the log
or altering non-secret status/path structure. The original failed focused
archive stays private; returned copies are additionally sanitized with origin
receipt and new transfer checksums.
