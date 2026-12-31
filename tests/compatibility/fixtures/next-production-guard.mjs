import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makePay } from "./host.mjs";

// Deliberate negative probe in a separate child process. Never change the
// production Next child's environment or its SDK configuration to admit a send.
assert.equal(process.env.NODE_ENV,"production");
const cfg=JSON.parse(readFileSync(process.env.RQXP043_HOST_CONFIG,"utf8"));
assert.throws(()=>makePay(cfg),{code:"VALIDATION_ERROR"},"local/test synthetic checkout must fail closed under production marker");
const deployed={deployment:"deployed",appOrigin:"https://compatibility.example.invalid"};
// A non-loopback reserved name is valid configuration data only. There is
// no HTTP access to this destination and no payment operation in this control.
const safe=makePay(cfg,{...deployed,includeSyntheticStart:false});
try{
  await assert.rejects(safe.sdk.checkout.presentation("unqualified"),{code:"UNSUPPORTED_CAPABILITY"});
  // Only the synthetic binding differs. It must not be admitted in deployed posture.
  assert.throws(()=>makePay(cfg,deployed),{code:"VALIDATION_ERROR"},"deployed posture must deny local-only synthetic binding");
}finally{await safe.close();}
console.log(JSON.stringify({fixture:"installed-production-guard",runtime:process.version,nodeEnv:"production",
  localSyntheticDenied:true,deployedWithoutSyntheticConstructed:true,deployedSyntheticDenied:true,presentationDenied:true}));
