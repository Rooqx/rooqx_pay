# Task 045 independent lanes
These files are tests and verification only, not production runtime or release scripts. Run from separately restored clean clones of the identical commit. Node24 and pnpm11.25.0 are mandatory. Set `RQXP045_EVIDENCE` to a new empty private absolute directory and `RQXP045_STORE` to a disjoint private absolute dependency store outside source, per lane. Never provide live provider credentials or database URLs; do not publish, deploy or push.
```sh
export RQXP045_STORE=/absolute/private/store
export RQXP045_EVIDENCE=/absolute/private/new-repo-evidence
bash tests/slice-4/run.sh repo
# New evidence directory per invocation; after build:
bash tests/slice-4/run.sh product
bash tests/slice-4/run.sh cli
bash tests/slice-4/run.sh compose
bash tests/slice-4/run.sh compatibility
bash tests/slice-4/run.sh restore
bash tests/slice-4/run.sh browser
bash tests/slice-4/run.sh redis
bash tests/slice-4/run.sh merchant-docker
```
The compatibility lane also needs `RQXP043_NODE22` (verified exact Node v22.14.0), actual Docker PG16 and cache. Original runner uses the frozen main as base. Set `RQXP043_OFFLINE=0` only if free dependency downloads have been authorized; restore expects a populated frozen store. The restore script deliberately repeats the original full integration suite. Keep each lane's evidence isolated.

The browser lane needs a verified installed Playwright module path `RQXP_BROWSER_MODULE` and actual Chromium/WebKit binaries (optional `RQXP_CHROMIUM`); the packed UI fixture is not financial authority. Hosted checks also require actual Docker. For a standalone installed session, use the existing `apps/standalone/test/installed-session.mjs` with a separately provisioned isolated fixture described there; never point it at a real installation. For the production storefront browser, `RQXP042_RUN_BROWSER=1` requires Python Playwright and Chromium. The Redis lane also needs a real Redis binary and BullMQ peer dependency in the frozen workspace. Missing prerequisites are blockers, not skips or invented results.

The new cross-surface test starts two actual built local apps with private env, checks HTTP ownership, mutation denials except legitimate quote, redaction and durable rows, and cleans up. Run `RQXP045_NEGATIVE=plaintext node --test tests/slice-4/cross-surface.test.mjs` first; it must exit 1 specifically at the controlled plaintext assertion. Then run without the control. The Compose lane first runs `bash tests/slice-4/compose-assertions.test.sh` (also runnable without Docker). These command doubles verify the same fail-closed assertion functions used by the real lane; they prove control behavior, not runtime safety. The controlled synthetic observation mutation `RQXP045_NEGATIVE=compose` must fail specifically with `AssertionError: COMPOSE_RENDERED_PG_ENV_ALLOWLIST_VIOLATION` before building any containers and report successful scoped cleanup. The positive gate is blocked if either control fails. Neither mutates production implementation. The real Compose test builds and starts an exact archived copy with task-owned synthetic sentinel files, selects free loopback ports, validates both service IDs and successful individual observations, and reports success only after scoped cleanup. A failed command, missing/wrong UID, incomplete file scan, marker match or scan error is never treated as absence. The physical marker scan follows a separate symlink coverage check: every readable target must be within the scanned physical tree, genuinely dangling paths have no readable bytes, and escaping targets or any other filesystem error fail closed. Check actual image layers and history and the real denied response; test doubles cannot substitute for any of those observations.

Native supplemental checks may run separately with `RQXP042_PG_BIN` and `RQXP042_PG_SHARE` pointing at real PG16 binaries and share directory, as an unprivileged user who can start a private cluster. They **never** substitute for official Docker:
```sh
bash tests/slice-4/run.sh merchant-native
```
Keep the exact executed status in the independent return. No broad deletes or Docker prune.
