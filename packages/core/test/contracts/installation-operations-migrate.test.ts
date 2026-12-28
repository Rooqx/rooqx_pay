import { createRequire } from "node:module";
import { expect,it } from "vitest";
import * as esm from "@rooqx-pay/core/operations";
const cjs=createRequire(import.meta.url)("@rooqx-pay/core/operations") as typeof esm;
it("exposes exactly the reviewed narrow runtime functions in both module formats with no implicit connection",async()=>{
  for(const m of [esm,cjs]){
    expect(Object.keys(m).sort()).toEqual(["callInstalledOperations","compareInstalledPlan","createInstalledCredentialWorker","createInstalledSweepDiagnostics","doctorInstallation","inspectInstalledSweep","migrateInstallation","prepareInstalledPlanBinding","recoverInstalledPlanBinding","rotateInstalledVault","startInstalledOperationsHost"]);
    expect(await m.migrateInstallation({target:null,ownerConnectionUrl:"SYNTHETIC_MARKER"} as never))
      .toEqual({status:"failed",reason:"invalid_configuration"});
    expect(await m.inspectInstalledSweep()).toEqual({check:"last_successful_run",status:"unavailable",reason:"installed_authority_unavailable"});
    expect(await m.compareInstalledPlan({planKey:"pro",revisionId:"01912345-6789-7abc-8def-0123456789ab"}))
      .toEqual({status:"unavailable",differences:[],reason:"installed_authority_unavailable"});
    expect(await m.prepareInstalledPlanBinding({planKey:"pro",approvalRef:"reviewed"})).toEqual({status:"unavailable",reason:"installed_authority_unavailable"});
    expect(await m.rotateInstalledVault({approvalRef:"reviewed",limit:1})).toEqual({status:"unavailable",reason:"installed_worker_unavailable"});

  }
});
