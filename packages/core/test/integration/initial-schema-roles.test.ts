import { afterAll, beforeAll, expect, test } from "vitest";
import type { Client } from "pg";
import { asRole, financialGraph, insert, insertGraph, install, provision, roles, type Row } from "./initial-schema-fixtures";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import { startPostgres, type PostgresHarness } from "./postgres";

let h: PostgresHarness;
let project: string;
let baseline: ReturnType<typeof financialGraph>;
const immutable = ["order_revisions", "provider_plans", "purchase_receipts", "trial_claims", "payment_events", "subscription_events", "credit_ledger_entries", "refund_assessments", "audit_logs"];
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h);
  project = (await h.client.query<{id: string}>("SELECT id FROM rooqx_pay.projects")).rows[0]!.id;
  baseline = financialGraph(project);
  await insertGraph(h.client, "rooqx_pay", baseline);
  await insertGraph(h.client, "rooqx_pay", financialGraph(project, "live"));
});
afterAll(async () => { await h?.stop(); });

async function denied(c: Client, sql: string, code = "42501"): Promise<void> {
  await c.query("SAVEPOINT denied_operation");
  await expect(c.query(sql)).rejects.toMatchObject({code});
  await c.query("ROLLBACK TO SAVEPOINT denied_operation");
}

test("F23: runtime appends a valid financial graph and changes only mutable state", async () => {
  const graph = financialGraph(project);
  const credentials = new Set(["merchant_provider_accounts", "credential_versions", "encrypted_secrets"]);
  // The privileged fixture harness supplies credential prerequisites before the runtime transaction.
  for (const [table, row] of graph.rows.filter(([t]) => credentials.has(t))) await insert(h.client, "rooqx_pay", table, row);
  await asRole(h, roles.runtime, async c => {
    await c.query("BEGIN");
    await insertGraph(c, "rooqx_pay", {...graph, rows: graph.rows.filter(([t]) => !credentials.has(t))});
    expect((await c.query("SELECT amount_minor FROM rooqx_pay.payments WHERE id=$1", [graph.payment])).rows[0].amount_minor).toBe("9007199254740993");
    await c.query("UPDATE rooqx_pay.orders SET hold_reason='synthetic_review' WHERE id=$1", [graph.order]);
    await c.query("UPDATE rooqx_pay.credit_buckets SET remaining_units='90' WHERE id=$1", [graph.bucket]);
    await c.query("UPDATE rooqx_pay.provider_transactions SET credential_version=1, sent_at=clock_timestamp(), state='sending' WHERE id=$1", [graph.attempt]);
    await c.query("UPDATE rooqx_pay.payments SET capture_id='opaque_capture', captured_at=clock_timestamp(), status='succeeded' WHERE id=$1", [graph.payment]);
    await denied(c, `UPDATE rooqx_pay.payments SET capture_id='replacement' WHERE id='${graph.payment}'`, "23514");
    await denied(c, `UPDATE rooqx_pay.provider_transactions SET credential_version=NULL WHERE id='${graph.attempt}'`, "23514");
    await c.query("UPDATE rooqx_pay.refunds SET remote_id='9007199254740993', status='processing' WHERE id=$1", [graph.refund]);
    await denied(c, `UPDATE rooqx_pay.refunds SET remote_id='9007199254740992' WHERE id='${graph.refund}'`, "23514");
    await c.query("ROLLBACK");
  });
});

test.each(immutable)("F23: runtime cannot edit, delete or truncate %s", async table => {
  await asRole(h, roles.runtime, async c => {
    await c.query("BEGIN");
    expect((await c.query(`SELECT count(*) FROM rooqx_pay.${table}`)).rows[0].count).not.toBe("0");
    for (const sql of [`UPDATE rooqx_pay.${table} SET id=id`, `DELETE FROM rooqx_pay.${table}`, `TRUNCATE rooqx_pay.${table}`]) await denied(c, sql);
  });
});

test.each(immutable)("F23: owner privileges alone do not bypass the %s history trigger", async table => {
  await asRole(h, roles.owner, async c => {
    await c.query("BEGIN");
    // Row-free statements still execute statement triggers, independently of FK errors and grants.
    for (const sql of [`UPDATE rooqx_pay.${table} SET id=id WHERE false`, `DELETE FROM rooqx_pay.${table} WHERE false`, `TRUNCATE rooqx_pay.${table} CASCADE`]) await denied(c, sql, "P0001");
  });
});

