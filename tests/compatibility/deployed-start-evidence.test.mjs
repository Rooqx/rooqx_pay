import assert from "node:assert/strict";
import { test } from "node:test";
import { requirePositiveDeployedStart } from "./fixtures/deployed-start-evidence.mjs";
test("a real unavailable deployed observation fails the positive gate rather than inheriting the negative pass",()=>{
  const runtime="v22.14.0";
  const receipt={fixture:"deployed-positive-start-probe",framework:"next-deployed",runtime,posture:"deployed/test",presentationStatus:503,startStatus:503,retryStatus:503,providerSends:0};
  assert.throws(()=>requirePositiveDeployedStart(JSON.stringify(receipt),runtime),/observed HTTP 503; protected POST 503; provider sends 0/);
  assert.throws(()=>requirePositiveDeployedStart("",runtime),/missing\/ambiguous/);
  assert.throws(()=>requirePositiveDeployedStart(JSON.stringify(receipt),"v24.24.0"),/runtime mismatch/);
  assert.throws(()=>requirePositiveDeployedStart(JSON.stringify({...receipt,presentationStatus:200,startStatus:303,providerSends:1}),runtime),/financial oracle not installed/);
});
