import { RooqxError } from "../../foundation/errors";
import type { DatabaseTransaction } from "../database/transaction";
import type { DatabaseSchema } from "../database/schema";
import type { ValidatedVaultConfig } from "../../foundation/config";
import { sameBinding, type CredentialEvidence } from "./eligibility";
import { resolveCredential } from "./credentials";
import { useSecret, type EncryptedValue, type SecretContext, type VaultAuthority } from "./cipher";

type Tx = DatabaseTransaction<DatabaseSchema>;
const deny = () => new RooqxError("UNSUPPORTED_CAPABILITY");
function scopedSecret(tx: Tx, c: SecretContext) {
  return tx.db.selectFrom("encrypted_secrets").where("project_id", "=", c.projectId)
    .where("environment", "=", c.environment).where("account_id", "=", c.accountId)
    .where("purpose", "=", c.purpose).where("version", "=", c.credentialVersion)
    .where("secret_ref", "=", c.secretId);
}
function matchesProof(c: SecretContext, evidence: readonly CredentialEvidence[]) {
  const matches = evidence.filter(e => sameBinding(c, e.binding) && e.purpose === c.purpose &&
    e.version === c.credentialVersion && e.source === "vault");
  return matches.length === 1 && matches[0]?.status === "verified";
}

/**
 * Credential-worker-only lookup and authenticated use. The consumer must be a local,
 * synchronous trusted path; perform provider I/O only after the caller's transaction ends.
 */
export async function useStoredCredential(
  tx: Tx, config: ValidatedVaultConfig, salt: Buffer, c: SecretContext,
  evidence: readonly CredentialEvidence[], authority: VaultAuthority, consume: (bytes: Buffer) => void
): Promise<void> {
  if (!matchesProof(c,evidence)) throw deny();
  const selected = await resolveCredential(tx,c,c.purpose,evidence,c.credentialVersion);
  if (selected.source !== "vault") throw deny();
  const row = await scopedSecret(tx,c).select(["key_version","nonce","ciphertext","tag","state","valid_until","revoked_at"]).executeTakeFirst();
  if (!row || row.revoked_at !== null || row.state !== (selected.validUntil === null ? "current" : "retiring") ||
      row.valid_until?.getTime() !== selected.validUntil?.getTime()) throw deny();
  useSecret(config,salt,c,{keyVersion:row.key_version,nonce:row.nonce,ciphertext:row.ciphertext,tag:row.tag},authority,consume);
}

/**
 * Reads an encrypted rewrap candidate under the credential worker. The exact old tuple is
 * required for the subsequent CAS; no plaintext or master material is returned.
 */
export async function readRewrapCandidate(tx: Tx,c: SecretContext,evidence: readonly CredentialEvidence[]): Promise<EncryptedValue> {
  if (!matchesProof(c,evidence)) throw deny();
  const account = await tx.db.selectFrom("merchant_provider_accounts").select("id")
    .where("project_id","=",c.projectId).where("environment","=",c.environment).where("id","=",c.accountId)
    .where("provider","=",c.provider).where("merchant_ref","=",c.merchantRef).where("verified_at","is not",null)
    .where("disabled_at","is",null).executeTakeFirst();
  const version = await tx.db.selectFrom("credential_versions").select(["source","activated_at","valid_until","revoked_at"])
    .where("project_id","=",c.projectId).where("environment","=",c.environment).where("account_id","=",c.accountId)
    .where("purpose","=",c.purpose).where("version","=",c.credentialVersion).executeTakeFirst();
  const row = await scopedSecret(tx,c).select(["key_version","nonce","ciphertext","tag","state","valid_until","revoked_at"]).executeTakeFirst();
  if (!account || !version || version.source !== "vault" || version.revoked_at !== null || !row || row.revoked_at !== null ||
      row.state !== (version.activated_at === null ? "staged" : version.valid_until === null ? "current" : "retiring") ||
      row.valid_until?.getTime() !== version.valid_until?.getTime()) throw deny();
  return {keyVersion:row.key_version,nonce:row.nonce,ciphertext:row.ciphertext,tag:row.tag};
}

/**
 * Commits one prepared replacement if the exact encrypted tuple remains unchanged.
 * A stale worker returns false and must reload, not reuse its burned nonce.
 * Call only with fresh independent evidence and a replacement from prepareRewrap.
 */
export async function commitRewrap(
  tx: Tx,c: SecretContext,old: EncryptedValue,replacement: EncryptedValue,evidence: readonly CredentialEvidence[],authority: VaultAuthority,
  config: ValidatedVaultConfig,salt: Buffer
): Promise<boolean> {
  if (!matchesProof(c,evidence) || authority.allowsSecret(c) !== true || authority.masterStatus(replacement.keyVersion) !== "active" ||
      replacement.keyVersion === old.keyVersion || replacement.nonce.length !== 12 || replacement.tag.length !== 16) throw deny();
  const account = await tx.db.selectFrom("merchant_provider_accounts").select("id")
    .where("project_id","=",c.projectId).where("environment","=",c.environment).where("id","=",c.accountId)
    .where("provider","=",c.provider).where("merchant_ref","=",c.merchantRef).forUpdate().executeTakeFirst();
  if (!account) throw deny();
  const latest = await readRewrapCandidate(tx,c,evidence);
  if (latest.keyVersion !== old.keyVersion || !latest.nonce.equals(old.nonce) ||
      !latest.tag.equals(old.tag) || !latest.ciphertext.equals(old.ciphertext)) return false;
  // An authority change while awaiting the account lock or exact-row read must
  // not permit writing an envelope under a newly retired target. These checks
  // are defense in depth; the installed worker must also hold the independent
  // authority fence through transaction commit.
  if (authority.allowsSecret(c) !== true || authority.masterStatus(replacement.keyVersion) !== "active") throw deny();
  // Prove both envelopes authenticate and carry the same bytes before replacing durable data.
  useSecret(config,salt,c,latest,authority,original=>{
    useSecret(config,salt,c,replacement,authority,rewrapped=>{
      if (!original.equals(rewrapped)) throw deny();
    });
  });
  if (authority.allowsSecret(c) !== true || authority.masterStatus(replacement.keyVersion) !== "active") throw deny();
  const result = await tx.db.updateTable("encrypted_secrets").set({
    key_version:replacement.keyVersion,nonce:replacement.nonce,ciphertext:replacement.ciphertext,tag:replacement.tag
  }).where("project_id","=",c.projectId).where("environment","=",c.environment).where("account_id","=",c.accountId)
    .where("purpose","=",c.purpose).where("version","=",c.credentialVersion).where("secret_ref","=",c.secretId)
    .where("key_version","=",old.keyVersion).where("nonce","=",old.nonce).where("ciphertext","=",old.ciphertext)
    .where("tag","=",old.tag).where("revoked_at","is",null).executeTakeFirst();
  // A rejection after the awaited write must abort the caller-owned transaction,
  // never turn a rolled-back row into a completed rotation.
  if (authority.allowsSecret(c) !== true || authority.masterStatus(replacement.keyVersion) !== "active") throw deny();
  return result.numUpdatedRows === 1n;
}