test("F23: runtime cannot change scope, terms, financial identity, schema, triggers, or history", async () => {
  await asRole(h, roles.runtime, async c => {
    await c.query("BEGIN");
    for (const sql of [
      "UPDATE rooqx_pay.payments SET project_id=project_id",
      "UPDATE rooqx_pay.payments SET environment=environment",
      "UPDATE rooqx_pay.payments SET customer_id=customer_id",
      "UPDATE rooqx_pay.payments SET account_id=account_id",
      "UPDATE rooqx_pay.payments SET amount_minor=amount_minor",
      "UPDATE rooqx_pay.provider_transactions SET request_hash=request_hash",
      "UPDATE rooqx_pay.credit_buckets SET original_units=original_units",
      "UPDATE rooqx_pay.order_revisions SET terms=terms",
      "UPDATE rooqx_pay.encrypted_secrets SET hint=hint",
      "SELECT ciphertext FROM rooqx_pay.encrypted_secrets",
      "DELETE FROM rooqx_pay.checkout_tokens",
      "CREATE TABLE rooqx_pay.forbidden (id integer)",
      "ALTER TABLE rooqx_pay.payments ADD COLUMN forbidden integer",
      "ALTER TABLE rooqx_pay.payment_events DISABLE TRIGGER protect_history",
      "DROP TRIGGER protect_history ON rooqx_pay.payment_events",
      "TRUNCATE rooqx_pay.payments CASCADE",
      "SELECT rooqx_pay.cleanup_expired()"
    ]) await denied(c, sql);
  });
});

test.each([roles.runtime, roles.credentialWorker, roles.reporting, roles.cleanup])("F23: %s cannot modify installation history or schema", async role => {
  await asRole(h, role, async c => {
    await c.query("BEGIN");
    for (const sql of [
      "UPDATE rooqx_pay.rqxp_schema_migrations SET checksum=checksum",
      "DELETE FROM rooqx_pay.rqxp_schema_migrations",
      "INSERT INTO rooqx_pay.rqxp_schema_migrations (version,name,checksum) VALUES (2,'fake',repeat('a',64))",
      "TRUNCATE rooqx_pay.rqxp_schema_migrations",
      "CREATE TABLE rooqx_pay.forbidden (id integer)"
    ]) await denied(c, sql);
  });
});

test("F23: credential worker reads and rotates credentials but cannot mutate finances", async () => {
  await asRole(h, roles.credentialWorker, async c => {
    await c.query("BEGIN");
    const original = baseline.rows.find(([t]) => t === "credential_versions")![1];
    await insert(c, "rooqx_pay", "credential_versions", {...original, id: generateUuidV7(), version: 2});
    const secret = baseline.rows.find(([t]) => t === "encrypted_secrets")![1];
    await insert(c, "rooqx_pay", "encrypted_secrets", {...secret, id: generateUuidV7(), version: 2, nonce: Buffer.alloc(12, 27), state: "staged"});
    expect((await c.query("SELECT ciphertext FROM rooqx_pay.encrypted_secrets WHERE id=$1", [secret.id])).rows[0].ciphertext).toEqual(Buffer.from("synthetic"));
    await c.query("UPDATE rooqx_pay.encrypted_secrets SET key_version=2, nonce=$1, ciphertext=$2 WHERE id=$3", [Buffer.alloc(12, 19), Buffer.from("rewrapped"), secret.id]);
    await c.query("UPDATE rooqx_pay.credential_versions SET revoked_at=clock_timestamp() WHERE id=$1", [original.id]);
    for (const sql of ["SELECT * FROM rooqx_pay.payments", "UPDATE rooqx_pay.payments SET status='succeeded'", "UPDATE rooqx_pay.credential_versions SET account_id=account_id", "DELETE FROM rooqx_pay.encrypted_secrets"]) await denied(c, sql);
  });
});

