import assert from "node:assert/strict";
import { test } from "node:test";
import { assertUnsettledCheckout } from "./fixtures/payment-evidence.mjs";

const expected={projectId:"project",customerId:"customer",accountId:"account",merchantRef:"merchant",
  sessionId:"session",orderReference:"order-reference",reference:"reference",amountMinor:"100",currency:"USD"};
const scope={project_id:"project",environment:"test",customer_id:"customer"};
const evidence={
  payments:[{id:"payment",...scope,order_id:"order",revision_id:"revision",account_id:"account",attempt_id:"attempt",
    amount_minor:"100",currency:"USD",status:"pending",capture_id:null,captured_at:null,fee_minor:null,fee_currency:null,refund_status:"none",dispute_status:"none"}],
  attempts:[{id:"attempt",...scope,account_id:"account",order_id:"order",revision_id:"revision",session_id:"session",reference:"reference",
    remote_session_id:"cs_test_compat",remote_intent_id:"pi_compat",remote_item_id:null,state:"usable",attempts:1}],
  orders:[{...scope,session_id:"session",order_id:"order",revision_id:"revision",external_ref:"order-reference",revision:1,
    amount_minor:"100",currency:"USD",mode:"payment",session_state:"open"}],
  facts:[{...scope,account_id:"account",payment_id:"payment",kind:"payment_route",source:"checkout",
    fact_key:JSON.stringify(["payment-route",1,"payment"]),
    facts:{attemptId:"attempt",provider:"stripe",merchantRef:"merchant",
      route:{method:"card",region:"US",apiVersion:"2025-03-31.basil"}}}],
  effects:{captures:0,capturedMinor:"0",receipts:0,grants:0,purchaseCreditBuckets:0,refunds:0,hooks:0}
};
test("one pending approved dispatch candidate is allowed but capture or any financial side effect fails",()=>{
  assert.doesNotThrow(()=>assertUnsettledCheckout(evidence,expected));
  // These are assertion-level synthetic negative controls. No financial rows are mutated.
  const negatives=[
    v=>v.payments.splice(0),v=>v.payments.push({...v.payments[0],id:"duplicate"}),
    v=>v.payments[0].status="succeeded",v=>v.payments[0].capture_id="capture",
    v=>v.payments[0].captured_at=new Date(),v=>v.payments[0].amount_minor="101",
    v=>v.payments[0].account_id="foreign",v=>v.payments[0].environment="live",
    v=>v.payments[0].attempt_id="wrong-attempt",v=>v.attempts[0].attempts=2,
    v=>v.attempts[0].reference="another-reference",v=>v.orders[0].revision=2,
    v=>v.facts.push({...v.facts[0],kind:"capture_observed"}),
    v=>v.facts[0].source="settlement",v=>v.effects.captures=1,
    v=>v.effects.capturedMinor="100",v=>v.effects.receipts=1,v=>v.effects.grants=1,
    v=>v.effects.purchaseCreditBuckets=1,v=>v.effects.refunds=1,v=>v.effects.hooks=1
  ];
  for(const mutate of negatives){
    const bad=structuredClone(evidence);mutate(bad);
    assert.throws(()=>assertUnsettledCheckout(bad,expected),{name:"AssertionError"});
  }
});
