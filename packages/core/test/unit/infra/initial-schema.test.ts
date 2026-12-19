import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { expect, expectTypeOf, test } from "vitest";
import { fileURLToPath } from "node:url";
import { createInitialMigration, initialSchemaSteps } from "../../../src/infra/database/migrations/001_init";
import { validateMigrationSequence, assertTransactionalMigrationSql, computeMigrationChecksum } from "../../../src/infra/database/migrations/history";
import { installationGrantSteps, validateInstallationRoles, type InstallationRoles } from "../../../src/infra/database/migrations/grants";
import { isUuidV7 } from "../../../src/infra/database/uuid";
import type { Insertable, Selectable } from "kysely";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { encodePgInt8 } from "../../../src/infra/database/codecs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "tsup";
import { execFileSync } from "node:child_process";
import { hasInstallerLockPair, type InstallerLockRow } from "../../integration/initial-schema-fixtures";
const sourcePath = fileURLToPath(new URL("../../../src/infra/database/migrations/001_init.sql", import.meta.url));
test("F05/F23: executable source contains the complete application contract", () => {
  const source = existsSync(sourcePath) ? readFileSync(sourcePath, "utf8") : "";
  expect(source.match(/CREATE TABLE /g) ?? []).toHaveLength(33);
  expect(source.match(/CREATE TRIGGER protect_history/g) ?? []).toHaveLength(9);
  for (const index of ["current_credential", "one_subscription_slot", "one_open_checkout_attempt"]) {
    expect(source).toContain(`CREATE UNIQUE INDEX ${index}`);
  }
});


const roles: InstallationRoles = { owner: "app_owner", runtime: "app_runtime", credentialWorker: "app_vault", reporting: "app_report", cleanup: "app_cleanup", reportingEnvironment: "test" };

test("F26: SQL source and embedded bridge have exact byte parity and reference DDL parity", () => {
  expect(initialSchemaSteps.join("-- rqxp:step\n")).toBe(readFileSync(sourcePath, "utf8"));
  const rfc = readFileSync(new URL("../../../../../docs/rfc/RFC-001.md", import.meta.url), "utf8");
  const reference = rfc.split("```sql\n")[1]!.split("```")[0]!;
  const normalized = readFileSync(sourcePath, "utf8").split("\n-- rqxp:step\n-- Binding guards")[0]!.replaceAll("-- rqxp:step\n", "").replaceAll("{{schema}}.", "rooqx_pay.");
  expect(normalized).toBe(reference.slice(reference.indexOf("CREATE TABLE")));
});

test("F26: ordered single statements, exact checksums, schema substitution and bound UUID seed", async () => {
  const migration = createInitialMigration(roles);
  const plan = validateMigrationSequence([migration])[0]!;
  expect(plan.name).toBe("001_init");
  expect(plan.version).toBe(1);
  expect(plan.steps[0]!.sql).toContain("invalid installation role boundary");
  for (const step of plan.steps) {
    assertTransactionalMigrationSql(step.sql.replaceAll("{{schema}}", '"tenant_pay"'));
    expect(step.sql).not.toContain("rooqx_pay.");
  }
  expect(migration.checksum).toBe(createInitialMigration(roles).checksum);
  expect(migration.checksum).toBe(computeMigrationChecksum({version: 1, name: "001_init", steps: plan.steps.map(s => s.sql)}));
  expect(createInitialMigration({...roles, runtime: "other_runtime"}).checksum).not.toBe(migration.checksum);
  const seed = plan.steps.find(s => s.parameters)!;
  expect(seed.sql).toBe("INSERT INTO {{schema}}.projects (id, slug) VALUES ($1, 'default')");
  // No database capability is needed by the parameter builder.
  const ctx = Object.freeze({schema: "tenant_pay", quotedSchema: '"tenant_pay"', currentUser: roles.owner, backendPid: 1,
    readClockTimestamp: async () => new Date(0), readBackendPid: async () => 1});
  const a = await seed.parameters!(ctx);
  const b = await seed.parameters!(ctx);
  expect(a).toHaveLength(1);
  expect(isUuidV7(a[0])).toBe(true);
  expect(a[0]).not.toBe(b[0]);
  expect(seed.sql).not.toContain(String(a[0]));
});

