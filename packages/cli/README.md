# @rooqx-pay/cli

Rooqx Pay Task 039 candidate. Not released or production-qualified. Install **exactly matching** core, CLI and optionally rqxp packages in the host project. Use local-only resolution in tests and builds (`pnpm exec rqxp`, `npx --no-install rqxp`); after a qualified release the public vocabulary is `npx rqxp`. Never allow an implicit registry install in a frozen build.

Both `rqxp` and `rooqx-pay` run the same implementation. `runCli(args)` now returns a Promise of the exit status; await it. Help/version do not require a host. All other commands check the directly installed core and package versions before writes. `--json` returns one object with `ok,code,message,data?` on stdout; text mode sends errors to stderr. Exit 0 is success, 2 malformed input, 3 unavailable evidence/authority, 130 interrupted, 1 other failure. Never pass secrets in arguments. No env files are loaded or written with actual credentials.

| Command | Behavior |
|---|---|
| `init --yes --framework node --provider stripe` | Generate deny-by-default server config, raw handler, separate scheduler and placeholder env. Use `--preview` to inspect. Explicit provider required (stripe, paystack, flutterwave; Flutterwave v3). Next/Hono detection uses existing dependencies; Next requires exactly one app or src/app. Existing edited files refuse the entire batch; reruns skip identical bytes. No implicit migration, install or provider call. |
| `migrate` | Unavailable. F26 internal owner authority is not exported. No SQL. `init --migrate` also refuses before any write. |
| `doctor --json` | Per-check pass/fail/unavailable. Syntax is not health, account identity, authorization or decryption proof. Unavailable checks produce nonzero. |
| `plans:sync` | Unavailable without immutable revision writer and qualified remote read authority. No repricing. |
| `vault:rotate` | Unavailable without scoped privileged worker and independent nonce/revocation/restore authority. No key or data writes. |
| `webhook-test --fixture --mode test --provider stripe` | Private ephemeral 127.0.0.1 fixture uses public Stripe signature parser, valid signature / invalid signature / live event controls. It proves local signature parsing only, not merchant intake or settlement. Paystack current signature and Flutterwave v3 static-header fixtures use the same isolated controls; Flutterwave header does not authenticate the body. Arbitrary destinations, redirects and live or uncertain modes are refused. |
| `skill:sync --preview`, `skill:sync --mirror` | Sync only versioned installed assets; no guidance content invented. Preview makes no writes. Optional mirror to .claude. |

Generated config names installed project, installation nonce and registered account from server env; the host must independently verify these, implement authenticated exact persisted-intent authorization and bind qualified webhook/provider/recovery services. No provider key prefix is proof. The default config is local test only, admin disabled, checkout start and scheduling disabled until an actual trusted recovery binding is supplied. Preserve the raw webhook body before parsing. Separate `RQXP_CRON_SECRET` for protected POST and `CRON_SECRET` for scheduled GET; `ROOQX_ADMIN_SECRET` is standalone only. Do not turn scaffold into live configuration without the installation owner. No browser-prefixed keys. The Node and Hono examples leave actual listen and shutdown to the host.

For prior encryption variables: inventory ciphertext versions, verify independent recoverable backup and revocation history, map each actual version and put current first in `ENCRYPTION_KEYS` as ordered `version:base64` pairs. Each version must be positive and unique, material canonical unique 32-byte base64. `ENCRYPTION_KEY` shorthand is version 1 alone. Remove old variables including ENCRYPTION_KEY_PREVIOUS; never combine formats or guess versions. Verify decryption with the privileged authority before rewrapping. CLI never prints keys or performs conversion.

## Task 041 guidance asset contract

The installed `skill/manifest.json` must contain exactly `{"coreVersion":"<exact version>","files":{"SKILL.md":"<sha256>","references/example.md":"<sha256>"}}`. UTF-8 bytes, one level of Markdown references only; no symlinks. Each declared file must exist and hash match. Target `.agents/skills/rooqx-pay/` (optionally mirrored to `.claude/skills/rooqx-pay/`); local `.rqxp-guidance.json` records installed hashes, permits updating unchanged previous bytes, refuses local edits or removed references rather than deleting. Preview reports paths/actions. Missing content is unavailable; invalid or mixed assets fail before writes. The frozen base contains only a placeholder; Task 041 owns actual content. A process interrupted mid-write can retry unchanged completed files; a partial/unrecognized file is preserved for manual review. Do not manually edit the state to bypass protection.

## Verification

After building from the pinned workspace lock, run `node --test packages/cli/test/packed.test.mjs` with `RQXP_TEST_STORE` set to the populated pnpm store and the same pnpm cache. The fixture uses actual tarballs, local offline overrides pinned to the lock, not workspace links. Hosted compatibility and release rehearsal remain Tasks 043 and 047.

### Next route ownership and standalone diagnostics (Correction 01)

Next init reserves the visible /api/pay namespace before preview or writes. Existing overlapping handlers/pages, required or optional catch-alls with any slug, alternate route extensions, grouped/parallel routes, scheduled endpoint conflicts and overlapping Pages Router entries are rejected with LOCAL_CONFLICT. It does not execute a host Next configuration or assume custom routing/interception/rewrite compatibility. Unrelated routes are preserved. Only the two exact generated paths can be reused, and their contents must still match the scaffold. Resolve ambiguous ownership yourself before retrying; no force or partial scaffold writes.

Doctor keeps cron text validation separate from the standalone admin key: ROOQX_ADMIN_SECRET must encode 32–128 bytes with at least 16 distinct byte values, in canonical hex/base64url/base64 as accepted by core. Canonical encoding and diversity are necessary, not proof of entropy. Visible cron and vault copies of the same key material are rejected, including encoding-equivalent copies; hidden host bindings and actual authentication remain unavailable. Never reuse any checkout, provider, status, vault or cron key.
