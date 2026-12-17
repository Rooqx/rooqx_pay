# Implementation workflow, skill routing & third-party provenance

Operational guide for scheduling, isolating, verifying, reviewing, and integrating tasks across Milestones `0A`–`R3`. Follow [AGENTS.md](../../AGENTS.md) and [ROADMAP.md](../ROADMAP.md).

## 1. Coordination workflow (up to four concurrent sessions)

1. **Assign and sequence**:
   - Begin with **one writer** for `RQXP-0A`. Keep subsequent rows `waiting` until the `0A` review and integration gate closes.
   - Only tasks in the **same group** in [TRACKER.md](TRACKER.md) may overlap, and only after shared interfaces are approved and exclusive write paths are confirmed disjoint.
   - Freeze the **same reviewed `base` SHA** for every task dispatched in a group.
   - Designate a **single owner** for migrations, shared contracts (`types.ts`, `foundation/errors.ts`), package entry points (`index.ts`), `package.json`, `pnpm-lock.yaml`, CI workflows, and `TRACKER.md` updates. An agent needing an unowned edit stops that piece and reports the need to the coordinator rather than editing outside its write scope.
2. **Isolate execution**:
   - Give each writer a dedicated branch (`<type>/rqxp-<id>-<slug>`), dedicated git worktree or isolated cloud task, explicit write allowlist, explicit exclusions, dedicated Testcontainers DB/ports, isolated synthetic fixtures, and separate sandbox account references (when authorized). Never edit the shared `main` checkout.
   - Workers supply a structured handoff rather than editing `TRACKER.md` concurrently; different branches do not prevent incompatible semantic assumptions.
3. **Verify and review independently**:
   - Writers run required checks on their exact final commit (`head` SHA) and record pass/fail/blocked/not-run honestly using [TEMPLATES.md](TEMPLATES.md).
   - A fresh-context, read-only reviewer (`R` + `K`) may start as soon as the `base..head` diff and evidence are accessible. **No agent approves its own work on behalf of an independent reviewer.**
   - Targeted fixes use the Targeted Correction template and require a read-only Correction Verification before integration.
4. **Integrate and gate release**:
   - The coordinator records owner, branch, actual `base` and `head` SHAs, review disposition, evidence path, and integration commit in [TRACKER.md](TRACKER.md).
   - Merge in dependency order **only with separate authorization**. Revalidate changed heads, rerun combined workspace/integration checks on the integrated revision, and complete any required [ROADMAP.md](../ROADMAP.md) slice exit report before releasing the next group.

## 2. Skill routing table

Approved project specs and [AGENTS.md](../../AGENTS.md) override generic third-party guidance. Apply `V` alongside implementation tasks spanning multiple files or increments, `K` alongside `R` for independent review, and `C` only after behavioral verification passes.

| Key | Skill folder | Origin | When to load |
| --- | --- | --- | --- |
| `A` | [rooqx-architecture](../../.agents/skills/rooqx-architecture/SKILL.md) | Project | Layers, module depth, public exports, `types.ts` boundary, settlement-only writes |
| `M` | [rooqx-financial-correctness](../../.agents/skills/rooqx-financial-correctness/SKILL.md) | Project | Exact `bigint` money/credits, `F08` lock order, receipts, proportional reversal, refund caps, coverage, unknown outcomes |
| `P` | [rooqx-provider-integration](../../.agents/skills/rooqx-provider-integration/SKILL.md) | Project | Stripe, Paystack, Flutterwave v3 adapters, capabilities, signatures, lost replies, fixtures vs sandbox |
| `H` | [rooqx-security](../../.agents/skills/rooqx-security/SKILL.md) | Project | Composite scope, Admin API auth, raw webhooks, checkout CSP/CSRF, AES-GCM vault, log redaction, DB roles, privacy |
| `Q` | [rooqx-testing](../../.agents/skills/rooqx-testing/SKILL.md) | Project | `F*`/`T*`/`PRV*`/`ECO*` tracing, real PG16 race barriers, crash points, offline vs authorized sandbox evidence |
| `R` | [rooqx-review](../../.agents/skills/rooqx-review/SKILL.md) | Project | Fresh-context, read-only diff and evidence review before integration or slice exit |
| `V` | [incremental-implementation](../../.agents/skills/incremental-implementation/SKILL.md) | Addy Osmani | Thin verifiable steps inside an assigned multi-file task |
| `T` | [test-driven-development](../../.agents/skills/test-driven-development/SKILL.md) | Addy Osmani | Red-green-refactor loop for behavior changes |
| `I` | [api-and-interface-design](../../.agents/skills/api-and-interface-design/SKILL.md) | Addy Osmani | Public/internal TypeScript and HTTP contract design |
| `S` | [security-and-hardening](../../.agents/skills/security-and-hardening/SKILL.md) | Addy Osmani | Trust boundaries, input validation, dependency/supply-chain defense |
| `D` | [debugging-and-error-recovery](../../.agents/skills/debugging-and-error-recovery/SKILL.md) | Addy Osmani | Root-cause diagnosis, failure reproduction, regression proof |
| `C` | [code-simplification](../../.agents/skills/code-simplification/SKILL.md) | Addy Osmani | Optional behavior-preserving cleanup **after** tests pass |
| `K` | [code-review-and-quality](../../.agents/skills/code-review-and-quality/SKILL.md) | Addy Osmani | Multi-axis review companion to `R` before integration |

## 3. Third-party source pin, checksums & update procedure

