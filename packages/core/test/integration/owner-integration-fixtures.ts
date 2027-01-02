import { Pool, type Client, type PoolClient } from "pg";
import { expect } from "vitest";
import { installationMigrations } from "../../src/infra/database/migrations/004_privacy_storage";
import { installationMigrations as throughV7 } from "../../src/infra/database/migrations/007_plan_bindings";
import { installationMigrations as throughV6 } from "../../src/infra/database/migrations/006_plan_preparations";
import { installationMigrations as throughV5 } from "../../src/infra/database/migrations/005_trial_conversion_authority";
import { createInitialMigration } from "../../src/infra/database/migrations/001_init";
import { createMigrationAuthority, runMigrations } from "../../src/infra/database/migrations/runner";
import type { InstallationRoles } from "../../src/infra/database/migrations/grants";
import { validateInstallationRoles } from "../../src/infra/database/migrations/grants";
import { validateDatabaseSchema } from "../../src/foundation/config";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import type { PostgresHarness } from "./postgres";

export const roles: InstallationRoles = {owner: "init_owner", runtime: "init_runtime", credentialWorker: "init_vault", reporting: "init_report", cleanup: "init_cleanup", reportingEnvironment: "test"};
export type Row = Record<string, unknown>;
export type SqlClient = Pick<Client | PoolClient, "query">;

