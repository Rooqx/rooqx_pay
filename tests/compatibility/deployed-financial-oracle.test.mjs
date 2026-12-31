import assert from "node:assert/strict";
import { test } from "node:test";
import { assertDeployedFinancialEvidence } from "./fixtures/deployed-financial-oracle.mjs";
test("financial oracle rejects omitted, duplicated or mismatched independent effects",()=>{
  const expected={projectId:"p",customerId:"c",accountId:"a",orderReference:"order",sessionId:"sess",receiptId:"receipt",authority:{order:JSON.stringify(["a","at","a".repeat(64)]),attempt:"a".repeat(64),totals:{sessions:1,mutations:1,captured:1}}};
  const scope={project_id:"p",environment:"test",customer_id:"c"};
  const e={payments:[{...scope,id:"payment",order_id:"o",revision_id:"r",attempt_id:"at",account_id:"a",currency:"USD",amount_minor:"100",status:"succeeded",capture_id:"ch",captured_at:new Date(1000)}],
    attempts:[{...scope,id:"at",account_id:"a",order_id:"o",revision_id:"r",session_id:"sess",reference:"ref",remote_session_id:"cs",remote_intent_id:"pi",attempts:1}],
    orders:[{...scope,order_id:"o",revision_id:"r",external_ref:"order",session_id:"sess",amount_minor:"100",currency:"USD",session_state:"completed"}],
    facts:[{...scope,account_id:"a",kind:"checkout_dispatch",payment_id:"payment",facts:{version:1,operationId:"at",requestKey:"ref",digest:"a".repeat(64)}}],
    receipts:[{...scope,id:"receipt",order_id:"o",payment_id:"payment"}],grants:[{...scope,id:"grant",receipt_id:"receipt",payment_id:"payment",feature_key:"download",valid_from:new Date(),valid_until:null,revoked_at:null}],outbox:[{project_id:"p",environment:"test",receipt_id:"receipt",destination:"sdk",state:"delivered",delivery_key:"key"}],
    effects:{captures:1,capturedMinor:"100",receipts:1,grants:1,purchaseCreditBuckets:0,refunds:0,hooks:1}};
  const remote={created:1,charge:"ch",reference:"ref",session:"cs",intent:"pi",mutations:1,reads:1,captured:1,operationId:"at",wireDigest:"a".repeat(64)};
  const recipient=[{receiptId:"receipt",projectId:"p",environment:"test",destination:"sdk",deliveryKey:"key"}];
  assert.equal(assertDeployedFinancialEvidence(e,remote,recipient,expected).captures,1);
  for(const [data,provider,delivery] of [
    [{...e,effects:{...e.effects,grants:0}},remote,recipient],[{...e,effects:{...e.effects,receipts:2}},remote,recipient],
    [e,{...remote,mutations:2},recipient],[e,{...remote,charge:"wrong"},recipient],[e,remote,[]],
    [e,remote,[...recipient,...recipient]],[e,remote,[{...recipient[0],receiptId:"wrong"}]],
    [{...e,facts:[]},remote,recipient],
    [{...e,attempts:[{...e.attempts[0],session_id:"wrong"}]},remote,recipient],
    [{...e,attempts:[{...e.attempts[0],order_id:"wrong"}]},remote,recipient],
    [{...e,facts:[{...e.facts[0],customer_id:"wrong"}]},remote,recipient],
    [{...e,facts:[{...e.facts[0],facts:{...e.facts[0].facts,digest:"b".repeat(64)}}]},remote,recipient],
    [e,remote,[{...recipient[0],deliveryKey:"wrong"}]],
    [{...e,receipts:[]},remote,recipient],[{...e,grants:[{...e.grants[0],feature_key:"wrong"}]},remote,recipient],
    [{...e,outbox:[{...e.outbox[0],delivery_key:"wrong"}]},remote,recipient]
  ]) assert.throws(()=>assertDeployedFinancialEvidence(data,provider,delivery,expected));
  // Every identity in the joined graph is independently indispensable.
  for(const [table,fields] of Object.entries({
    payments:["project_id","environment","customer_id","order_id","revision_id","attempt_id","account_id","currency","amount_minor","status","capture_id","captured_at"],
    attempts:["project_id","environment","customer_id","order_id","revision_id","session_id","account_id","reference","remote_session_id","remote_intent_id","attempts"],
    orders:["project_id","environment","customer_id","order_id","revision_id","external_ref","session_id","amount_minor","currency","session_state"],
    facts:["project_id","environment","customer_id","account_id","payment_id","kind"],
    receipts:["project_id","environment","customer_id","id","order_id","payment_id"],
    grants:["project_id","environment","customer_id","receipt_id","payment_id","feature_key","valid_from","valid_until","revoked_at"],
    outbox:["project_id","environment","receipt_id","destination","state","delivery_key"]
  })){
    for(const field of fields){
      for(const value of [undefined,"wrong"]){
        const data=structuredClone(e);data[table][0][field]=value;
        assert.throws(()=>assertDeployedFinancialEvidence(data,remote,recipient,expected),table+"."+field+" "+String(value));
      }
    }
    assert.throws(()=>assertDeployedFinancialEvidence({...e,[table]:[]},remote,recipient,expected),table+" missing");
    assert.throws(()=>assertDeployedFinancialEvidence({...e,[table]:[...e[table],...e[table]]},remote,recipient,expected),table+" duplicate");
  }
  for(const field of ["version","operationId","requestKey","digest"])for(const value of [undefined,"wrong"]){
    const data=structuredClone(e);data.facts[0].facts[field]=value;
    assert.throws(()=>assertDeployedFinancialEvidence(data,remote,recipient,expected),"wire "+field);
  }
  for(const field of ["created","charge","reference","session","intent","mutations","reads","captured","operationId","wireDigest"])for(const value of [undefined,"wrong"])
    assert.throws(()=>assertDeployedFinancialEvidence(e,{...remote,[field]:value},recipient,expected),"provider "+field);
  for(const field of ["receiptId","projectId","environment","destination","deliveryKey"])for(const value of [undefined,"wrong"])
    assert.throws(()=>assertDeployedFinancialEvidence(e,remote,[{...recipient[0],[field]:value}],expected),"recipient "+field);
  for(const field of ["order","attempt","totals"])for(const value of [undefined,"wrong"])
    assert.throws(()=>assertDeployedFinancialEvidence(e,remote,recipient,{...expected,authority:{...expected.authority,[field]:value}}),"authority "+field);

});