test.each(["public", "pg_read_all_data", "bad-name", "x\"; SELECT 1", "{{schema}}", "x".repeat(64), ""])("F23: rejects unsafe role identity %s", runtime => {
  expect(() => createInitialMigration({...roles, runtime})).toThrowError(expect.objectContaining({code: "VALIDATION_ERROR"}));
});

test("F23: rejects aliases, accessor inputs, proxies, symbols and unknown fields without evaluating them", () => {
  let invoked = false;
  for (const input of [
    {...roles, runtime: roles.owner}, {...roles, reportingEnvironment: "other"},
    {...roles, extra: "x"}, {...roles, [Symbol()]: "x"}, new Proxy(roles, {}),
    Object.defineProperty({...roles}, "runtime", {get() { invoked = true; return "unsafe"; }})
  ]) expect(() => validateInstallationRoles(input as InstallationRoles)).toThrowError(expect.objectContaining({code: "VALIDATION_ERROR"}));
  expect(invoked).toBe(false);
});

test("F23: grants exclude scope edits, raw reporting, cleanup deletes and migration history", () => {
  const sql = validateMigrationSequence([createInitialMigration(roles)])[0]!.steps.map(s => s.sql).join("\n");
  expect(sql).not.toMatch(/GRANT (?:ALL|DELETE|TRUNCATE|CREATE)/);
  expect(sql).not.toContain("rqxp_schema_migrations");
  expect(sql).not.toMatch(/GRANT UPDATE \([^)]*(?:project_id|environment|amount_minor|original_units|terms|delta)/);
  expect(sql).toContain('GRANT SELECT ON TABLE {{schema}}.payment_report TO "app_report"');
  expect(sql).not.toMatch(/GRANT SELECT[^;\n]*payments TO "app_report"/);
  expect(sql).not.toMatch(/GRANT SELECT[^;\n]*encrypted_secrets TO "app_runtime"/);
  expect(sql).toContain("WHERE expires_at < pg_catalog.statement_timestamp()");
  expect(sql).toContain("WHERE cache_until < pg_catalog.statement_timestamp()");
});

test("F23: late-bound identities cannot be replaced after their first binding", () => {
  const sql = readFileSync(sourcePath, "utf8");
  expect(sql).toContain("CREATE FUNCTION {{schema}}.protect_binding()");
  for (const table of ["subscriptions", "provider_transactions", "payments", "refunds"]) {
    expect(sql).toContain(`CREATE TRIGGER protect_binding BEFORE UPDATE ON {{schema}}.${table}`);
  }
});


test("internal Kysely contract keeps exact int8, nullable binary, timestamps and encoded JSON", () => {
  expectTypeOf<Selectable<DatabaseSchema["payments"]>["amount_minor"]>().toEqualTypeOf<string>();
  expectTypeOf<Selectable<DatabaseSchema["payments"]>["generation"]>().toEqualTypeOf<string>();
  expectTypeOf<Selectable<DatabaseSchema["customers"]>["contact_ciphertext"]>().toEqualTypeOf<Buffer | null>();
  expectTypeOf<Selectable<DatabaseSchema["payments"]>["captured_at"]>().toEqualTypeOf<Date | null>();
  const customer: Insertable<DatabaseSchema["customers"]> = { id: "opaque", project_id: "opaque", environment: "test", external_id: "opaque" };
  expect(customer.environment).toBe("test");
  const exact: Insertable<DatabaseSchema["payments"]>["amount_minor"] = encodePgInt8(9007199254740993n);
  expect(exact).toBe("9007199254740993");
  // @ts-expect-error int8 parameters must come from exact integer encoders, never JS numbers.
  const unsafe: Insertable<DatabaseSchema["payments"]>["amount_minor"] = 9007199254740992;
  // @ts-expect-error JSON writes require serialized JSON so pg never treats arrays as SQL arrays.
  const invalidJson: Insertable<DatabaseSchema["order_revisions"]>["terms"] = { price: 1 };
  // @ts-expect-error required financial ownership may not be omitted.
  const incomplete: Insertable<DatabaseSchema["payments"]> = { amount_minor: "1" };
  void [unsafe, invalidJson, incomplete];
});


