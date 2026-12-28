import {expect,test} from "vitest";
import {installationMigrations as old} from "../../src/infra/database/migrations/006_plan_preparations";
import {installationMigrations} from "../../src/infra/database/migrations/007_plan_bindings";
const roles={owner:"bind_owner",runtime:"bind_runtime",credentialWorker:"bind_worker",reporting:"bind_report",cleanup:"bind_cleanup",reportingEnvironment:"test" as const};
test("007 is a forward-only migration with the unchanged six-version prefix",()=>{
 const all=installationMigrations(roles);
 expect(all).toHaveLength(7);expect(all.slice(0,6)).toEqual(old(roles));
 expect(all[6]).toMatchObject({version:7,name:"007_plan_bindings",checksum:expect.stringMatching(/^[0-9a-f]{64}$/)});
});
