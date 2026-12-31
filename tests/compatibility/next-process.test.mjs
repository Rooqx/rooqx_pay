import assert from "node:assert/strict";
import { test } from "node:test";
import { launchReadyNext, sanitizeNextOutput } from "./fixtures/next-process.mjs";

test("a failing child emits actual exit and sanitized diagnostic streams, never a readiness pass",async()=>{
  const lines=[],secret="private-fixture-secret-1234";
  await assert.rejects(launchReadyNext({
    executable:process.execPath,args:["-e",`console.log("startup failed");console.error("EADDRINUSE: ${secret} postgresql://owner:password@host/db");process.exit(17)`],
    env:process.env,origin:"http://127.0.0.1:1",privateValues:[secret],timeoutMs:3000,
    report:line=>lines.push(JSON.parse(line))
  }),/did not expose exact route/);
  const final=lines.find(l=>l.label==="next-process-final");
  assert(final);
  assert.equal(final.exitCode,17);
  assert.equal(final.ready,false);
  assert.match(final.stdout,/startup failed/);
  assert.match(final.stderr,/EADDRINUSE/);
  assert(!JSON.stringify(lines).includes(secret));
  assert(!JSON.stringify(lines).includes("owner:password"));
  assert(!lines.some(l=>l.label==="next-route-ready"));
});

test("Next diagnostic sanitizer rejects contextual fixture, capability and database secrets",()=>{
  const capability="aB_0123456789".repeat(4).slice(0,43);
  const raw="failed private-config-value https://example.invalid/checkout/private-token postgresql://owner:password@localhost/db "+ "a".repeat(64)+"\n GET /api/pay/checkout/"+capability+"/start 303";
  const safe=sanitizeNextOutput(raw,["private-config-value"]);
  assert.match(safe,/failed/);
  for(const value of ["private-config-value","private-token","password","a".repeat(64),capability])assert(!safe.includes(value));
  assert.match(safe,/checkout\/\[capability-redacted\]\/start 303/);
});

test("only precise real Next mode and matching denial reason can admit a readiness result",async()=>{
  const {admissionMatches}=await import("./fixtures/next-process.mjs");
  const marker={fixture:"next-runtime-admission",nodeRuntime:"v22.14.0",nodeEnv:"production",deployment:"local",environment:"test",syntheticCheckout:true};
  const reason={fixture:"next-runtime-rejection",validationDenied:true,code:"VALIDATION_ERROR",outcome:"not_applied"};
  const line=(...values)=>values.map(v=>JSON.stringify(v)).join("\n");
  const input={status:500,stdout:line(marker,reason),mode:"next-denial",runtime:"v22.14.0"};
  assert.equal(admissionMatches(input),true);
  for(const bad of [
    {...input,stdout:"unrelated 500"},
    {...input,status:405},
    {...input,stdout:line({...marker,nodeEnv:"development"},reason)},
    {...input,stdout:line({...marker,deployment:"deployed"},reason)},
    {...input,stdout:line(marker,{...reason,code:"INTERNAL_ERROR"})},
    {...input,stdout:line(marker,{...reason,outcome:"unknown"})},
    {...input,runtime:"v24.22.2"}
  ])assert.equal(admissionMatches(bad),false);
  assert.equal(admissionMatches({status:405,stdout:line({...marker,nodeEnv:"development"}),mode:"next-local",runtime:input.runtime}),true);
  const deployed={...marker,deployment:"deployed",syntheticCheckout:false},guard={fixture:"next-deployed-synthetic-denial",code:"VALIDATION_ERROR",outcome:"not_applied"};
  assert.equal(admissionMatches({status:405,stdout:line(deployed,guard),mode:"next-deployed",runtime:input.runtime}),true);
  assert.equal(admissionMatches({status:405,stdout:line(deployed),mode:"next-deployed",runtime:input.runtime}),false);
});

test("pre-issuance origin probe admits only the fixture's fixed-port loopback spellings",async()=>{
  const {trustedNextOrigin}=await import("./fixtures/next-process.mjs");
  const physical="http://127.0.0.1:39123";
  assert.equal(trustedNextOrigin({origin:physical},physical),physical);
  assert.equal(trustedNextOrigin({origin:"http://localhost:39123"},physical),"http://localhost:39123");
  for(const origin of ["http://localhost:39124","http://example.invalid:39123","https://localhost:39123","http://localhost:39123/path","http://localhost:39123?anything","http://another.localhost:39123"])
    assert.throws(()=>trustedNextOrigin({origin},physical),/pre-admitted/);
});
