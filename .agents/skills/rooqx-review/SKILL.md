---
name: rooqx-review
description: Conducts fresh-context, read-only independent review of an exact base-to-head diff, surrounding context, authoritative Rooqx Pay specifications, and verification evidence. Use before integrating any task, closing a slice gate, or verifying targeted corrections.
---

# Rooqx Pay Independent Review

Deliver a strictly read-only, evidence-backed defect review against the authoritative Rooqx Pay contracts. No agent may approve its own changes.

## Inputs

- Exact `base` SHA, `head` SHA, branch/worktree, assigned task ID (`RQXP-*`), exclusive write scope, and exclusions
- Authoritative specs for the task (`PRD.md`, `ADR-001.md`, `RFC-001`–`RFC-006`, `ECOMMERCE.md`, `OPERATIONS.md`, `PRIVACY.md`, `CONTROLS.md`, `PROVIDERS.md`, `ACCEPTANCE.md`)
- Worker handoff summary, verification report, and executed command/test outputs
- Companion review checklist: [code-review-and-quality](../code-review-and-quality/SKILL.md)

## Procedure

1. **Verify scope and provenance first**:
   - Inspect `git diff --name-status <base>..<head>` and `git status`. Flag any file touched outside the exclusive write scope, any unrequested lockfile/manifest/CI edit, or any uncommitted/unverified claim.
   - Verify no placeholder, simulation, or doc edit is presented as financial or sandbox proof.
2. **Read surrounding code and specs, not only diff hunks**:
   - Check layer boundaries (`rooqx-architecture`), financial invariants and lock order (`rooqx-financial-correctness`), provider rules (`rooqx-provider-integration`), security/privacy boundaries (`rooqx-security`), and `F*`/`T*`/`PRV*`/`ECO*` test coverage (`rooqx-testing`).
3. **Audit verification evidence**:
   - Confirm required commands actually ran against the exact `<head>` revision after the final edit. Distinguish `Pass`, `Fail`, `Blocked`, and `Not run`.
4. **Classify findings cleanly**:
   - **Confirmed defects**: every item must include **Severity** (`Critical` / `High` / `Medium` / `Low`), **File & Line**, **Failing Scenario**, **Impact**, **Minimum Correction**, and **Required Regression Test**.
   - **Open questions**: ambiguities or unverified assumptions needing coordinator/author clarification (never mix guesses with confirmed defects).
   - **Unverified gaps**: checks that could not run (e.g., missing Docker or sandbox credentials) and what remains open before integration or slice exit.
5. **Emit clear disposition**: `Approved for integration` (zero blocking defects and all task-required checks passed) or `Changes requested` (list exact blocking defects).

## Failure cases

- Approving a diff without inspecting full surrounding functions, lock callers, or schema constraints.
- Editing files, running commits/merges/pushes, or waiving a financial/security gate during review.
- Mixing speculative suggestions into confirmed defects or accepting stale test runs from an earlier commit.

## Required evidence

- Exact reviewed `<base>..<head>` SHAs, inspected file list, diff check results, defect table (or explicit zero-defect confirmation), open questions, unverified gaps, and final disposition.

## When to pause

- The `<head>` commit or working tree does not match the handoff, diff access is incomplete, or a spec contradiction blocks judging correctness—stop and report the exact gap.
