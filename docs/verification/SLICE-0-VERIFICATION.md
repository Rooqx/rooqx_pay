# Slice 0 verification report

**Date:** 2026-12-16. This is a scaffold review checkpoint, not a production release.

## Archive and specification provenance

Legacy main HEAD: `abdd117ccab7c93002a82a81b6266f373671fff2` (23 original commits).
Both local `archive/nestjs-v0` and annotated `archive/nestjs-v0-snapshot` point to that commit. Main is a normal descendant; history has not been rewritten.

All eight source specifications were exported using Google Drive's native Markdown exporter, saved without alterations, matched the returned byte counts and compared byte-for-byte against the downloaded exports. ADR-001 §7 is the authoritative Slice 0–4 order. Because that document has no post-v1 table, ROADMAP.md explicitly attributes deferred items to PRD/RFC non-goals.

## Security scan

Gitleaks 8.24.3 scanned all 23 legacy commits and the clean working tree before any removal. Five historical and four current raw matches were found; review established these were synthetic unit-test fixtures (encryption test plaintexts, mock Paystack token and an invalid configuration example), not usable credentials. Exact historical fingerprints are documented in .gitleaksignore; no broad file or rule exclusion was added. All eight native spec exports independently scanned clean. No real API keys or secrets were found by these scans.

## Checks

Node 24.24.0, pnpm 11.25.0.

| Check | Result |
| --- | --- |
| pnpm install / pnpm install --frozen-lockfile | Pass; lockfile committed. Only esbuild's required install script approved, optional peer dependencies not auto-installed. |
| pnpm build | Pass, six workspace builds, including Next.js production build. |
| pnpm lint | Pass; ESLint, all workspace TypeScript checks and source architecture guardrails. |
| pnpm architecture | Pass, dependency-cruiser and source checks. Negative probes rejected upward imports, a circular dependency, dashboard non-types import, direct HTTP in transaction callback and out-of-bound settlement writer. |
| pnpm publint | Pass (strict) for all four publishable packages. |
| pnpm attw | Pass for all four packages under node16 profile (Node16 ESM/CJS and bundler resolution). Legacy node10 subpath resolution is outside supported Node >=22 and deliberately excluded. |
| ESM/CJS runtime export smoke | Pass; all seven core exports resolve, types are runtime-empty, stub factories throw before any IO. |
| CLI smoke | Pass; both entry points report version/help. Migration command exits nonzero without executing SQL, as migration 001 belongs to Slice 1. |
| Standalone smoke | Pass; /healthz HTTP 200; payment/admin routes HTTP 503. |
| Next.js playground smoke | Pass; production start on explicit loopback host and page HTTP 200. |
| pnpm test:integration | Blocked — Testcontainers cannot find a container runtime in this execution environment; real PostgreSQL 16 smoke test must run on a Docker-capable CI runner. |
| Docker image build | Not run; Docker is unavailable. |

Static import/AST checks are guardrails, not a proof of transaction safety or canonical lock order. Those invariants must be exercised on real Postgres in Slice 1. No financial logic, migration, provider call, real vault, or payment UI is implemented.

## Remote publication checkpoint

The original push attempt was rejected by the GitHub integration (403). After repository access was granted, the archive branch and annotated tag were published to GitHub. Both were independently verified **before** moving remote main:

- `refs/heads/archive/nestjs-v0` → `abdd117ccab7c93002a82a81b6266f373671fff2`
- `refs/tags/archive/nestjs-v0-snapshot` (annotated tag object) → `f7c41ace3c44f73d63a08d34db096a3eb3f3d5aa`
- `refs/tags/archive/nestjs-v0-snapshot^{}` (peeled commit) → `abdd117ccab7c93002a82a81b6266f373671fff2`

Remote main still pointed to the original legacy commit at that verification checkpoint. The documented history remains a normal descendant of that commit. No history rewrite or force-push is permitted. Server-enforced branch and tag protection remains a separate repository-owner setting.

The subsequent documentation-only reorganization preserved the eight source files byte-for-byte and updated their navigation links. The complete mandatory build, lint, architecture, publint and ATTW gates passed again.

## Source export checksums

```text
0ce769fdc3d459decc1bcd2a238354fa1b4490547904ae1e468bd38bd8b1107c  docs/PRD.md
1981ae22614153fe11a0cb5b5a731587709a6c03c7b931c7b6c6a2488ebffe2a  docs/rfc/RFC-001.md
05b5c736b2c5643d60b652e38810a53cc249e8925b45861aa8a603b0f83392b9  docs/rfc/RFC-002.md
194f44b7aff9457f73428f8ca27dc6524c75cdf685b645cc9acb4841359ba92f  docs/rfc/RFC-003.md
13fa16eebaa7580b5b05e1d0d39b3d92e6e20549be622d7049de20778e983a52  docs/rfc/RFC-004.md
bdfde2c6662137b6872b4d6d6cb0ecd570d22cb244dd4756ad5cebbbd2d713a9  docs/rfc/RFC-005.md
4ba153eef4a849bd928ae100414b49a05e37678267ba607798c7dc825c2d4076  docs/rfc/RFC-006.md
2753466e6657d739be4e0bc8891810d064b42a577c20c81184a68597f4805e85  docs/adr/ADR-001.md
```
