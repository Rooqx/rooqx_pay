import { expect, test } from "vitest";
import { refundCapacity, transitionRefund } from "../../../../src/domain/refunds/policy";

test("T03: a confirmation replaces its reservation, leaving exactly 55 minor units", () => {
  expect(refundCapacity(100n, [{amount:25n,status:"succeeded"},{amount:20n,status:"uncertain"}])).toEqual({confirmed:25n,reserved:20n,remaining:55n});
  expect(refundCapacity(100n, [{amount:25n,status:"succeeded"},{amount:20n,status:"succeeded"}])).toEqual({confirmed:45n,reserved:0n,remaining:55n});
});
test("every unresolved state holds capacity; only definitive failure releases it", () => {
  for (const status of ["pending","sending","processing","uncertain","needs_attention"] as const)
    expect(refundCapacity(100n, [{amount:60n,status}]).remaining).toBe(40n);
  expect(refundCapacity(100n, [{amount:60n,status:"failed"}]).remaining).toBe(100n);
});
test("invalid totals, nonpositive principal and reversed refunds block ordinary capacity", () => {
  for (const amount of [0n,-1n,9223372036854775808n])
    expect(() => refundCapacity(amount, [])).toThrow();
  for (const rows of [[{amount:101n,status:"pending" as const}], [{amount:0n,status:"failed" as const}], [{amount:1n,status:"reversed" as const}]])
    expect(() => refundCapacity(100n, rows)).toThrow();
});
test("late verified success survives rejection, while duplicate or stale negatives cannot erase success", () => {
  expect(transitionRefund("failed", "succeeded")).toEqual({status:"succeeded",review:true});
  expect(transitionRefund("succeeded", "failed")).toEqual({status:"succeeded",review:true});
  expect(transitionRefund("succeeded", "processing")).toEqual({status:"succeeded",review:false});
  expect(transitionRefund("failed", "failed")).toEqual({status:"failed",review:false});
});
test("seed 15015: reordered observations match an independent serial capacity model", () => {
  let seed=15015;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  for(let run=0;run<100;run++) {
    let status:"pending"|"processing"|"uncertain"|"needs_attention"|"succeeded"|"failed"="pending";
    let confirmed=false, rejected=false;
    for(let step=0;step<20;step++) {
      const evidence=(["processing","uncertain","needs_attention","failed","succeeded"] as const)[random()%5]!;
      confirmed ||= evidence==="succeeded";
      rejected ||= evidence==="failed";
      status=transitionRefund(status,evidence).status as typeof status;
      const model=confirmed?{confirmed:60n,reserved:0n,remaining:40n}:rejected?
        {confirmed:0n,reserved:0n,remaining:100n}:{confirmed:0n,reserved:60n,remaining:40n};
      expect(refundCapacity(100n,[{amount:60n,status}])).toEqual(model);
    }
  }
});
