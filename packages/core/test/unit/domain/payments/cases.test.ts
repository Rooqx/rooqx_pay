import { expect, test } from "vitest";
import { caseTransition, adjustmentCapacity, caseFactKey, lossIncrement } from "../../../../src/domain/payments/case-policy";

test("final decisions survive late open evidence and contrary finals require reviewed corrections",()=>{
  expect(caseTransition("won","open",false)).toBe("won");
  expect(caseTransition("lost","open",false)).toBe("lost");
  expect(caseTransition("won","lost",false)).toBe("review");
  expect(caseTransition("lost","won",true)).toBe("won");
});
test("outside and local refunds share exact capacity; chargeback principal stays distinct",()=>{
  expect(adjustmentCapacity(100n,25n,20n,10n)).toEqual({remaining:45n,inconsistent:false});
  expect(adjustmentCapacity(100n,70n,20n,30n)).toEqual({remaining:0n,inconsistent:true});
  expect(()=>adjustmentCapacity(100n,-1n,0n,0n)).toThrow();
});
test("equal partials accumulate and proportional loss nets all prior assessments without floating point",()=>{
  expect(lossIncrement(100n,3n,2n,33n)).toBe(33n);
  expect(lossIncrement(100n,3n,3n,66n)).toBe(34n);
  expect(lossIncrement(9007199254740993n,3n,3n,0n)).toBe(9007199254740993n);
  expect(()=>lossIncrement(100n,3n,1n,99n)).toThrow();
});
test("case transition namespaces cannot alias opaque provider IDs or revisions",()=>{
  expect(caseFactKey("dispute","x:y","z")).not.toBe(caseFactKey("dispute","x","y:z"));
  expect(caseFactKey("dispute","x","1")).not.toBe(caseFactKey("chargeback","x","1"));
});

test("an inconsistent baseline stays frozen until an explicit reviewed disposition",()=>{
  expect(caseTransition("review","open",false)).toBe("review");
  expect(caseTransition("review","won",false)).toBe("review");
  expect(caseTransition("review","won",true)).toBe("won");
});