test("F23: reporting has only a masked, installation-scoped test-mode aggregate", async () => {
  await asRole(h, roles.reporting, async c => {
    await c.query("BEGIN");
    const result = await c.query("SELECT * FROM rooqx_pay.payment_report");
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.every(r => r.environment === "test" && r.project_id === project)).toBe(true);
    expect(Object.keys(result.rows[0]).sort()).toEqual(["project_id", "environment", "currency", "status", "payment_count", "amount_minor"].sort());
    expect(result.rows[0].amount_minor).toBe("9007199254740993");
    const privileges = await c.query(`
      SELECT
        pg_catalog.has_table_privilege(current_user, report, 'SELECT') AS can_select,
        pg_catalog.has_table_privilege(current_user, report, 'SELECT WITH GRANT OPTION') AS can_grant_select,
        pg_catalog.has_table_privilege(current_user, report, 'INSERT') AS can_insert,
        pg_catalog.has_table_privilege(current_user, report, 'UPDATE') AS can_update,
        pg_catalog.has_table_privilege(current_user, report, 'DELETE') AS can_delete,
        pg_catalog.has_table_privilege(current_user, report, 'TRUNCATE') AS can_truncate,
        pg_catalog.has_table_privilege(current_user, report, 'REFERENCES') AS can_reference,
        pg_catalog.has_table_privilege(current_user, report, 'TRIGGER') AS can_trigger,
        pg_catalog.has_any_column_privilege(current_user, report, 'INSERT') AS can_insert_column,
        pg_catalog.has_any_column_privilege(current_user, report, 'UPDATE') AS can_update_column,
        pg_catalog.has_any_column_privilege(current_user, report, 'REFERENCES') AS can_reference_column,
        pg_catalog.has_any_column_privilege(current_user, report, 'SELECT WITH GRANT OPTION') AS can_grant_column_select
      FROM (SELECT 'rooqx_pay.payment_report'::pg_catalog.regclass AS report) AS target
    `);
    expect(privileges.rows).toStrictEqual([{
      can_select: true,
      can_grant_select: false,
      can_insert: false,
      can_update: false,
      can_delete: false,
      can_truncate: false,
      can_reference: false,
      can_trigger: false,
      can_insert_column: false,
      can_update_column: false,
      can_reference_column: false,
      can_grant_column_select: false
    }]);
    for (const sql of ["SELECT * FROM rooqx_pay.payments", "SELECT * FROM rooqx_pay.customers", "SELECT ciphertext FROM rooqx_pay.encrypted_secrets", "SELECT * FROM rooqx_pay.admin_sessions"]) await denied(c, sql);
    // An aggregate view can reject DELETE even when the caller has DELETE privilege.
    await denied(c, "DELETE FROM rooqx_pay.payment_report", "55000");
  });
});

test("F23: cleanup removes only expired capabilities/sessions and clears only expired response caches", async () => {
  const scope = {project_id: project, environment: "test"};
  const token = baseline.rows.find(([t]) => t === "checkout_tokens")![1];
  const session = baseline.rows.find(([t]) => t === "admin_sessions")![1];
  const command = baseline.rows.find(([t]) => t === "idempotency_keys")![1];
  const expired = new Date("2000-01-01T00:00:00Z"), future = new Date("2999-01-01T00:00:00Z");
  const expiredToken = generateUuidV7(), liveToken = generateUuidV7(), expiredSession = generateUuidV7(), liveSession = generateUuidV7();
  const expiredCommand = generateUuidV7(), liveCommand = generateUuidV7();
  await insert(h.client, "rooqx_pay", "checkout_tokens", {...token, id: expiredToken, token_hash: Buffer.from(expiredToken), expires_at: expired});
  await insert(h.client, "rooqx_pay", "checkout_tokens", {...token, id: liveToken, token_hash: Buffer.from(liveToken), expires_at: future});
  for (const [id, date] of [[expiredSession, expired], [liveSession, future]] as const) await insert(h.client, "rooqx_pay", "admin_sessions", {...session, id, session_digest: Buffer.from(id), expires_at: date});
  for (const [id, date] of [[expiredCommand, expired], [liveCommand, future]] as const) await insert(h.client, "rooqx_pay", "idempotency_keys", {...command, ...scope, id, business_key: id, cache_until: date, safe_response: '{"safe":"synthetic"}'});
  await asRole(h, roles.cleanup, async c => {
    await c.query("BEGIN");
    await c.query("SELECT rooqx_pay.cleanup_expired()");
    // Inspect effects through the observer on this same transaction without committing the test.
    await c.query("RESET ROLE");
    expect((await c.query("SELECT id FROM rooqx_pay.checkout_tokens WHERE id=ANY($1::uuid[])", [[expiredToken, liveToken]])).rows).toEqual([{id: liveToken}]);
    expect((await c.query("SELECT id FROM rooqx_pay.admin_sessions WHERE id=ANY($1::uuid[]) ORDER BY id", [[expiredSession, liveSession]])).rows).toEqual([{id: liveSession}]);
    const commands = await c.query<{id: string; safe_response: Row | null}>("SELECT id,safe_response FROM rooqx_pay.idempotency_keys WHERE id=ANY($1::uuid[])", [[expiredCommand, liveCommand]]);
    expect(commands.rows.find(r => r.id === expiredCommand)!.safe_response).toBeNull();
    expect(commands.rows.find(r => r.id === liveCommand)!.safe_response).toEqual({safe: "synthetic"});
    await c.query(`SET ROLE "${roles.cleanup}"`);
    for (const sql of ["DELETE FROM rooqx_pay.checkout_tokens", "UPDATE rooqx_pay.idempotency_keys SET safe_response=NULL", "SELECT * FROM rooqx_pay.customers", "SELECT * FROM rooqx_pay.payments"]) await denied(c, sql);
  });
});

