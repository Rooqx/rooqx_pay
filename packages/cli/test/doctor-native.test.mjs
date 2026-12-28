import assert from "node:assert/strict";
import {test} from "node:test";
import {registerHooks} from "node:module";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
globalThis.CLI_VERSION="0.0.0";
const hooks=registerHooks({resolve(specifier,context,next){
  if(specifier.startsWith(".")&&!/\.[a-z]+$/i.test(specifier)&&context.parentURL?.includes("/packages/cli/src/commands/"))
    return next(specifier+".ts",context);
  return next(specifier,context);
}});
const {doctor}=await import("../src/commands/doctor.ts");
hooks.deregister();
function fixture(work){
  const root=mkdtempSync(join(tmpdir(),"rqxp-doctor-native-"));
  try{work(root);}finally{rmSync(root,{recursive:true,force:true});}
}
const get=(result,name)=>result.data.checks.find(check=>check.check===name);
test("installed diagnostic configuration is not installed health or authorization",()=>fixture(root=>{
  const key=Buffer.alloc(32,11).toString("base64"),env={RQXP_ENVIRONMENT:"test",ENCRYPTION_KEY:key};
  const local=doctor(root,env),installed=doctor(root,env,undefined,true);
  assert.equal(local.code,"UNAVAILABLE");assert.equal(installed.code,"UNAVAILABLE");
  assert.equal(get(local,"mode").status,"pass");assert.equal(get(local,"keyring").status,"pass");
  for(const field of ["mode_configuration","keyring_configuration"])assert.equal(get(installed,field).status,"pass");
  for(const field of ["mode","keyring","account","signing","plan_drift","admin_posture","scheduler_authentication","last_successful_run"])
    assert.equal(get(installed,field).status,"unavailable");
  assert.ok(!JSON.stringify(installed).includes(key));
}));
test("qualified sweep is displayed narrowly; other authority remains unavailable",()=>fixture(root=>{
  const outcome=doctor(root,{}, {checks:[],sweep:{check:"last_successful_run",status:"pass",reason:"recent_committed_success"}},true);
  assert.equal(get(outcome,"last_successful_run").status,"pass");
  assert.equal(get(outcome,"scheduler_authentication").status,"unavailable");
  assert.equal(get(outcome,"diagnostics_authority").status,"unavailable");
  assert.equal(outcome.code,"UNAVAILABLE");
}));
test("denied sweep is separate from unavailable and failure",()=>fixture(root=>{
  const denied=doctor(root,{}, {checks:[],sweep:{status:"denied"}},true);
  assert.equal(get(denied,"last_successful_run").status,"denied");
  assert.equal(denied.code,"FAILED");
  const failed=doctor(root,{RQXP_ENVIRONMENT:"unknown"},undefined,true);
  assert.equal(get(failed,"mode").status,"fail");
  assert.equal(failed.code,"CONFIG_INVALID");
}));