test("F26: embedded source consumer bundles and executes without SQL assets in ESM and CJS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rqxp-initial-"));
  try {
    for (const [format, extension] of [["esm", "mjs"], ["cjs", "cjs"]] as const) {
      const entry = join(dir, "entry.ts"), outfile = join(dir, `consumer.${extension}`);
      const input = fileURLToPath(new URL("../../../src/infra/database/migrations/001_init.ts", import.meta.url));
      writeFileSync(entry, `import { createInitialMigration } from ${JSON.stringify(input)}; console.log(createInitialMigration(${JSON.stringify(roles)}).checksum);`);
      await build({entry: {consumer: entry}, outDir: dir, outExtension: () => ({js: `.${extension}`}), bundle: true, noExternal: [/.*/], platform: "node", format: [format], target: "node24", silent: true, config: false});
      expect(execFileSync(process.execPath, [outfile], {cwd: dir, encoding: "utf8"}).trim()).toBe(createInitialMigration(roles).checksum);
    }
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test("F23: grant builder refuses history and unowned tables", () => {
  for (const table of ["rqxp_schema_migrations", "host_customers", "payments; SELECT 1"]) {
    expect(() => installationGrantSteps(roles, [table])).toThrowError(expect.objectContaining({code: "VALIDATION_ERROR"}));
  }
});

test("C1: preflight checks effective CREATE and delegable schema privileges on the rendered schema", () => {
  const preflight = validateMigrationSequence([createInitialMigration(roles)])[0]!.steps[0]!.sql;
  expect(preflight).toContain("pg_catalog.has_schema_privilege");
  expect(preflight).toContain("'CREATE'");
  expect(preflight).toContain("'USAGE WITH GRANT OPTION'");
  expect(preflight).toContain("'CREATE WITH GRANT OPTION'");
  expect(preflight.replaceAll("{{schema}}", '"tenant_pay"')).toContain("'\"tenant_pay\"'::pg_catalog.regnamespace");
});

test("C2: trial start can bind through the runtime grant and is then protected", () => {
  const plan = validateMigrationSequence([createInitialMigration(roles)])[0]!;
  const grant = plan.steps.find(s => s.sql.startsWith("GRANT UPDATE (") && s.sql.includes("ON TABLE {{schema}}.subscriptions"))!;
  expect(grant.sql).toMatch(/\btrial_start\b/);
  const guard = initialSchemaSteps.find(s => s.includes("CREATE TRIGGER protect_binding BEFORE UPDATE ON {{schema}}.subscriptions"))!;
  expect(guard).toContain("'trial_start'");
});

test("C3: interruption test scopes both lock participants and confirms termination before releasing the barrier", () => {
  const source = readFileSync(new URL("../../integration/initial-schema.test.ts", import.meta.url), "utf8");
  expect(source).toContain("deriveMigrationLockKey");
  expect(source).toContain("waitForBackendExit");
  expect(source).toContain("expect(terminated.rows[0]!.terminated).toBe(true)");
  expect(source).not.toContain("a.usename=current_user");
  expect(source).toContain("alreadyApplied");
});


test("C3: catalog evidence rejects unrelated databases, key halves, PIDs and lock states", () => {
  const key = 0x12345678abcdef01n;
  const holder: InstallerLockRow = {database_oid: "123", classid: "305419896", objid: "2882400001", objsubid: 1, pid: 101, granted: true, wait_event: "ClientRead", wait_event_type: "Client"};
  const waiter: InstallerLockRow = {...holder, pid: 202, granted: false, wait_event: "advisory", wait_event_type: "Lock"};
  expect(hasInstallerLockPair([holder, waiter], "123", key, 101, 202)).toBe(true);
  for (const wrong of [
    {...waiter, database_oid: "999"}, {...waiter, classid: "1"}, {...waiter, objid: "1"},
    {...waiter, objsubid: 2}, {...waiter, pid: 303}, {...waiter, granted: true},
    {...waiter, wait_event: "ClientRead"}, {...waiter, wait_event_type: "Client"}
  ]) expect(hasInstallerLockPair([holder, wrong], "123", key, 101, 202)).toBe(false);
  expect(hasInstallerLockPair([{...holder, pid: 303}, waiter], "123", key, 101, 202)).toBe(false);
  expect(hasInstallerLockPair([{...holder, granted: false}, waiter], "123", key, 101, 202)).toBe(false);
  expect(hasInstallerLockPair([holder, waiter], "123", key, 101, 101)).toBe(false);
  expect(hasInstallerLockPair([holder, waiter].map(r => ({...r, classid: "4294967295", objid: "4294967295"})), "123", -1n, 101, 202)).toBe(true);
});
