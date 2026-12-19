import { RooqxError } from "../../foundation/errors";
import type { DatabaseTransaction } from "../database/transaction";
import type { DatabaseSchema } from "../database/schema";
import type { ValidatedVaultConfig } from "../../foundation/config";
import { useSecret, type SecretContext, type EncryptedValue, type VaultAuthority } from "./cipher";
import { generateUuidV7 } from "../database/uuid";
import { sameBinding, selectCredential, type MerchantBinding, type CredentialEvidence, type CredentialCandidate } from "./eligibility";

type Tx = DatabaseTransaction<DatabaseSchema>;
const deny = () => new RooqxError("UNSUPPORTED_CAPABILITY");

function accountQuery(tx: Tx, binding: MerchantBinding) {
  return tx.db.selectFrom("merchant_provider_accounts")
    .where("project_id", "=", binding.projectId).where("environment", "=", binding.environment)
    .where("id", "=", binding.accountId).where("provider", "=", binding.provider)
    .where("merchant_ref", "=", binding.merchantRef);
}
function versionQuery(tx: Tx, binding: MerchantBinding, purpose: string) {
  return tx.db.selectFrom("credential_versions").where("project_id", "=", binding.projectId)
    .where("environment", "=", binding.environment).where("account_id", "=", binding.accountId)
    .where("purpose", "=", purpose);
}
type Version = Pick<DatabaseSchema["credential_versions"], "version" | "source"> & {
  activated_at: Date | null; valid_until: Date | null; revoked_at: Date | null;
};
function candidate(binding: MerchantBinding, purpose: string, row: Version): CredentialCandidate {
  return {binding, purpose, version: row.version, source: row.source, activatedAt: row.activated_at,
    validUntil: row.valid_until, revokedAt: row.revoked_at};
}

/** Runtime metadata lookup for a previously authorized payment binding, never current routing preference. */
export async function resolveCredential(
  tx: Tx, binding: MerchantBinding, purpose: string, evidence: readonly CredentialEvidence[], requestedVersion?: number
): Promise<CredentialCandidate> {
  const account = await accountQuery(tx, binding).select(["verified_at", "disabled_at"]).executeTakeFirst();
  const now = await tx.readClockTimestamp();
  if (!account || account.disabled_at !== null || account.verified_at === null || !(account.verified_at <= now)) throw deny();
  const rows = await versionQuery(tx, binding, purpose)
    .select(["version", "source", "activated_at", "valid_until", "revoked_at"]).execute();
  return selectCredential(binding, purpose, rows.map(r => candidate(binding, purpose, r)), evidence, now, requestedVersion);
}

/**
 * Trusted evidence of an independently recorded, owner-authorized change.
 * The coordinator must provide non-restorable approval/revocation evidence, not a browser field
 * or a row read from the same restored database. No authority service ships in migration 001.
 */
export interface CredentialChange {
  evidence: CredentialEvidence;
  action: "stage" | "activate" | "revoke";
  auditRef: string;
}
function checkChange(binding: MerchantBinding, purpose: string, change: CredentialChange, action: CredentialChange["action"]) {
  const e = change.evidence;
  if (change.action !== action || !change.auditRef || !sameBinding(binding, e.binding) || purpose !== e.purpose ||
      !Number.isSafeInteger(e.version) || e.version <= 0 || e.version > 2147483647 ||
      e.status !== (action === "revoke" ? "revoked" : "verified")) throw deny();
  return e;
}
async function lockAccount(tx: Tx, binding: MerchantBinding) {
  const row = await accountQuery(tx, binding).select(["id", "verified_at", "disabled_at"]).forUpdate().executeTakeFirst();
  if (!row || row.verified_at === null || row.disabled_at !== null) throw deny();
}

/** Stages an environment credential version without storing any environment secret material. */
export async function stageEnvironmentCredential(tx: Tx, binding: MerchantBinding, purpose: string, change: CredentialChange): Promise<void> {
  const e = checkChange(binding, purpose, change, "stage");
  if (e.source !== "environment") throw deny();
  await lockAccount(tx, binding);
  const rows = await versionQuery(tx, binding, purpose).select("version").execute();
  if (rows.some(r => r.version >= e.version)) throw deny();
  await tx.db.insertInto("credential_versions").values({
    id: generateUuidV7(), project_id: binding.projectId, environment: binding.environment, account_id: binding.accountId,
    purpose, version: e.version, source: "environment", activated_at: null, valid_until: null, revoked_at: null
  }).execute();
}
function updateVersion(tx: Tx, binding: MerchantBinding, purpose: string, version: number) {
  return tx.db.updateTable("credential_versions").where("project_id", "=", binding.projectId)
    .where("environment", "=", binding.environment).where("account_id", "=", binding.accountId)
    .where("purpose", "=", purpose).where("version", "=", version);
}
function updateMirror(tx: Tx, binding: MerchantBinding, purpose: string, version: number) {
  return tx.db.updateTable("encrypted_secrets").where("project_id", "=", binding.projectId)
    .where("environment", "=", binding.environment).where("account_id", "=", binding.accountId)
    .where("purpose", "=", purpose).where("version", "=", version);
}
function identicalDate(a: Date | null, b: Date | null): boolean { return a?.getTime() === b?.getTime(); }
async function checkMirror(tx: Tx, binding: MerchantBinding, purpose: string, row: Version) {
  const mirror = await tx.db.selectFrom("encrypted_secrets").select(["state", "valid_until", "revoked_at"])
    .where("project_id", "=", binding.projectId).where("environment", "=", binding.environment)
    .where("account_id", "=", binding.accountId).where("purpose", "=", purpose).where("version", "=", row.version).executeTakeFirst();
  if (row.source === "environment") { if (mirror) throw deny(); return; }
  const state = row.revoked_at !== null ? "revoked" : row.activated_at === null ? "staged" : row.valid_until === null ? "current" : "retiring";
  if (!mirror || mirror.state !== state || !identicalDate(row.valid_until, mirror.valid_until) ||
      !identicalDate(row.revoked_at, mirror.revoked_at)) throw deny();
}

