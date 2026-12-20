import { fork } from "node:child_process";
import { once } from "node:events";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig, parseEncryptionKeys } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { prepareRewrap, sealSecret, useSecret, type SecretContext } from "../../src/infra/vault/cipher";
import { activateCredential, registerMerchant, revokeCredential, stageVaultCredential, type CredentialChange } from "../../src/infra/vault/credentials";
import type { CredentialEvidence } from "../../src/infra/vault/eligibility";
import { commitRewrap, readRewrapCandidate, useStoredCredential } from "../../src/infra/vault/storage";
import { install, provision, roles } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";
import { SurvivingAuthority } from "./exit-fixtures/authority";

const schema = "vault_exit";
const salt = Buffer.alloc(32, 3);
const key = (n: number) => Buffer.alloc(32, n).toString("base64");
const oldConfig = parseEncryptionKeys({ ENCRYPTION_KEY: key(1) });
const config = parseEncryptionKeys({ ENCRYPTION_KEYS: `2:${key(2)},1:${key(1)}` });
const newest = parseEncryptionKeys({ ENCRYPTION_KEYS: `3:${key(3)},2:${key(2)},1:${key(1)}` });
const harnesses: PostgresHarness[] = [];
const pools: Pool[] = [];
const clients: DatabaseClient<DatabaseSchema>[] = [];
let directory: string;
let source: PostgresHarness;
let sourceDb: DatabaseClient<DatabaseSchema>;
let projectId: string;
type Db = DatabaseClient<DatabaseSchema>;
type Tx = DatabaseTransaction<DatabaseSchema>;
async function worker(h: PostgresHarness): Promise<Db> {
  const pool = new Pool({ connectionString: h.databaseUrl, options: `-c role=${roles.credentialWorker}`, max: 2 });
  pools.push(pool);
  expect((await pool.query("SELECT current_user AS role")).rows[0].role).toBe(roles.credentialWorker);
  const db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({ environment: "test", deployment: "local", database: pool, schema }));
  clients.push(db);
  return db;
}
async function committed<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}
const evidence = (context: SecretContext): CredentialEvidence => ({ binding: context, purpose: context.purpose, version: context.credentialVersion, source: "vault", status: "verified" });
const change = (context: SecretContext, action: CredentialChange["action"]): CredentialChange => ({
  evidence: { ...evidence(context), status: action === "revoke" ? "revoked" : "verified" }, action, auditRef: "synthetic-independent-audit"
});
async function inventory(h: PostgresHarness) {
  return (await h.client.query<{ key_version: number; count: string }>(`SELECT key_version,count(*)::text FROM ${schema}.encrypted_secrets GROUP BY key_version ORDER BY key_version`)).rows;
}

/** A consistent logical backup of this fixture's populated application tables, encrypted at rest. */
async function backup(h: PostgresHarness, path: string, backupKey: Buffer) {
  const data: Record<string, unknown[]> = {};
  await h.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    for (const table of ["projects", "merchant_provider_accounts", "credential_versions", "encrypted_secrets"]) {
      data[table] = (await h.client.query(`SELECT to_jsonb(t) AS row FROM ${schema}.${table} t ORDER BY id`)).rows.map(r => r.row);
    }
  } finally { await h.client.query("ROLLBACK"); }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", backupKey, nonce);
  cipher.setAAD(Buffer.from("rqxp-synthetic-vault-backup-v1"));
  const payload = Buffer.from(JSON.stringify(data));
  try {
    const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
    await writeFile(path, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]), { mode: 0o600 });
  } finally { payload.fill(0); }
}
/** Restores encrypted rows through real SQL without disabling any constraint, trigger or grant. */
async function restore(h: PostgresHarness, path: string, backupKey: Buffer) {
  const bytes = await readFile(path);
  const decipher = createDecipheriv("aes-256-gcm", backupKey, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from("rqxp-synthetic-vault-backup-v1"));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const clear = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
  try {
    const tables = JSON.parse(clear.toString()) as Record<string, unknown[]>;
    await h.client.query("BEGIN");
    try {
      await h.client.query(`DELETE FROM ${schema}.projects`);
      for (const table of ["projects", "merchant_provider_accounts", "credential_versions", "encrypted_secrets"]) {
        await h.client.query(`INSERT INTO ${schema}.${table} SELECT * FROM jsonb_populate_recordset(NULL::${schema}.${table},$1::jsonb)`, [JSON.stringify(tables[table])]);
      }
      await h.client.query("COMMIT");
    } catch (error) { await h.client.query("ROLLBACK"); throw error; }
  } finally { clear.fill(0); }
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "rqxp-vault-exit-"));
  source = await startPostgres(); harnesses.push(source);
  await provision(source); await install(source, schema);
  projectId = (await source.client.query<{ id: string }>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  sourceDb = await worker(source);
});
afterAll(async () => {
  try { await Promise.all(clients.map(c => c.close())); }
  finally {
    try { await Promise.all(pools.map(p => p.end())); }
    finally { try { for (const h of harnesses.reverse()) await h.stop(); } finally { if (directory) await rm(directory, { recursive: true, force: true }); } }
  }
});