test("F23: PUBLIC has no schema, application, view or function access", async () => {
  const acl = await h.client.query(`SELECT a.privilege_type FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a WHERE n.nspname='rooqx_pay' AND a.grantee=0
    UNION ALL SELECT a.privilege_type FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a WHERE n.nspname='rooqx_pay' AND a.grantee=0
    UNION ALL SELECT a.privilege_type FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f',p.proowner))) a WHERE n.nspname='rooqx_pay' AND a.grantee=0`);
  expect(acl.rows).toEqual([]);
});

test("F23: unsafe role elevation or membership rolls installation back before any application effects", async () => {
  const {ownerPool} = await import("./initial-schema-fixtures");
  const {createMigrationAuthority, runMigrations} = await import("../../src/infra/database/migrations/runner");
  const {createInitialMigration} = await import("../../src/infra/database/migrations/001_init");
  for (const kind of ["membership", "elevated"] as const) {
    const schema = kind === "membership" ? "unsafe_member" : "unsafe_elevated";
    const pool = ownerPool(h), authority = createMigrationAuthority({pool, schema});
    try {
      if (kind === "membership") await h.client.query(`GRANT "${roles.owner}" TO "${roles.runtime}"`);
      else await h.client.query(`ALTER ROLE "${roles.runtime}" BYPASSRLS`);
      await expect(runMigrations({authority, migrations: [createInitialMigration(roles)]})).rejects.toMatchObject({code: "INTERNAL_ERROR"});
      expect((await h.client.query("SELECT to_regnamespace($1) AS found", [schema])).rows[0].found).toBeNull();
    } finally {
      if (kind === "membership") await h.client.query(`REVOKE "${roles.owner}" FROM "${roles.runtime}"`);
      else await h.client.query(`ALTER ROLE "${roles.runtime}" NOBYPASSRLS`);
      await authority.close(); await pool.end();
    }
    await install(h, schema);
  }
});

test.each([roles.runtime, roles.credentialWorker, roles.reporting, roles.cleanup])("C1: existing direct CREATE for %s rolls back v1 and preserves the empty schema", async role => {
  const schema = `prior_${role}`;
  await h.client.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${roles.owner}"`);
  await h.client.query(`GRANT CREATE ON SCHEMA "${schema}" TO "${role}"`);
  const oid = (await h.client.query("SELECT to_regnamespace($1)::oid AS oid", [schema])).rows[0].oid;
  expect((await h.client.query("SELECT has_schema_privilege($1,$2,'CREATE') AS allowed", [role, schema])).rows[0].allowed).toBe(true);
  const {ownerPool} = await import("./initial-schema-fixtures");
  const {createMigrationAuthority, runMigrations} = await import("../../src/infra/database/migrations/runner");
  const {createInitialMigration} = await import("../../src/infra/database/migrations/001_init");
  const pool = ownerPool(h), authority = createMigrationAuthority({pool, schema, expectedOwner: roles.owner});
  try {
    await expect(runMigrations({authority, migrations: [createInitialMigration(roles)]})).rejects.toMatchObject({code: "INTERNAL_ERROR"});
    expect((await h.client.query("SELECT to_regnamespace($1)::oid AS oid", [schema])).rows[0].oid).toBe(oid);
    expect((await h.client.query("SELECT nspowner::regrole::text AS owner FROM pg_catalog.pg_namespace WHERE oid=$1::oid", [oid])).rows[0].owner).toBe(roles.owner);
    expect((await h.client.query("SELECT count(*) FROM pg_catalog.pg_class WHERE relnamespace=$1::oid", [oid])).rows[0].count).toBe("0");
    expect((await h.client.query("SELECT has_schema_privilege($1,$2,'CREATE') AS allowed", [role, schema])).rows[0].allowed).toBe(true);
    await h.client.query(`REVOKE CREATE ON SCHEMA "${schema}" FROM "${role}"`);
    await h.client.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
    await install(h, schema);
    expect((await h.client.query("SELECT has_schema_privilege($1,$2,'USAGE') AS usage, has_schema_privilege($1,$2,'CREATE') AS ddl", [role, schema])).rows[0]).toEqual({usage: true, ddl: false});
    await asRole(h, role, async c => {
      await c.query("BEGIN");
      await denied(c, `CREATE TABLE "${schema}".forbidden (id integer)`);
    });
  } finally { await authority.close(); await pool.end(); }
});