- **Upstream repository**: `https://github.com/addyosmani/agent-skills`
- **Pinned revision**: `57d90c8b288b6d87787e6451f24af6e095ef4488`
- **License**: MIT — exact upstream copy at [.agents/skills/ADDY-OSMANI-LICENSE.txt](../../.agents/skills/ADDY-OSMANI-LICENSE.txt)
- **External review**: All 16 allowlisted files (1 license + 15 Markdown files across the 7 skills above) were inspected as untrusted external text before adoption. Any generic upstream wording suggesting tool installs, `npm install`/`npx`, commits/pushes, or unlisted skills is overridden by [AGENTS.md](../../AGENTS.md).
- **Aggregate verification recipe**: For each of the 16 files, format `<lowercase-sha256>  <upstream-posix-path>\n` (two ASCII spaces, LF), sort lexicographically by `<upstream-posix-path>`, concatenate UTF-8 without BOM, and hash with SHA-256.
  - **Expected & verified aggregate SHA-256**: `a952c96fc13de36214a56278d862d88fe1c1cc722b5a1d6680be9904e2e32a5f`

| Upstream path | Installed path | SHA-256 (lowercase) |
| --- | --- | --- |
| `LICENSE` | `.agents/skills/ADDY-OSMANI-LICENSE.txt` | `6f202f8bd568cd730dbb2b0d1f8e243bc74c2fa1f64dbce9b2c7ea08bd5c9fd7` |
| `skills/api-and-interface-design/SKILL.md` | `.agents/skills/api-and-interface-design/SKILL.md` | `cc5e2166c484b2c297e8253f56e7525e5031f81d66101ca4e760ef378ea6bad0` |
| `skills/code-review-and-quality/SKILL.md` | `.agents/skills/code-review-and-quality/SKILL.md` | `56a436f56ccc9863081f57ea779f7a8c5b043eab13c3031240d23582d849313d` |
| `skills/code-review-and-quality/references/shared/agent-first-clis.md` | `.agents/skills/code-review-and-quality/references/shared/agent-first-clis.md` | `3ed1e7200a9abde33a251b9b3f3df5d0886145cf89858829c915f70c9203cb60` |
| `skills/code-review-and-quality/references/shared/performance-checklist.md` | `.agents/skills/code-review-and-quality/references/shared/performance-checklist.md` | `ce946457d4a502846e781a2747cf6af50bcc79b1957a66dc024f50557e8982e1` |
| `skills/code-review-and-quality/references/shared/security-checklist.md` | `.agents/skills/code-review-and-quality/references/shared/security-checklist.md` | `594615c28ae13b90c53bf723aa5d43fd96dc2f0e707b3f56727dc91243a2815a` |
| `skills/code-simplification/SKILL.md` | `.agents/skills/code-simplification/SKILL.md` | `e13b433345e6bf425c3625442ac1b3507b371c18d7ea3e3db822da7a7f742a29` |
| `skills/debugging-and-error-recovery/SKILL.md` | `.agents/skills/debugging-and-error-recovery/SKILL.md` | `1d3cf0730acb9d03f924689c9cde5f4f1afdc3d05cc6153a5e318299f8aa8db4` |
| `skills/debugging-and-error-recovery/references/shared/agent-first-clis.md` | `.agents/skills/debugging-and-error-recovery/references/shared/agent-first-clis.md` | `3ed1e7200a9abde33a251b9b3f3df5d0886145cf89858829c915f70c9203cb60` |
| `skills/incremental-implementation/SKILL.md` | `.agents/skills/incremental-implementation/SKILL.md` | `91364c5768309c0787a17f017de877cab40d199f1c2f320b007fc1f05188da72` |
| `skills/incremental-implementation/references/shared/definition-of-done.md` | `.agents/skills/incremental-implementation/references/shared/definition-of-done.md` | `d1c75d2ae65d2c7a9cd01f93fa8de63e00e75f2fe5d08be224d576157054dcee` |
| `skills/security-and-hardening/SKILL.md` | `.agents/skills/security-and-hardening/SKILL.md` | `61eb8050566ffab5ab0f891c247cacae615f685b83f0d9e02283561761ea692b` |
| `skills/security-and-hardening/references/hardening-patterns.md` | `.agents/skills/security-and-hardening/references/hardening-patterns.md` | `873ee9a5a7471c09e828923975acb5f2acde3ccabbe53f6d68380e3f8c7508a5` |
| `skills/security-and-hardening/references/shared/security-checklist.md` | `.agents/skills/security-and-hardening/references/shared/security-checklist.md` | `594615c28ae13b90c53bf723aa5d43fd96dc2f0e707b3f56727dc91243a2815a` |
| `skills/test-driven-development/SKILL.md` | `.agents/skills/test-driven-development/SKILL.md` | `e091e4569a448c03bce50e2eef565f10c04a24d58392b454ae625804132f2ac0` |
| `skills/test-driven-development/references/shared/testing-patterns.md` | `.agents/skills/test-driven-development/references/shared/testing-patterns.md` | `8607fda9150f639eae3097d322399e08c5978cce56fe3a3c6291553cb89edf88` |

### Update procedure

1. Select a full 40-character commit SHA in `addyosmani/agent-skills` (never track a floating branch).
2. Stage only `LICENSE` and allowlisted regular Markdown files outside the repository; reject symlinks, absolute paths, `..`, and non-Markdown executables.
3. Review every changed line for conflicting instructions or expanded permissions before copying.
4. Recompute per-file and aggregate SHA-256 checksums, update this table and `.agents/skills/`, and verify byte-for-byte parity before review.
