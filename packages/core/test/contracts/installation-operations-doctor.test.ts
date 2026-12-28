import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import * as esm from "@rooqx-pay/core/operations";
const require=createRequire(import.meta.url);
describe("built read-only operations contract",()=>{
  it("loads ESM/CJS without connecting and returns fixed safe result for invalid input",async()=>{
    const cjs=require("@rooqx-pay/core/operations") as typeof esm;
    for(const module of [esm,cjs]){
      expect(typeof module.doctorInstallation).toBe("function");
      const result=await module.doctorInstallation(null as never);
      expect(result.checks.map(c=>c.check)).toEqual(["connectivity","runtime_identity","schema_owner","runtime_permissions","migration_history"]);
      expect(result.checks[0]?.reason).toBe("invalid_configuration");
    }
  });
});
