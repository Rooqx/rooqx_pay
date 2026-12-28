import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureAdmission } from "../src/commands/fixture-admission.ts";

test("invalid fixture does not burn a valid signed body; exact repeat rejected after verification",()=>{
  const admit=fixtureAdmission(),body=Buffer.from('{"fixture":true}');
  assert.equal(admit(body,false),400);
  assert.equal(admit(body,true),204);
  assert.equal(admit(Buffer.from(body),true),409);
  assert.equal(admit(body,false),400);
});
test("one-shot fixture admission is bounded and independent between invocations",()=>{
  const first=fixtureAdmission(),second=fixtureAdmission();
  const body=Buffer.from("fixture");
  assert.equal(first(body,true),204);
  assert.equal(first(Buffer.from("different"),true),400);
  assert.equal(second(body,true),204);
});