test("T08: interrupted multi-row rotation, encrypted backup restore and independently surviving revocations", async () => {
  const authorityDirectory = join(directory, "independent-authority");
  let authority = new SurvivingAuthority(authorityDirectory);
  authority.stageMaster(1); authority.stageMaster(2); authority.stageMaster(3); authority.ready();
  const contexts: SecretContext[] = [];
  for (let n = 0; n < 4; n++) {
    const c: SecretContext = { projectId, environment: "test", accountId: id(), provider: "stripe",
      merchantRef: `synthetic-merchant-${n}`, app: "synthetic-app", purpose: "api", secretId: id(), credentialVersion: 1 };
    contexts.push(c); authority.approve(c);
    await committed(sourceDb, tx => registerMerchant(tx, c, evidence(c)));
    const value = await sealSecret(n === 3 ? config : oldConfig, salt, c, Buffer.from(`synthetic-secret-${n}`), authority);
    await committed(sourceDb, tx => stageVaultCredential(tx, c, change(c, "stage"), value, n === 3 ? config : oldConfig, salt, authority));
    await committed(sourceDb, tx => activateCredential(tx, c, "api", change(c, "activate")));
  }
  const [first, pending, credentialRevoked, masterRevoked] = contexts as [SecretContext, SecretContext, SecretContext, SecretContext];
  const backupKey = randomBytes(32); // Independent recovery key, absent from both database and backup.
  const path = join(directory, "prior-vault-backup.enc");
  await backup(source, path, backupKey);
  const backupHash = createHash("sha256").update(await readFile(path)).digest("hex");
  expect((await readFile(path)).includes(Buffer.from("synthetic-secret"))).toBe(false);
  expect(await inventory(source)).toEqual([{ key_version: 1, count: "3" }, { key_version: 2, count: "1" }]);

  const child = fork(fileURLToPath(new URL("./exit-fixtures/rotation-worker.ts", import.meta.url)), [], {
    execArgv: ["--import", fileURLToPath(new URL("./exit-fixtures/loader.mjs", import.meta.url))], stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  let diagnostic = "";
  child.stderr?.on("data", chunk => { diagnostic += String(chunk); });
  try {
    const reached = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Rotation worker boundary timed out")), 10_000);
      child.once("message", message => { clearTimeout(timer); resolve(message); });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(`Rotation exited before boundary: ${diagnostic}`)); });
    });
    child.send({ databaseUrl: source.databaseUrl, role: roles.credentialWorker, schema, directory: authorityDirectory, context: first, evidence: evidence(first) });
    expect(await reached).toEqual({ boundary: "oneRowCommitted" });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); child.kill("SIGKILL"); expect(await exited).toEqual([null, "SIGKILL"]);
    }
  }
  expect(await inventory(source)).toEqual([{ key_version: 1, count: "2" }, { key_version: 2, count: "2" }]);
  const read = (db: Db, c: SecretContext) => committed(db, tx => readRewrapCandidate(tx, c, [evidence(c)]));
  const use = (db: Db, c: SecretContext, a = authority) => committed(db, tx => useStoredCredential(tx, newest, salt, c, [evidence(c)], a, bytes => expect(bytes.toString()).toBe(`synthetic-secret-${contexts.indexOf(c)}`)));
  // Resume by inventory, not an in-memory cursor. Already-current rows verify without another write.
  expect(await prepareRewrap(config, salt, first, await read(sourceDb, first), authority)).toBeNull();
  const old = await read(sourceDb, pending);
  const replacement = (await prepareRewrap(config, salt, pending, old, authority))!;
  expect(await committed(sourceDb, tx => commitRewrap(tx, pending, old, replacement, [evidence(pending)], authority, config, salt))).toBe(true);
  expect(await committed(sourceDb, tx => commitRewrap(tx, pending, old, replacement, [evidence(pending)], authority, config, salt))).toBe(false);
  for (const c of contexts) await use(sourceDb, c);

  // These decisions occur AFTER the backup. Persist independent revocation before the local mirror.
  authority.revoke(credentialRevoked);
  await committed(sourceDb, tx => revokeCredential(tx, credentialRevoked, "api", change(credentialRevoked, "revoke")));
  authority.compromiseMaster(2);
  authority.retireMaster(1);
  authority = new SurvivingAuthority(authorityDirectory);
  authority.stageMaster(2); authority.approve(credentialRevoked);
  expect(authority.masterStatus(2)).toBe("compromised");
  expect(authority.masterStatus(1)).toBe("retired");
  expect(authority.allowsSecret(credentialRevoked)).toBe(false);
  const reservationsBefore = (await readdir(authorityDirectory)).filter(n => n.startsWith("nonce-")).sort();

  const restored = await startPostgres(); harnesses.push(restored);
  await provision(restored); await install(restored, schema);
  await restore(restored, path, backupKey); backupKey.fill(0);
  const restoredDb = await worker(restored);
  expect(await inventory(restored)).toEqual([{ key_version: 1, count: "3" }, { key_version: 2, count: "1" }]);
  // Backup metadata incorrectly says this credential is current. Independent authority still denies it.
  expect((await restored.client.query(`SELECT revoked_at FROM ${schema}.credential_versions WHERE account_id=$1`, [credentialRevoked.accountId])).rows[0].revoked_at).toBeNull();
  await expect(use(restoredDb, credentialRevoked)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  await expect(use(restoredDb, masterRevoked)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  await expect(prepareRewrap(newest, salt, masterRevoked, await read(restoredDb, masterRevoked), authority)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  for (const c of [first, pending]) await use(restoredDb, c);
  const restoredValue = await read(restoredDb, first);
  for (const changed of [
    { ...first, app: "other" }, { ...first, projectId: id() }, { ...first, environment: "live" as const },
    { ...first, provider: "paystack" as const }, { ...first, merchantRef: "other" }, { ...first, accountId: id() },
    { ...first, secretId: id() }, { ...first, purpose: "signing" as const }, { ...first, credentialVersion: 2 }
  ]) {
    // Permit the altered context in the synthetic authority to isolate authenticated-context checks.
    authority.approve(changed);
    let delivered = false;
    expect(() => useSecret(newest, salt, changed, restoredValue, authority, () => { delivered = true; })).toThrow();
    expect(delivered).toBe(false);
  }
  expect(() => useSecret(newest, salt, first, { ...restoredValue, keyVersion: 3 }, authority, () => {})).toThrow();
  const noHistoricalKey = parseEncryptionKeys({ ENCRYPTION_KEYS: `3:${key(3)}` });
  expect(() => useSecret(noHistoricalKey, salt, first, restoredValue, authority, () => {})).toThrow();
  for (const c of [first, pending]) {
    const value = await read(restoredDb, c);
    const fresh = (await prepareRewrap(newest, salt, c, value, authority))!;
    expect(await committed(restoredDb, tx => commitRewrap(tx, c, value, fresh, [evidence(c)], authority, newest, salt))).toBe(true);
    await use(restoredDb, c);
  }
  // Burned reservations from the interrupted generation still exist after database restore.
  const reservationsAfter = (await readdir(authorityDirectory)).filter(n => n.startsWith("nonce-")).sort();
  expect(reservationsBefore.every(n => reservationsAfter.includes(n))).toBe(true);
  const unavailable = join(directory, "authority-offline");
  await rename(authorityDirectory, unavailable);
  try {
    expect(authority.masterStatus(1)).toBe("unknown");
    await expect(use(restoredDb, first)).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  } finally { await rename(unavailable, authorityDirectory); }
  console.info(JSON.stringify({ scenario: "T08", signal: "SIGKILL", backup: "encrypted-vault-logical", backupHash,
    restoredInventory: await inventory(restored), independentRevocations: ["credential", "master"], nonceReservationsRetained: reservationsBefore.length }));
});

test("T08: independent nonce burns survive authority recreation and uncertain caller interruption", async () => {
  const path = join(directory, "nonce-authority");
  const a = new SurvivingAuthority(path); a.ready();
  const fingerprint = "a".repeat(64), nonce = Buffer.alloc(12, 4);
  expect(await a.reserveNonce(fingerprint, nonce)).toBe(true);
  // Discard the successful reservation as though its acknowledgement vanished.
  const b = new SurvivingAuthority(path);
  expect(await b.reserveNonce(fingerprint, nonce)).toBe(false);
  expect(await b.reserveNonce("b".repeat(64), nonce)).toBe(true);
  const results = await Promise.all([a.reserveNonce(fingerprint, Buffer.alloc(12, 5)), b.reserveNonce(fingerprint, Buffer.alloc(12, 5))]);
  expect(results.sort()).toEqual([false, true]);
});
