import {test} from "node:test";
import assert from "node:assert/strict";
import {assertProjection} from "../../packages/core/test/integration/rqxp044-restore/projection.ts";

test("nonempty exact projection rejects empty, other-customer, amount/currency, status and private field controls",()=>{
  const expected=[{id:"fixture-buyer",amount_minor:"9007199254740993",currency:"USD",status:"succeeded",refund_status:"none",dispute_status:"none"}];
  assert.doesNotThrow(()=>assertProjection(expected,expected));
  const fact=expected[0];
  for(const bad of [[],[{...fact,id:"fixture-other"}],[...expected,{...fact,id:"fixture-other"}],
    [{...fact,amount_minor:"9007199254740992"}],[{...fact,amount_minor:9007199254740992}],[{...fact,currency:"EUR"}],
    [{...fact,status:"pending"}],[{...fact,refund_status:"partial"}],[{...fact,contact_ciphertext:"synthetic-private"}]])
    assert.throws(()=>assertProjection(bad,expected),/export projection/);
  assert.throws(()=>assertProjection([],[]),/export projection/);
});
