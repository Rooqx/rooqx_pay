import { expect,test } from "vitest";
import { correlateConversionGraph } from "../../../src/domain/settlement";
import { graphMatchesHint } from "../../../src/orchestration/reconciliation/conversion";
import type { ConversionReadRequest,ConversionCaptureGraph } from "../../../src/infra/providers/contract";
const req:ConversionReadRequest={projectId:"project",environment:"test",accountId:"acct",merchantRef:"merchant",reference:"ref",requestKey:"key",
  attemptId:"a",remoteCustomerId:"customer",providerPlanId:"price",amountMinor:"9007199254740993",currency:"USD",
  route:{method:"card",region:"US",apiVersion:"synthetic"},dispatchCredentialVersion:1};
const graph:ConversionCaptureGraph={kind:"captured_first_invoice",scope:{projectId:"project",environment:"test",accountId:"acct",merchantRef:"merchant",provider:"stripe",apiVersion:"synthetic"},
  session:{id:"session",reference:"ref",requestKey:"key",customerId:"customer",subscriptionId:"sub"},subscription:{id:"sub",customerId:"customer",itemId:"item",noFutureDebits:true},
  item:{id:"item",subscriptionId:"sub",providerPlanId:"price",quantity:1},invoice:{id:"invoice",subscriptionId:"sub",customerId:"customer",itemId:"item",intentId:"intent",
    reason:"subscription_create",paid:true,prorated:false,amountMinor:req.amountMinor,currency:"USD",periodStart:"2027-01-01T00:00:00.000001Z",periodEnd:"2027-02-01T00:00:00.000001Z"},
  intent:{id:"intent",invoiceId:"invoice",customerId:"customer",chargeId:"capture"},charge:{id:"capture",intentId:"intent",customerId:"customer",captured:true,amountMinor:req.amountMinor,
    currency:"USD",capturedAt:"2027-01-01T00:00:00.000001Z"}};
test("exact first-invoice relation, request key, amounts, item and capture cannot be inferred from metadata",()=>{
  expect(correlateConversionGraph(req,graph)).toEqual(graph);
  for(const fault of [{scope:{...graph.scope,accountId:"other"}},{session:{...graph.session,requestKey:"wrong"}},
    {subscription:{...graph.subscription,noFutureDebits:false}},{item:{...graph.item,quantity:2}},
    {invoice:{...graph.invoice,reason:"subscription_cycle"}},{invoice:{...graph.invoice,prorated:true}},
    {invoice:{...graph.invoice,periodEnd:undefined}},{intent:{...graph.intent,chargeId:"other"}},
    {charge:{...graph.charge,amountMinor:"9007199254740992"}},{charge:{...graph.charge,capturedAt:graph.invoice.periodEnd}}]) {
    expect(correlateConversionGraph(req,{...graph,...fault})).toBeUndefined();
  }
});
test("hint may locate the original graph but cannot contradict known first invoice or account",()=>{
  const hint={schemaVersion:1 as const,source:"verified_webhook" as const,provider:"stripe" as const,merchantRef:"merchant",environment:"test" as const,apiVersion:"synthetic",
    resource:"subscription" as const,reference:"invoice",observedAt:0,effectiveAt:0,ids:{invoice:"invoice",subscription:"sub"}};
  expect(graphMatchesHint(graph,hint)).toBe(true);
  expect(graphMatchesHint(graph,{...hint,ids:{...hint.ids,invoice:"renewal"}})).toBe(false);
  expect(graphMatchesHint(graph,{...hint,merchantRef:"other"})).toBe(false);
});

test("only explicit qualified partial proof can preserve money without creating a valid coverage graph",()=>{
  const {periodEnd,...invoice}=graph.invoice;
  void periodEnd;
  const partial={...graph,kind:"captured_first_invoice_pending_coverage",invoice};
  expect(correlateConversionGraph(req,partial)).toEqual(partial);
  expect(correlateConversionGraph(req,{...partial,kind:"captured_first_invoice"})).toBeUndefined();
  expect(correlateConversionGraph(req,{...partial,charge:undefined})).toBeUndefined();
  expect(correlateConversionGraph(req,{...partial,scope:{...partial.scope,accountId:"foreign"}})).toBeUndefined();
  expect(correlateConversionGraph(req,{...partial,invoice:graph.invoice})).toBeUndefined();
  const invalid={...partial,invoice:{...invoice,periodEnd:invoice.periodStart}};
  expect(correlateConversionGraph(req,invalid)).toEqual(invalid);
});
