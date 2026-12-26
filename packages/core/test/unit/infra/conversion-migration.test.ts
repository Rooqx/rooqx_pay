import { expect, expectTypeOf, test } from "vitest";
import type { Insertable, Selectable, Updateable } from "kysely";
import type { ProviderTransactionsTable } from "../../../src/infra/database/schema";
import { installationMigrations as throughV4 } from "../../../src/infra/database/migrations/004_privacy_storage";
import { createTrialConversionMigration, installationMigrations } from "../../../src/infra/database/migrations/005_trial_conversion_authority";
import { assertTransactionalMigrationSql, computeMigrationChecksum, validateMigrationSequence } from "../../../src/infra/database/migrations/history";
import type { InstallationRoles } from "../../../src/infra/database/migrations/grants";

const roles: InstallationRoles = {owner:"app_owner",runtime:"app_runtime",credentialWorker:"app_vault",reporting:"app_report",cleanup:"app_cleanup",reportingEnvironment:"test"};

test("v5 appends a deterministic, transactional definition without changing historical checksums", () => {
  const current = installationMigrations(roles);
  expect(current.map(m => m.version)).toEqual([1,2,3,4,5]);
  expect(current.slice(0,4)).toEqual(throughV4(roles));
  const spec = validateMigrationSequence(current)[4]!;
  const sql = spec.steps.map(s => s.sql);
  for (const statement of sql) assertTransactionalMigrationSql(statement.replaceAll("{{schema}}", '"isolated_pay"'));
  expect(current[4]!.checksum).toBe(computeMigrationChecksum({version:5,name:spec.name,steps:sql}));
  expect(current[4]!.checksum).toBe(createTrialConversionMigration(roles).checksum);
  expect(current[4]!.checksum).not.toBe(createTrialConversionMigration({...roles,runtime:"other_runtime"}).checksum);
  expect(sql.filter(s => s.startsWith("GRANT"))).toEqual([
    'GRANT UPDATE (conversion_remote_subscription_id, conversion_first_invoice_id) ON TABLE {{schema}}.provider_transactions TO "app_runtime"'
  ]);
  expect(sql.join("\n")).not.toContain("conversion_settle_by");
});

test("v5 rejects invalid role mapping before building executable SQL", () => {
  expect(() => createTrialConversionMigration({...roles,runtime:'bad"; DROP TABLE x'})).toThrow();
  expect(() => createTrialConversionMigration({...roles,runtime:roles.owner})).toThrow();
});

test("legacy inserts omit authority; selected snapshots are nullable and not updateable", () => {
  expectTypeOf<Insertable<ProviderTransactionsTable>["conversion_trial_claim_id"]>().toEqualTypeOf<string|null|undefined>();
  expectTypeOf<Selectable<ProviderTransactionsTable>["conversion_activation_ceiling"]>().toEqualTypeOf<Date|null>();
  expectTypeOf<"conversion_policy" extends keyof Updateable<ProviderTransactionsTable> ? true : false>().toEqualTypeOf<false>();
  expectTypeOf<Updateable<ProviderTransactionsTable>["conversion_first_invoice_id"]>().toEqualTypeOf<string|null|undefined>();
});