/** Uses only isolated container roles; no passwords, memberships or role DDL leave this harness. */
export async function provision(h: PostgresHarness): Promise<void> {
  const mapping = validateInstallationRoles(roles);
  for (const name of [mapping.owner, mapping.runtime, mapping.credentialWorker, mapping.reporting, mapping.cleanup]) {
    await h.client.query(`CREATE ROLE "${name}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  }
  const result = await h.client.query<{db: string}>("SELECT current_database() AS db");
  const db = result.rows[0]!.db.replaceAll('"', '""');
  await h.client.query(`GRANT CREATE ON DATABASE "${db}" TO "${roles.owner}"`);
}

/** The pool starts every backend as the real restricted owner before the unmodified runner uses it. */
export function ownerPool(h: PostgresHarness): Pool {
  return new Pool({connectionString: h.databaseUrl, max: 1, options: `-c role=${roles.owner}`});
}

/** Installs actual current migration sequence and closes both the authority and externally owned pool on every path. */
export async function install(h: PostgresHarness, schema = "rooqx_pay", initialOnly=false): Promise<void> {
  const pool = ownerPool(h);
  const authority = createMigrationAuthority({pool, schema, expectedOwner: roles.owner});
  try {
    const result = await runMigrations({authority, migrations: initialOnly?[createInitialMigration(roles)]:installationMigrations(roles)});
    expect(result.status).toBe("applied");
  } finally {
    await authority.close();
    await pool.end();
  }
}

/** Stage 1 explicit v5 install; historical fixtures retain their v4 defaults. */
export async function installConversionSchema(h: PostgresHarness, schema: string): Promise<void> {
  const pool = ownerPool(h);
  const authority = createMigrationAuthority({pool, schema, expectedOwner: roles.owner});
  try {
    expect(await runMigrations({authority, migrations: throughV5(roles)})).toMatchObject({status:"applied"});
  } finally {
    await authority.close();
    await pool.end();
  }
}

/** B1 tests use v7; historical preparation and reservation fixtures remain v6. */
export async function installBindingSchema(h:PostgresHarness,schema:string):Promise<void> {
  const pool=ownerPool(h), authority=createMigrationAuthority({pool,schema,expectedOwner:roles.owner});
  try {expect(await runMigrations({authority,migrations:throughV7(roles)})).toMatchObject({status:"applied"});}
  finally {await authority.close();await pool.end();}
}

/** Executes synthetic SQL under a verified effective role and always resets the session afterward. */
export async function asRole<T>(h: PostgresHarness, role: string, fn: (c: Client) => Promise<T>): Promise<T> {
  if (![roles.owner, roles.runtime, roles.credentialWorker, roles.reporting, roles.cleanup].includes(role)) throw new Error("Unknown fixture role");
  const c = await h.connect();
  try {
    await c.query(`SET ROLE "${role}"`);
    expect((await c.query<{name: string}>("SELECT current_user AS name")).rows[0]!.name).toBe(role);
    return await fn(c);
  } finally {
    await c.query("ROLLBACK");
    await c.query("RESET ROLE");
    await h.close(c);
  }
}

/** Inserts synthetic rows using bound values; identifiers are restricted to fixture-owned SQL names. */
export async function insert(c: SqlClient, schema: string, table: string, row: Row): Promise<void> {
  validateDatabaseSchema(schema);
  const cols = Object.keys(row);
  if (![table, ...cols].every(s => /^[a-z][a-z0-9_]*$/.test(s))) throw new Error("Invalid fixture identifier");
  await c.query(`INSERT INTO "${schema}"."${table}" (${cols.map(s => `"${s}"`).join(", ")}) VALUES (${cols.map((_, i) => `$${i+1}`).join(", ")})`, Object.values(row));
}

/** A full valid financial graph, two customers/accounts, and opaque IDs that remain distinct above 2^53. */
export function financialGraph(project: string, environment: "test" | "live" = "test", operationalExpiresAt?: Date) {
  const id = generateUuidV7;
  const customer = id(), otherCustomer = id(), account = id(), otherAccount = id();
  const order = id(), revision = id(), session = id(), subscription = id(), plan = id(), occurrence = id();
  const attempt = id(), payment = id(), receipt = id(), refund = id(), bucket = id(), adjustment = id();
  const prefix = id();
  const now = new Date("2026-01-01T00:00:00Z"), later = new Date("2027-01-01T00:00:00Z");
  // Historical monetary dates stay fixed; privacy scenarios opt into a DB-clock-based
  // operational deadline so unrelated token/session expiry cannot change cleanup order.
  const operationalExpiry=operationalExpiresAt??later;
  const scope = {project_id: project, environment};
  const scoped = (row: Row): Row => ({id: id(), ...scope, ...row});
  const rows: [string, Row][] = [
    ["customers", scoped({id: otherCustomer, external_id: `${prefix}-other`})],
    ["merchant_provider_accounts", scoped({id: otherAccount, provider: "stripe", merchant_ref: `${prefix}-other`})],
    ["customers", scoped({id: customer, external_id: prefix, contact_ciphertext: Buffer.from("synthetic")})],
    ["merchant_provider_accounts", scoped({id: account, provider: "stripe", merchant_ref: prefix})],
    ["credential_versions", scoped({account_id: account, purpose: "api", version: 1, source: "vault"})],
    ["encrypted_secrets", scoped({account_id: account, purpose: "api", version: 1, secret_ref: id(), key_version: 1, nonce: Buffer.from(id().replaceAll("-", "").slice(0,24), "hex"), ciphertext: Buffer.from("synthetic"), tag: Buffer.alloc(16), state: "current"})],
    ["customer_provider_links", scoped({customer_id: customer, account_id: account, remote_id: "9007199254740993"})],
    ["provider_plans", scoped({id: plan, account_id: account, amount_minor: "9007199254740993", currency: "USD", plan_key: prefix, revision: 1, billing_interval: "month", features: "[]", provider_plan_id: prefix, terms_hash: "synthetic"})],
    ["idempotency_keys", scoped({owner_scope: prefix, operation_kind: "checkout", business_key: prefix, hash_version: 1, request_hash: "synthetic", state: "claimed"})],
    ["orders", scoped({id: order, customer_id: customer, external_ref: prefix})],
    ["order_revisions", scoped({id: revision, customer_id: customer, order_id: order, amount_minor: "9007199254740993", currency: "USD", revision: 1, mode: "payment", terms: "{}", terms_hash: "synthetic"})],
    ["checkout_sessions", scoped({id: session, customer_id: customer, order_id: order, revision_id: revision, expires_at: operationalExpiry, state: "open"})],
    ["checkout_tokens", scoped({session_id: session, token_hash: Buffer.from(prefix), expires_at: operationalExpiry})],
    ["subscriptions", scoped({id: subscription, customer_id: customer, account_id: account, plan_key: prefix, plan_revision_id: plan, remote_id: null, auto_renew: true, state: "active"})],
    ["trial_claims", scoped({customer_id: customer, plan_key: prefix, subscription_id: subscription})],
    ["billing_occurrences", scoped({id: occurrence, customer_id: customer, order_id: order, revision_id: revision, account_id: account, subscription_id: subscription, plan_key: prefix, plan_revision_id: plan, invoice_ref: prefix, period_start: now, period_end: later, collection_state: "paid"})],
    ["provider_transactions", scoped({id: attempt, customer_id: customer, order_id: order, revision_id: revision, account_id: account, session_id: session, occurrence_id: occurrence, plan_key: prefix, plan_revision_id: plan, reference: prefix, request_hash: "synthetic", state: "prepared"})],
    ["payments", scoped({id: payment, customer_id: customer, order_id: order, revision_id: revision, account_id: account, attempt_id: attempt, amount_minor: "9007199254740993", currency: "USD", refund_status: "none", dispute_status: "none", status: "pending"})],
    ["purchase_receipts", scoped({id: receipt, customer_id: customer, order_id: order, payment_id: payment, issued_at: now})],
    ["entitlement_grants", scoped({customer_id: customer, receipt_id: receipt, payment_id: payment, feature_key: prefix, valid_from: now})],
    ["refunds", scoped({id: refund, customer_id: customer, account_id: account, payment_id: payment, amount_minor: "1", currency: "USD", business_key: prefix, provider_ref: prefix, reverse_units: true, status: "pending"})],
    ["adjustment_cases", scoped({id: adjustment, customer_id: customer, account_id: account, payment_id: payment, case_ref: prefix, kind: "dispute", amount_minor: "1", currency: "USD", state: "open", assigned_to: "synthetic", deadline: later})],
    ["payment_events", scoped({customer_id: customer, account_id: account, payment_id: payment, refund_id: refund, case_id: adjustment, fact_key: prefix, kind: "observed", source: "synthetic", correlation_id: id(), observed_at: now, facts: "{}"})],
    ["subscription_events", scoped({customer_id: customer, subscription_id: subscription, fact_key: prefix, kind: "observed", source: "synthetic", correlation_id: id(), observed_at: now, facts: "{}"})],
    ["credit_buckets", scoped({id: bucket, customer_id: customer, receipt_id: receipt, payment_id: payment, original_units: "100", remaining_units: "100"})],
    ["credit_ledger_entries", scoped({customer_id: customer, bucket_id: bucket, group_id: id(), sequence_no: "1", effective_at: now, delta: "100", reason_code: "synthetic", kind: "grant"})],
    ["refund_assessments", scoped({customer_id: customer, refund_id: refund, payment_id: payment, bucket_id: bucket, target_increment: "0", removed: "0", spent: "0", expired: "0"})],
    ["webhook_events", scoped({account_id: account, kind: "observed", payload_digest: "synthetic", envelope: "{}", state: "pending"})],
    ["hook_deliveries", scoped({event_key: prefix, destination: "synthetic", delivery_key: id(), receipt_id: receipt, envelope: "{}", state: "pending"})],
    ["job_leases", scoped({job_key: prefix})],
    ["recovery_cursors", scoped({account_id: account, stream: prefix})],
    ["admin_sessions", scoped({session_digest: Buffer.from(prefix), authenticated_at: now, expires_at: operationalExpiry})],
    ["login_attempts", scoped({action: "login", ip_hash: Buffer.from(prefix)})],
    ["audit_logs", scoped({action: "synthetic", actor_ref: "synthetic", correlation_id: id(), outcome: "recorded"})]
  ];
  return {rows, customer, otherCustomer, account, otherAccount, order, revision, session, subscription, plan, occurrence, attempt, payment, receipt, refund, bucket, adjustment};
}

/** Inserts the actual application graph; callers can vary a single candidate without weakening prerequisites. */
export async function insertGraph(c: SqlClient, schema: string, graph: ReturnType<typeof financialGraph>): Promise<void> {
  for (const [table, row] of graph.rows) await insert(c, schema, table, row);
}

/** Catalog evidence for one advisory lock; text OIDs preserve unsigned key halves exactly. */
export interface InstallerLockRow {
  database_oid: string;
  classid: string;
  objid: string;
  objsubid: number;
  pid: number;
  granted: boolean;
  wait_event: string | null;
  wait_event_type: string | null;
}

/** Rejects unrelated locks even if they share a user, query text, backend or key half. */
export function hasInstallerLockPair(rows: readonly InstallerLockRow[], databaseOid: string, key: bigint, holderPid: number, waiterPid: number): boolean {
  if (holderPid === waiterPid) return false;
  const unsigned = BigInt.asUintN(64, key);
  const classid = (unsigned >> 32n).toString(), objid = (unsigned & 0xffff_ffffn).toString();
  const scoped = rows.filter(r => r.database_oid === databaseOid && r.classid === classid && r.objid === objid && r.objsubid === 1);
  return scoped.some(r => r.pid === holderPid && r.granted) &&
    scoped.some(r => r.pid === waiterPid && !r.granted && r.wait_event_type === "Lock" && r.wait_event === "advisory");
}

/** Explicit current v6 fixture; historical install and conversion fixtures stay pinned. */
export async function installPreparationSchema(h: PostgresHarness, schema: string): Promise<void> {
  const pool = ownerPool(h);
  const authority = createMigrationAuthority({pool, schema, expectedOwner: roles.owner});
  try {
    expect(await runMigrations({authority, migrations: throughV6(roles), installationRoles: roles})).toMatchObject({status:"applied"});
  } finally {
    await authority.close();
    await pool.end();
  }
}
