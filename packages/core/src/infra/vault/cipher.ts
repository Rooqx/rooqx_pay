import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { readSecretBytes, type ValidatedVaultConfig } from "../../foundation/config";
import { RooqxError } from "../../foundation/errors";
import type { MerchantBinding } from "./eligibility";

export type SecretPurpose = "api" | "signing" | "cancellation-token" | "checkout-redirect";
export interface SecretContext extends MerchantBinding {
  app: string;
  secretId: string;
  purpose: SecretPurpose;
  credentialVersion: number;
}
export interface EncryptedValue {
  keyVersion: number;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

/**
 * Independent operator-owned authority, not the restored payment database.
 * Reserve must durably burn the nonce under the effective key fingerprint before returning true,
 * across all environments, processes, retries, backups and versions; a failed write never frees it.
 * No production implementation is supplied by the frozen schema.
 */
export interface VaultAuthority {
  masterStatus(version: number): "active" | "retired" | "compromised" | "unknown";
  reserveNonce(keyFingerprint: string, nonce: Buffer): Promise<boolean>;
  allowsSecret(context: SecretContext): boolean;
}
function failure(): RooqxError<"UNSUPPORTED_CAPABILITY"> {
  return new RooqxError("UNSUPPORTED_CAPABILITY");
}
function frame(values: readonly string[]): Buffer {
  const parts: Buffer[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !value.length || value.length > 4096 || Buffer.from(value, "utf8").toString("utf8") !== value) throw failure();
    const bytes = Buffer.from(value, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    parts.push(length, bytes);
  }
  return Buffer.concat(parts);
}
function contextBytes(context: SecretContext, keyVersion: number): Buffer {
  if (!["api","signing","cancellation-token","checkout-redirect"].includes(context.purpose) ||
      !["test","live"].includes(context.environment) ||
      !["stripe","paystack","flutterwave"].includes(context.provider) ||
      !Number.isSafeInteger(context.credentialVersion) || context.credentialVersion <= 0 ||
      !Number.isSafeInteger(keyVersion) || keyVersion <= 0) throw failure();
  return frame(["rqxp-vault-aad-v1", context.app, context.projectId, context.environment, context.provider,
    context.merchantRef, context.accountId, context.secretId, context.purpose,
    String(context.credentialVersion), String(keyVersion)]);
}
function derive(config: ValidatedVaultConfig, salt: Buffer, purpose: SecretPurpose, version: number): Buffer {
  if (!config.enabled || salt.length < 16) throw failure();
  const entry = config.keys.find(k => k.version === version);
  if (!entry) throw failure();
  const master = readSecretBytes(entry.key);
  try {
    return Buffer.from(hkdfSync("sha256", master, salt, frame(["rqxp-vault-v1", purpose]), 32));
  } finally { master.fill(0); }
}

/**
 * Encrypts using the configured active master. Call outside a financial transaction;
 * nonce reservations must commit independently of the subsequent ciphertext write.
 */
export async function sealSecret(
  config: ValidatedVaultConfig, salt: Buffer, context: SecretContext,
  plaintext: Uint8Array, authority: VaultAuthority
): Promise<EncryptedValue> {
  if (!config.enabled) throw failure();
  const version = config.activeVersion;
  let key: Buffer | undefined;
  let clear: Buffer | undefined;
  try {
    clear = Buffer.from(plaintext);
    context = Object.freeze({...context});
    const aad = contextBytes(context, version);
    if (authority.masterStatus(version) !== "active" || authority.allowsSecret(context) !== true) throw failure();
    key = derive(config, salt, context.purpose, version);
    const fingerprint = createHash("sha256").update(key).digest("hex");
    const nonce = randomBytes(12);
    // Reserve before encryption, not only before persistence: a retry must not repeat key/nonce.
    if (await authority.reserveNonce(fingerprint, Buffer.from(nonce)) !== true ||
        authority.masterStatus(version) !== "active" || authority.allowsSecret(context) !== true) throw failure();
    const cipher = createCipheriv("aes-256-gcm", key, nonce, {authTagLength: 16});
    cipher.setAAD(aad);
    return {keyVersion: version, nonce, ciphertext: Buffer.concat([cipher.update(clear), cipher.final()]), tag: cipher.getAuthTag()};
  } catch {
    throw failure();
  } finally { key?.fill(0); clear?.fill(0); }
}

/**
 * Authenticates the entire ciphertext before handing bytes to a trusted synchronous server consumer.
 * The callback must consume immediately, not retain or log bytes. No plaintext return or raw cause.
 * Retired keys permit approved recovery; compromised or unknown versions never decrypt here.
 */
export function useSecret(
  config: ValidatedVaultConfig, salt: Buffer, context: SecretContext, value: EncryptedValue,
  authority: VaultAuthority, consume: (plaintext: Buffer) => void
): void {
  let key: Buffer | undefined, partial: Buffer | undefined, final: Buffer | undefined, clear: Buffer | undefined;
  try {
    const aad = contextBytes(context, value.keyVersion);
    const status = authority.masterStatus(value.keyVersion);
    if ((status !== "active" && status !== "retired") || authority.allowsSecret(context) !== true ||
        value.nonce.length !== 12 || value.tag.length !== 16) throw failure();
    key = derive(config, salt, context.purpose, value.keyVersion);
    const decipher = createDecipheriv("aes-256-gcm", key, value.nonce, {authTagLength: 16});
    decipher.setAAD(aad);
    decipher.setAuthTag(value.tag);
    partial = decipher.update(value.ciphertext);
    final = decipher.final();
    clear = Buffer.concat([partial, final]);
    consume(clear);
  } catch {
    throw failure();
  } finally { key?.fill(0); partial?.fill(0); final?.fill(0); clear?.fill(0); }
}

/**
 * Prepares one authenticated rewrap outside a database transaction. The caller owns the
 * compare-and-swap write and must discard the replacement on a lost race (nonce stays burned).
 */
export async function prepareRewrap(
  config: ValidatedVaultConfig, salt: Buffer, context: SecretContext, value: EncryptedValue, authority: VaultAuthority
): Promise<EncryptedValue | null> {
  if (!config.enabled) throw failure();
  let clear: Buffer | undefined;
  try {
    // A configured target is not necessarily the independently active master.
    // In particular an already-current envelope under a retired target is not
    // a verified no-op; do not decrypt simply to report it as current.
    if (authority.masterStatus(config.activeVersion) !== "active" ||
        authority.allowsSecret(context) !== true) throw failure();
    useSecret(config, salt, context, value, authority, bytes => {clear = Buffer.from(bytes);});
    if (authority.masterStatus(config.activeVersion) !== "active" ||
        authority.allowsSecret(context) !== true) throw failure();
    if (value.keyVersion === config.activeVersion) return null;
    if (!clear) throw failure();
    return await sealSecret(config, salt, context, clear, authority);
  } finally { clear?.fill(0); }
}
