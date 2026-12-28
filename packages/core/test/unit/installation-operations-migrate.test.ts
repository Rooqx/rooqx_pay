import { beforeEach,describe,expect,it,vi } from "vitest";
import { migrateInstallation } from "../../src/interfaces/operations";
import * as runner from "../../src/infra/database/migrations/runner";
import * as diagnostics from "../../src/infra/database/installation-diagnostics";
import { RooqxError } from "../../src/foundation/errors";
import type { OwnedPgPoolConfig, PgPoolLike } from "../../src/infra/database/client";
vi.mock("../../src/infra/database/migrations/runner",async original=>({...await original<typeof runner>(),createMigrationAuthority:vi.fn(),runMigrations:vi.fn()}));
vi.mock("../../src/infra/database/installation-diagnostics",async original=>({...await original<typeof diagnostics>(),verifiedMigrationPool:vi.fn()}));
const marker="PRIVATE_FIXTURE_2b9bd65a";
const roles={owner:"op_owner",runtime:"op_runtime",credentialWorker:"op_worker",reporting:"op_report",cleanup:"op_cleanup",reportingEnvironment:"test" as const};
const input={target:{databaseName:"fixture",schema:"merchant_pay",roles},ownerConnectionUrl:`postgres://op_owner:${marker}@127.0.0.1/fixture`};
const close=vi.fn(async()=>{});
const authority={close} as unknown as runner.MigrationAuthority;
const record={version:1,name:"initial",checksum:"synthetic",appliedAt:new Date(0)};
const applied={status:"applied",schema:"merchant_pay",databaseName:"fixture",lockKey:12n,backendPid:42,applied:[record],
  alreadyApplied:[],cleanupFailed:false,operationId:marker} as const;
beforeEach(()=>{
  vi.clearAllMocks();
  close.mockResolvedValue(undefined);
  vi.mocked(runner.createMigrationAuthority).mockReturnValue(authority);
});
describe("dedicated migration outcome projection (controlled runner faults)",()=>{
  it("rejects overlapping roles, runtime URL and uncertain targets before authority construction",async()=>{
    for(const invalid of [{...input,ownerConnectionUrl:input.ownerConnectionUrl.replace("op_owner","op_runtime")},
      {...input,target:{...input.target,databaseName:"other"}},{...input,target:{...input.target,roles:{...roles,cleanup:roles.runtime}}},
      {...input,target:{...input.target,schema:"public"}},{...input,ownerConnectionUrl:input.ownerConnectionUrl+"?sslmode=disable&dbname=other"}]){
      expect(await migrateInstallation(invalid)).toEqual({status:"failed",reason:"invalid_configuration"});
    }
    expect(runner.createMigrationAuthority).not.toHaveBeenCalled();
    expect(runner.runMigrations).not.toHaveBeenCalled();
  });
  it("composes the exact sequence once with bounded lock timeout and closes",async()=>{
    vi.mocked(runner.runMigrations).mockResolvedValueOnce(applied);
    expect(await migrateInstallation(input)).toEqual({status:"applied",appliedCount:1,alreadyAppliedCount:0,cleanupFailed:false});
    expect(runner.runMigrations).toHaveBeenCalledTimes(1);
    const options=vi.mocked(runner.runMigrations).mock.calls[0]![0];
    expect(options.authority).toBe(authority);expect(options.lockTimeoutMs).toBe(10000);
    expect(options.migrations.map(m=>m.version)).toEqual([1,2,3,4,5,6,7]);
    expect(options.installationRoles).toEqual(roles);
    expect(close).toHaveBeenCalledTimes(1);
  });
  it("preserves a confirmed replay despite release and close failure; no raw fields escape",async()=>{
    vi.mocked(runner.runMigrations).mockResolvedValueOnce({...applied,applied:[],alreadyApplied:[record],cleanupFailed:true});
    close.mockRejectedValueOnce(Error(marker));
    const result=await migrateInstallation(input);
    expect(result).toEqual({status:"applied",appliedCount:0,alreadyAppliedCount:1,cleanupFailed:true});
    expect(JSON.stringify(result)).not.toContain(marker);expect(close).toHaveBeenCalledTimes(1);
  });
  it("projects uncertainty and known rollback distinctly, does not retry",async()=>{
    const error=new Error(marker);
    vi.mocked(runner.runMigrations).mockResolvedValueOnce({status:"outcome_unknown",schema:marker,error,operationId:marker} as unknown as runner.MigrationRunResult);
    expect(await migrateInstallation(input)).toEqual({status:"outcome_unknown",reason:"commit_unconfirmed"});
    vi.mocked(runner.runMigrations).mockResolvedValueOnce({status:"rolled_back",schema:marker,error,reason:"deadlock_detected"} as unknown as runner.MigrationRunResult);
    expect(await migrateInstallation(input)).toEqual({status:"rolled_back",reason:"deadlock_detected"});
    expect(runner.runMigrations).toHaveBeenCalledTimes(2);expect(close).toHaveBeenCalledTimes(2);
  });
  it("maps locked role policy rejection to nonzero failure without converting unclassified admitted errors to rollback",async()=>{
    // Simulate admission separately so this exercises the locked runner error branch rather than first-checkout rejection.
    function simulateAdmission(){
      vi.mocked(diagnostics.verifiedMigrationPool).mockImplementationOnce((_config,_target,admit)=>{
        admit();return {} as PgPoolLike;
      });
      vi.mocked(runner.createMigrationAuthority).mockImplementationOnce(options=>{
        options.poolFactory?.({} as OwnedPgPoolConfig);
        return authority;
      });
    }
    simulateAdmission();
    vi.mocked(runner.runMigrations).mockRejectedValueOnce(new RooqxError("VALIDATION_ERROR"));
    expect(await migrateInstallation(input)).toEqual({status:"failed",reason:"runner_rejected"});
    simulateAdmission();
    vi.mocked(runner.runMigrations).mockRejectedValueOnce(Error(marker));
    const uncertain=await migrateInstallation(input);
    expect(uncertain).toEqual({status:"outcome_unknown",reason:"runner_failed"});
    expect(JSON.stringify(uncertain)).not.toContain(marker);
    expect(runner.runMigrations).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });
  it("a rejected first checkout is safe failure; close still awaited and driver marker redacted",async()=>{
    vi.mocked(runner.runMigrations).mockRejectedValueOnce(Error(marker));
    const result=await migrateInstallation(input);
    expect(result).toEqual({status:"failed",reason:"preflight_rejected"});
    expect(close).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(marker);
  });
});
