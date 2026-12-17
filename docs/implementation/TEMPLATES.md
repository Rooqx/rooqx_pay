# Implementation and review prompt templates

Reusable handoff contracts for [TRACKER.md](TRACKER.md). Replace `<placeholders>` per dispatch; do not execute later milestones prematurely.

## 1. Implementation template

- **Required inputs**:
  - Task ID & Group: `RQXP-<ID>` (Group `<NN>`), frozen `base` SHA `<SHA>`, dedicated branch/worktree `<branch>` (`<path>`), isolated DB/ports `<db/ports>`.
  - Dependencies: integrated Group `<NN-1>` commit `<SHA>` (and Slice `<S-1>` exit report if applicable).
  - Exclusive write scope: `<exact file paths/globs>`.
  - Exclusions: `main` checkout, `TRACKER.md`, unowned shared contracts/manifests/lockfiles/CI, `packages/cli/skill` (outside `4G`), production secrets, push/PR/merge.
  - Skills & specs: `[AGENTS.md]`, `[<primary skills> + V]`, `[<authoritative RFC/PRD/ECOMMERCE/OPERATIONS sections>]`.
  - Required cases: `<applicable subset of F*, T*, PRV*, ECO* for the assigned behavior + mandatory task checks>` (note deferred integrated evidence and its owning slice/gate separately).
- **Permitted actions**: Read specs/code; implement inside exclusive write scope; add tests matching the assigned behavior and mandatory task checks; run applicable build/lint/architecture/package/unit/contract/Docker PG16 checks on final `head` (use real PG16 for transaction claims and authorized sandbox for supported provider capabilities; never claim future integration tests passed or self-waive gates).
- **Output**: Actual `base` and `head` SHAs, changed paths, command results (`Pass`/`Fail`/`Blocked`/`Not run`), `F*`/`T*`/`PRV*`/`ECO*` evidence vs deferred slice/gate items, open risks/unowned edits needed, and handoff summary (without modifying `TRACKER.md`).
- **Stop condition**: Report any unowned file need or unresolved decision immediately, stop the dependent work, and continue safe independent work within your exclusive write scope; stop the whole task if a prerequisite (e.g., wrong branch, changed `head`, or unintegrated dependency) blocks everything. Commit locally on `<branch>` with verified `head` checks, and never self-approve, push without authorization, or start a different assignment.

## 2. Independent review template (read-only)

- **Required inputs**:
  - Task ID: `RQXP-<ID>`, exact `base` SHA `<SHA>`, exact `head` SHA `<SHA>`, branch `<branch>`, exclusive write scope `<paths>`, exclusions `<exclusions>`.
  - Skills & specs: `[AGENTS.md]`, `[rooqx-review (R) + code-review-and-quality (K) + domain skills]`, `[<authoritative specs>]`.
  - Required cases & worker handoff: `<F*, T*, PRV*, ECO*>`, `<handoff/verification report path>`.
- **Permitted actions**: Read-only inspection of `git diff <base>..<head>`, surrounding code, specs, and recorded command outputs; optional read-only verification commands (`git diff --check`, non-mutating test runs if needed). **No file writes, commits, merges, or pushes.**
- **Output**: Exact reviewed `base..head`, scope/allowlist verdict, **Confirmed Defects** (`Severity`, `File & Line`, `Failing Scenario`, `Impact`, `Minimum Correction`, `Required Regression Test`), **Open Questions**, **Unverified Gaps**, risks, and disposition (`Approved for integration` or `Changes requested`).
- **Stop condition**: Stop once disposition and evidence review are issued; do not apply fixes or modify `TRACKER.md`.

## 3. Targeted correction template

- **Required inputs**:
  - Task ID: `RQXP-<ID>`, current branch `<branch>`, prior `head` SHA `<old-head>` (base `<base>`), independent review findings `<defect IDs>`.
  - Exclusive write scope: `<exact files needed for the approved fixes>`, explicit exclusions (same as Implementation + no unrelated refactors).
  - Skills & specs: `[AGENTS.md]`, `[debugging-and-error-recovery (D) + <domain skills> + test-driven-development (T)]`, `[<cited specs>]`.
  - Required cases: `<regression tests named in review + existing suite>`.
