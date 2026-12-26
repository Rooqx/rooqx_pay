import { expect,test } from "vitest";
import { conversionHash,snapshotConversionApproval,type ConversionApproval } from "../../../src/domain/checkout/conversion";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";

function approval():ConversionApproval {
  const projectId=id(),binding={projectId,environment:"test" as const,accountId:id(),provider:"stripe" as const,merchantRef:"synthetic-merchant"};
  return {projectId,environment:"test",customerId:id(),orderId:id(),sessionId:id(),revisionId:id(),revisionHash:"a".repeat(64),
    trialClaimId:id(),subscriptionId:id(),trialEnd:"2027-01-01T00:00:00.000001Z",planKey:"pro",originalPlanRevisionId:id(),
    planRevisionId:id(),planHash:"b".repeat(64),amountMinor:"9007199254740993",currency:"USD",binding,remoteCustomerId:"synthetic-customer",
    credentialVersion:1,route:{method:"card",region:"US",apiVersion:"synthetic_v1"},commandKey:id(),consentId:id(),actorRef:"server",
    correlationId:id(),operation:"subscription.convert",policy:"bounded_preexpiry_v1",explicitConsent:true,noRecurringDebits:true,
    allowOverlap:false,changePolicy:"original",credentialEvidence:{binding:{...binding},purpose:"api",version:1,source:"environment",
      status:"verified",verifiedAt:"2026-12-31T23:00:00.000000Z",expiresAt:"2027-01-01T00:01:00.000000Z"}};
}
test("hash binds exact consent, scope, order, terms and microsecond policy; only freshness and correlation may change",()=>{
  const a=approval(), h=conversionHash(a);
  expect(h).toMatch(/^[a-f0-9]{64}$/);
  expect(conversionHash({...a,correlationId:id(),credentialEvidence:{...a.credentialEvidence,verifiedAt:"2026-12-31T23:01:00.000000Z"}})).toBe(h);
  for(const changed of [{trialEnd:"2027-01-01T00:00:00.000002Z"},{consentId:id()},{commandKey:id()},{orderId:id()},
    {sessionId:id()},{planRevisionId:id()},{actorRef:"another"},{amountMinor:"9007199254740994"},{allowOverlap:true},
    {route:{...a.route,region:"GB"}},{remoteCustomerId:"other"},{revisionHash:"c".repeat(64)}]) {
    expect(conversionHash({...a,...changed} as ConversionApproval)).not.toBe(h);
  }
  const snapshot=snapshotConversionApproval(a); a.binding.merchantRef="changed";
  expect(snapshot.binding.merchantRef).toBe("synthetic-merchant");
});
test("rejects untrusted shapes, wrong operation, recurring permission, live scope, imprecise timestamp or stale proof shape",()=>{
  const a=approval();
  for(const changed of [{operation:"trial.convert"},{policy:"strict_terminal_v1"},{environment:"live"},{explicitConsent:false},
    {noRecurringDebits:false},{trialEnd:"2027-01-01T00:00:00.000Z"},{trialEnd:"2027-02-30T00:00:00.000000Z"},
    {amountMinor:100},{credentialEvidence:{...a.credentialEvidence,status:"unknown"}},{credentialVersion:2},
    {metadata:{conversion:true}},{binding:{...a.binding,accountId:id()}}]) {
    expect(()=>snapshotConversionApproval({...a,...changed})).toThrow();
  }
});
