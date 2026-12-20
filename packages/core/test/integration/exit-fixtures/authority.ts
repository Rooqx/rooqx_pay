import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SecretContext, VaultAuthority } from "../../../src/infra/vault/cipher";

type Status = ReturnType<VaultAuthority["masterStatus"]>;
const identity = (context: SecretContext) => createHash("sha256").update(JSON.stringify([
  context.app, context.projectId, context.environment, context.provider, context.merchantRef,
  context.accountId, context.secretId, context.purpose, context.credentialVersion
])).digest("hex");

/**
 * Test-only independent filesystem authority. Its private directory is never in the payment backup.
 * Exclusive durable markers survive worker death, new authority objects and payment restoration.
 * This fixture is not a supported production store or a substitute for deployment review.
 */
export class SurvivingAuthority implements VaultAuthority {
  private readonly directory: string;
  constructor(directory: string) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  private burn(name: string): boolean {
    let fd: number;
    try { fd = openSync(join(this.directory, name), "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try { writeFileSync(fd, "durable\n"); fsyncSync(fd); } finally { closeSync(fd); }
    const directory = openSync(this.directory, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return true;
  }
  /** Stages a known test key. Compromise markers always take precedence. */
  stageMaster(version: number): void { this.burn(`master-${version}-active`); }
  /** Persists revocation independently before changing the payment database mirror. */
  compromiseMaster(version: number): void { this.burn(`master-${version}-compromised`); }
  /** Retains explicitly approved historical decryption without permitting new writes. */
  retireMaster(version: number): void { this.burn(`master-${version}-retired`); }
  /** Establishes a trusted synthetic credential binding outside restored state. */
  approve(context: SecretContext): void { this.burn(`secret-${identity(context)}-approved`); }
  /** Revokes the exact credential version; no future approval marker can override it. */
  revoke(context: SecretContext): void { this.burn(`secret-${identity(context)}-revoked`); }
  private available(): void { readFileSync(join(this.directory, "ready")); }
  /** Must be called after provisioning the independent fixture, never inferred from a restored row. */
  ready(): void { this.burn("ready"); }
  masterStatus(version: number): Status {
    try {
      this.available();
      for (const status of ["compromised", "retired", "active"] as const) {
        if (existsSync(join(this.directory, `master-${version}-${status}`))) return status;
      }
    } catch { /* Missing/unreadable authority cannot authorize a key. */ }
    return "unknown";
  }
  allowsSecret(context: SecretContext): boolean {
    try {
      this.available();
      return existsSync(join(this.directory, `secret-${identity(context)}-approved`)) &&
        !existsSync(join(this.directory, `secret-${identity(context)}-revoked`));
    } catch { return false; }
  }
  async reserveNonce(fingerprint: string, nonce: Buffer): Promise<boolean> {
    this.available();
    if (!/^[a-f0-9]{64}$/.test(fingerprint) || nonce.length !== 12) throw new Error("Invalid synthetic reservation");
    return this.burn(`nonce-${fingerprint}-${nonce.toString("hex")}`);
  }
}