- **Permitted actions**: Reproduce each confirmed defect with a failing test first where behavioral, apply the minimum correction inside exclusive write scope, re-run affected and full task checks on the new `head`.
- **Output**: Defect-by-defect resolution table (`old-head` -> `new-head`), updated test evidence, residual risks, and handoff for correction verification.
- **Stop condition**: Stop after committing the targeted fix and verifying on `new-head`; hand back for independent re-review. Do not self-approve or merge.

## 4. Correction verification template (read-only)

- **Required inputs**:
  - Task ID: `RQXP-<ID>`, `base` SHA `<base>`, prior reviewed `head` SHA `<old-head>`, updated `head` SHA `<new-head>`, original defect list `<defects>`, worker correction handoff.
  - Skills & specs: `[AGENTS.md]`, `[rooqx-review (R) + code-review-and-quality (K)]`, `[<cited specs>]`.
- **Permitted actions**: Read-only diff inspection (`<old-head>..<new-head>` and `<base>..<new-head>`), regression test inspection, and non-mutating check confirmation. **No edits, commits, or merges.**
- **Output**: Per-defect verification (`Resolved` / `Still open` / `Regressed`), confirmation of zero unintended side effects, updated unverified gaps, and final disposition (`Approved for integration` or `Changes requested`).
- **Stop condition**: Stop upon emitting final disposition; coordinator handles integration.

## 5. Slice exit template

- **Required inputs**:
  - Slice `<1..4>` (boundary task `RQXP-<1H|2I|3J|4K>`), integrated `base..head` range, integrated group commits, all prior task handoffs/reviews in the slice.
  - Exclusive write scope (for slice verification report author): `docs/verification/SLICE-<S>-VERIFICATION.md` + integration wiring paths explicitly assigned to the exit task.
  - Exclusions: altering `CONTROLS.md`/`PROVIDERS.md` baseline ratings, live prod credentials, skipping earlier slice regressions, push/publish/merge.
  - Skills & specs: `[AGENTS.md]`, `[rooqx-testing (Q) + rooqx-review (R) + <slice domain skills>]`, `[ROADMAP.md, ACCEPTANCE.md, PROVIDERS.md, CONTROLS.md, ECOMMERCE.md]`.
  - Required cases: `<slice T* + prior slice regressions + applicable PRV* + ECO*>`.
- **Permitted actions**: Run full clean-install build, lint, architecture, publint, ATTW, unit, offline contract, and Docker PG16 suites on the integrated revision; record dated slice verification report with commands, seeds, versions, pass/fail/blocked/not-run, waivers/deferrals, and open risks.
- **Output**: Dated `SLICE-<S>-VERIFICATION.md`, complete `F*`/`T*`/`PRV*`/`ECO*` status matrix, exact blockers, and independent reviewer sign-off request.
- **Stop condition**: Stop and hand off for independent slice review before any Group `<N+1>` task in the next slice is dispatched.

## 6. Release readiness template

- **Required inputs**:
  - Candidate release tag/commit `<SHA>`, integrated Slice 1–4 exit reports, [CONTROLS.md](../verification/CONTROLS.md), [PROVIDERS.md](../verification/PROVIDERS.md), [OPERATIONS.md](../OPERATIONS.md), [PRIVACY.md](../PRIVACY.md).
  - Scope: read-only readiness assessment (or authorized `RQXP-R1`/`R2`/`R3` artifact path only). **This assessment grants zero production, deployment, publication, push, or merge permissions.**
  - Skills: `[AGENTS.md]`, `[rooqx-review (R) + rooqx-security (H) + rooqx-financial-correctness (M) + rooqx-testing (Q)]`.
- **Permitted actions**: Verify `F01`–`F33`, `T01`–`T32`, `PRV-01S`–`PRV-19F`, `ECO-01`–`ECO-06` evidence completeness, packed-tarball install rehearsal (`F32`), runtime matrix (`F31`), restore/DR drill (`F30`), privacy/hold screens (`F24`), and unresolved critical defect count (`0` required).
- **Output**: Release readiness report (`Ready for maintainer decision` vs `Blocked`) citing exact evidence paths, SHA/versions, open waivers/expiry, and explicit statement that separate maintainer/operator authorization is required for any publication or live cutover.
- **Stop condition**: Stop on delivering the signed assessment; never publish packages, push tags, deploy, or enable live credentials.
