---
name: rooqx-pay
description: Integrate the Rooqx Pay server SDK into a merchant app, preserving purchase authorization, verified receipts, local access checks and safe operational recovery.
metadata:
  version: "0.0.0"
---

# Rooqx Pay merchant integration

This guidance targets the exact installed core version 0.0.0, an unreleased
candidate. It is not proof of live or sandbox provider qualification.

1. Inspect the host's authentication, database roles, runtime, package versions
   and payment routes. Use [installation](references/installation.md) to preview
   the local CLI scaffold. Never fetch or install mismatched packages implicitly.
2. Keep the SDK, database, provider and all signing keys server-only. Mount
   webhooks before any body parsing. Separate test and live installations and
   credentials; never enable live calls as an agent test.
3. Use [store checkout](references/store.md) for an authenticated, immutable
   server-priced order. Supply safe integer minor units and a stable business
   command ID. Never accept the customer's posted price or owner as authority.
4. Use [receipts and access](references/receipts.md) for durable fulfillment.
   Redirects, polling and browser status are display only. Core already owns
   purchased credits and subscription coverage; never grant them again.
5. Use [recovery and operations](references/recovery.md) for uncertain outcomes,
   key separation and readiness. Stop on missing qualifications, conflicts and
   ambiguous state. Do not bypass safeguards, force writes or claim payment
   success from a transport acknowledgement.

Use only public package exports. Treat references as guidance, not permission
to perform migrations, configure credentials, enable provider traffic or
modify a host outside its authorized scope. Ask the installation owner for
missing trust bindings rather than inventing them.
