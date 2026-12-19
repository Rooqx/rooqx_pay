import { RooqxError } from "../../foundation/errors";
import type { Environment, ProviderId } from "../../types";

export interface MerchantBinding {
  projectId: string;
  environment: Environment;
  accountId: string;
  provider: ProviderId;
  merchantRef: string;
}
export interface CredentialCandidate {
  binding: MerchantBinding;
  purpose: string;
  version: number;
  source: "environment" | "vault";
  activatedAt: Date | null;
  validUntil: Date | null;
  revokedAt: Date | null;
}
export interface CredentialEvidence {
  binding: MerchantBinding;
  purpose: string;
  version: number;
  source: "environment" | "vault";
  status: "verified" | "revoked" | "unknown";
}
/** Compares every trusted merchant binding field; provider metadata alone is not authority. */
export function sameBinding(a: MerchantBinding, b: MerchantBinding): boolean {
  return a.projectId === b.projectId && a.environment === b.environment &&
    a.accountId === b.accountId && a.provider === b.provider && a.merchantRef === b.merchantRef;
}

/**
 * Selects metadata only, never a secret. Evidence must be current, independently protected
 * and obtained by the authorized server path before selection. No evidence means no use.
 * An explicit version is required for overlap; never retry authentication with another version.
 */
export function selectCredential(
  binding: MerchantBinding, purpose: string, candidates: readonly CredentialCandidate[],
  evidence: readonly CredentialEvidence[], now: Date, requestedVersion?: number
): CredentialCandidate {
  const fail = () => new RooqxError("UNSUPPORTED_CAPABILITY");
  const timestamp = now.getTime();
  if (!Number.isFinite(timestamp)) throw fail();
  const scoped = candidates.filter(c => sameBinding(binding, c.binding) && c.purpose === purpose);
  const selected = scoped.filter(c => requestedVersion === undefined
    ? c.activatedAt !== null && c.validUntil === null && c.revokedAt === null
    : c.version === requestedVersion);
  if (selected.length !== 1) throw fail();
  const c = selected[0]!;
  if (!Number.isSafeInteger(c.version) || c.version <= 0 || c.revokedAt !== null ||
      c.activatedAt === null || !(c.activatedAt.getTime() <= timestamp) ||
      (c.validUntil !== null && !(timestamp < c.validUntil.getTime()))) throw fail();
  const proofs = evidence.filter(e => sameBinding(binding, e.binding) &&
    e.purpose === purpose && e.version === c.version && e.source === c.source);
  if (proofs.length !== 1 || proofs[0]?.status !== "verified") throw fail();
  return c;
}