/** Atomically activates a staged version and ends or explicitly overlaps the previous current version. */
export async function activateCredential(
  tx: Tx, binding: MerchantBinding, purpose: string, change: CredentialChange, overlapUntil?: Date
): Promise<void> {
  const e = checkChange(binding, purpose, change, "activate");
  await lockAccount(tx, binding);
  const now = await tx.readClockTimestamp();
  if (overlapUntil !== undefined && !(overlapUntil > now)) throw deny();
  const rows = await versionQuery(tx, binding, purpose)
    .select(["version", "source", "activated_at", "valid_until", "revoked_at"]).execute();
  const staged = rows.find(r => r.version === e.version);
  if (!staged || staged.source !== e.source || staged.activated_at !== null || staged.revoked_at !== null ||
      staged.valid_until !== null || rows.some(r => r.version > e.version)) throw deny();
  const current = rows.filter(r => r.activated_at !== null && r.revoked_at === null && r.valid_until === null);
  if (current.length > 1) throw deny();
  await checkMirror(tx, binding, purpose, staged);
  for (const old of current) {
    await checkMirror(tx, binding, purpose, old);
    const until = overlapUntil ?? now;
    await updateVersion(tx, binding, purpose, old.version).set({valid_until: until}).execute();
    if (old.source === "vault") await updateMirror(tx, binding, purpose, old.version).set({state: "retiring", valid_until: until}).execute();
  }
  await updateVersion(tx, binding, purpose, staged.version).set({activated_at: now}).execute();
  if (staged.source === "vault") await updateMirror(tx, binding, purpose, staged.version).set({state: "current"}).execute();
}

/** Mirrors an independently recorded compromise revocation; overlap never overrides it. */
export async function revokeCredential(tx: Tx, binding: MerchantBinding, purpose: string, change: CredentialChange): Promise<void> {
  const e = checkChange(binding, purpose, change, "revoke");
  // Disabled accounts still need compromise revocation.
  const account = await accountQuery(tx, binding).select("id").forUpdate().executeTakeFirst();
  if (!account) throw deny();
  const row = await versionQuery(tx, binding, purpose).select(["version","source","activated_at","valid_until","revoked_at"])
    .where("version", "=", e.version).executeTakeFirst();
  if (!row || row.source !== e.source) throw deny();
  await checkMirror(tx, binding, purpose, row);
  if (row.revoked_at !== null) return;
  const now = await tx.readClockTimestamp();
  await updateVersion(tx, binding, purpose, e.version).set({revoked_at: now}).execute();
  if (row.source === "vault") await updateMirror(tx, binding, purpose, e.version).set({state: "revoked", revoked_at: now}).execute();
}

/** Registers a new verified merchant identity; never rewrites an existing merchant binding. */
export async function registerMerchant(
  tx: Tx,binding: MerchantBinding,proof: CredentialEvidence
): Promise<string> {
  if (!sameBinding(binding,proof.binding) || proof.status !== "verified") throw deny();
  const now = await tx.readClockTimestamp();
  await tx.db.insertInto("merchant_provider_accounts").values({
    id:binding.accountId,project_id:binding.projectId,environment:binding.environment,
    provider:binding.provider,merchant_ref:binding.merchantRef,verified_at:now,disabled_at:null
  }).onConflict(c=>c.doNothing()).execute();
  const row=await accountQuery(tx,binding).select(["id","verified_at","disabled_at"]).executeTakeFirst();
  if (!row || row.verified_at===null || row.disabled_at!==null) throw deny();
  return row.id;
}

/** Stages a previously sealed and authenticated vault credential under a verified account. */
export async function stageVaultCredential(
  tx: Tx, context: SecretContext, change: CredentialChange, value: EncryptedValue,
  config: ValidatedVaultConfig, salt: Buffer, authority: VaultAuthority
): Promise<void> {
  const e = checkChange(context, context.purpose, change, "stage");
  if (e.source !== "vault" || e.version !== context.credentialVersion ||
      authority.masterStatus(value.keyVersion) !== "active") throw deny();
  useSecret(config,salt,context,value,authority,()=>{});
  await lockAccount(tx,context);
  const rows = await versionQuery(tx,context,context.purpose).select("version").execute();
  if (rows.some(r=>r.version>=e.version)) throw deny();
  await tx.db.insertInto("credential_versions").values({
    id:generateUuidV7(),project_id:context.projectId,environment:context.environment,account_id:context.accountId,
    purpose:context.purpose,version:e.version,source:"vault",activated_at:null,valid_until:null,revoked_at:null
  }).execute();
  await tx.db.insertInto("encrypted_secrets").values({
    id:generateUuidV7(),project_id:context.projectId,environment:context.environment,account_id:context.accountId,
    purpose:context.purpose,secret_ref:context.secretId,version:e.version,key_version:value.keyVersion,
    nonce:value.nonce,ciphertext:value.ciphertext,tag:value.tag,hint:null,state:"staged",valid_until:null,revoked_at:null
  }).execute();
}