test("C1: delegable USAGE is rejected; direct USAGE and unrelated grants survive safe installation", async () => {
  const schema = "prior_delegable";
  await h.client.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${roles.owner}"`);
  await h.client.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${roles.reporting}" WITH GRANT OPTION`);
  await h.client.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${roles.cleanup}"`);
  await h.client.query("CREATE ROLE init_external NOLOGIN");
  await h.client.query(`GRANT USAGE ON SCHEMA "${schema}" TO init_external`);
  expect((await h.client.query("SELECT has_schema_privilege($1,$2,'USAGE WITH GRANT OPTION') AS allowed", [roles.reporting, schema])).rows[0].allowed).toBe(true);
  const {ownerPool} = await import("./initial-schema-fixtures");
  const {createMigrationAuthority, runMigrations} = await import("../../src/infra/database/migrations/runner");
  const {createInitialMigration} = await import("../../src/infra/database/migrations/001_init");
  const pool = ownerPool(h), authority = createMigrationAuthority({pool, schema});
  try {
    await expect(runMigrations({authority, migrations: [createInitialMigration(roles)]})).rejects.toMatchObject({code: "INTERNAL_ERROR"});
    expect((await h.client.query("SELECT count(*) FROM pg_catalog.pg_class WHERE relnamespace=$1::regnamespace", [schema])).rows[0].count).toBe("0");
    await h.client.query(`REVOKE GRANT OPTION FOR USAGE ON SCHEMA "${schema}" FROM "${roles.reporting}"`);
    await install(h, schema);
    expect((await h.client.query("SELECT has_schema_privilege('init_external',$1,'USAGE') AS allowed", [schema])).rows[0].allowed).toBe(true);
    for (const role of [roles.reporting, roles.cleanup]) {
      expect((await h.client.query("SELECT has_schema_privilege($1,$2,'USAGE') AS usage, has_schema_privilege($1,$2,'USAGE WITH GRANT OPTION') AS delegable, has_schema_privilege($1,$2,'CREATE') AS ddl", [role, schema])).rows[0]).toEqual({usage: true, delegable: false, ddl: false});
    }
  } finally { await authority.close(); await pool.end(); }
});

test("C2: persistence only: runtime binds verified card-first trial dates on the same incomplete subscription", async () => {
  const graph = financialGraph(project);
  const row = graph.rows.find(([table]) => table === "subscriptions")![1];
  row.state = "incomplete";
  await insertGraph(h.client, "rooqx_pay", graph);
  const start = new Date("2026-12-01T12:34:56.000Z"), end = new Date("2026-12-08T12:34:56.000Z"), extended = new Date("2026-12-15T12:34:56.000Z");
  await asRole(h, roles.runtime, async c => {
    await c.query("BEGIN");
    const read = async () => (await c.query("SELECT id,state,trial_start,trial_end FROM rooqx_pay.subscriptions WHERE id=$1", [graph.subscription])).rows[0];
    expect(await read()).toEqual({id: graph.subscription, state: "incomplete", trial_start: null, trial_end: null});
    // These dates stand in for already verified provider evidence; this test grants no access or receipt.
    const persist = () => c.query("UPDATE rooqx_pay.subscriptions SET trial_start=$1,trial_end=$2,state='trialing' WHERE id=$3", [start, end, graph.subscription]);
    await persist();
    expect(await read()).toEqual({id: graph.subscription, state: "trialing", trial_start: start, trial_end: end});
    await persist();
    await denied(c, `UPDATE rooqx_pay.subscriptions SET trial_start='2026-12-02T12:34:56Z' WHERE id='${graph.subscription}'`, "23514");
    await denied(c, `UPDATE rooqx_pay.subscriptions SET trial_start=NULL WHERE id='${graph.subscription}'`, "23514");
    await c.query("UPDATE rooqx_pay.subscriptions SET trial_end=$1 WHERE id=$2", [extended, graph.subscription]);
    expect(await read()).toEqual({id: graph.subscription, state: "trialing", trial_start: start, trial_end: extended});
    const local = generateUuidV7();
    await insert(c, "rooqx_pay", "subscriptions", {id: local, project_id: project, environment: "test", customer_id: graph.otherCustomer, plan_key: "local_synthetic", trial_terms: "{}", trial_start: start, trial_end: end, auto_renew: false, state: "trialing"});
    await c.query("UPDATE rooqx_pay.subscriptions SET trial_end=$1 WHERE id=$2", [extended, local]);
    await denied(c, `UPDATE rooqx_pay.subscriptions SET trial_start=NULL WHERE id='${local}'`, "23514");
  });
});
