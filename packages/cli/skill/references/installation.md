# Install and compose the server

Use Node 24 and PostgreSQL 16 for the local candidate. Task 043 owns broader
runtime/host qualification; do not advertise Edge, Bun, Deno or serverless
support without evidence. Install the same exact approved core, CLI and
optional rqxp alias version directly in the host (0.0.0 for these frozen
tarballs). No caret ranges or partial upgrades. The candidate is not released;
obtain matching reviewed tarballs from the owner, not an assumed registry tag.

Run from the target app with the installed packages:

```sh
pnpm exec rqxp --version
pnpm exec rqxp init --preview --framework node --provider stripe --json
pnpm exec rqxp init --yes --framework node --provider stripe --json
pnpm exec rqxp doctor --json
pnpm exec rooqx-pay skill:sync --preview --mirror --json
pnpm exec rooqx-pay skill:sync --mirror --json
```

Both launcher names use the same CLI. After a qualified publication the public
command vocabulary is npx rqxp; use local resolution in frozen builds.
Choose stripe, paystack or flutterwave (v3), and node, hono or next (Node
runtime, exactly one App Router directory). The init example installs no
dependency, migration or provider binding. It generates server configuration,
handler, scheduler, placeholder environment and versioned skill.
Doctor may return exit 3 (UNAVAILABLE) while the guidance check passes; syntax
and artifact integrity are not actual connectivity, privileges, account,
signing or scheduler evidence. Exit 1 indicates failure, 2 invalid arguments,
130 interruption. Review per-check results; never turn unavailable into pass.

Sync writes .agents/skills/rooqx-pay with a hash state file; the .claude mirror
requires --mirror. Preview writes nothing. Repeated matching files are
unchanged. Mixed versions, tampering, existing edits, removed references or
symlinks are refused. Preserve user's edits and reconcile manually; never
rewrite the hash state to force an update. Review partial state after an
interruption before retrying.

## Server boundary

The generated buildPay accepts the host's authorization callback and defaults
to denial. Bind the real registered account, restricted runtime database,
default project, installation ID and current restore readiness nonce from
trusted installation configuration. Use the owner connection only for
explicit separately authorized migrations; never use it in the SDK.
Do not copy the incoming checkout request to create an approval. Authenticate
the caller (or bound guest session), load its exact persisted approved intent,
compare every effective field (including command key, account, amount,
currency, pack units/reversal, plan, features, basket, reservation,
presentation and destinations), and return null on mismatch. Apply the same
ownership check to reads and retries.

The following composition accepts a host-owned, validated configuration;
it does not invent a provider or use any credentials. The caller owns the
server lifecycle and must close the SDK on shutdown (an injected pool
remains host-owned).

```ts
import { createPay, type PayConfig } from "@rooqx-pay/core";

export function composeTestPay(config: PayConfig) {
  if (config.environment !== "test" || config.deployment !== "local") {
    throw new Error("Local test configuration required");
  }
  return createPay(config);
}
```

Mount the generated Node or Hono handler before JSON/form parsing or any
middleware that consumes or transforms the raw webhook body. For Next use the
generated Node-runtime catch-all route and pass the original Request; do not
read or reconstruct the body. Verify the registered account, signature
(including exact raw bytes where applicable), mode and durable inbox admission
before acknowledging. Flutterwave v3 static header alone does not authenticate
body bytes or the payment. A signed webhook is input for verification, not
settlement proof. Unqualified webhook destinations must remain disabled.

Keep provider secrets, vault material, signing and database credentials in
private server configuration or approved vault; never client/public-prefixed
variables, URLs, logs, Git or CLI arguments. Never use test keys in live or live
keys in test. Key prefixes are not proof of qualification. The current SDK
rejects unbound provider environment variables; a verified account registration
and qualified installed adapter are required. Do not enable a provider simply
because a secret exists.
