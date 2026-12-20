import { expect, test } from "vitest";
import { observationEligibility, observationSchedule, workWindow } from "../../../src/orchestration/reconciliation/policy";
const minute = 60000;
test("F19 checkpoints follow first uncertainty, skip elapsed offsets and escalate without failure",()=>{
  expect(observationSchedule(0, 6*minute, 0)).toEqual({nextAt:20*minute,providerAt:20*minute,reviewAt:72*60*minute,escalate:false});
  expect(observationSchedule(0, 72*60*minute, 0)).toEqual({nextAt:96*60*minute,providerAt:96*60*minute,reviewAt:72*60*minute,escalate:true});
  expect(observationSchedule(0, 72*60*minute, 0, 48*60*minute)).toEqual({nextAt:120*60*minute,providerAt:120*60*minute,reviewAt:72*60*minute,escalate:true});
});
test("retry hints and jitter never replay elapsed checkpoints",()=>{
  expect(observationSchedule(0, 19*minute, 1000, undefined, 5*minute).nextAt).toBe(24*minute+1000);
});
test("a 30-second platform budget stops admission at 21 seconds or earlier for reserve",()=>{
  expect(workWindow(0,30000,10000,2000)).toBe(18000);
  expect(workWindow(0,30000,1000,2000)).toBe(21000);
});

import { awaitCancellation } from "../../../src/orchestration/reconciliation/policy";
test("cancellation returns even if an injected operation ignores its signal",async()=>{
  const controller=new AbortController();
  let resolve!:(n:number)=>void;
  const operation=new Promise<number>(r=>{resolve=r;});
  const waiting=awaitCancellation(operation,controller.signal);
  controller.abort();
  await expect(waiting).rejects.toThrow("Repair cancelled");
  resolve(42);
});

test("Independent F19 review wakeup precedes provider cooldown and jitter without authorizing an early read",()=>{
  const hour=60*minute;
  const delayed=observationSchedule(0,71*hour,30000,undefined,6*hour);
  expect(delayed).toMatchObject({nextAt:72*hour,reviewAt:72*hour,providerAt:77*hour+30000,escalate:false});
  // Review at 72h is local only: the saved provider timestamp is still in the future.
  expect(observationEligibility(delayed,72*hour-1)).toEqual({escalate:false,providerDue:false});
  expect(observationEligibility(delayed,72*hour)).toEqual({escalate:true,providerDue:false});
  expect(observationEligibility(delayed,delayed.providerAt-1)).toEqual({escalate:true,providerDue:false});
  expect(observationEligibility(delayed,delayed.providerAt)).toEqual({escalate:true,providerDue:true});
  const afterRead=observationSchedule(0,delayed.providerAt,0,48*hour);
  expect(afterRead).toMatchObject({nextAt:delayed.providerAt+48*hour,reviewAt:72*hour,
    providerAt:delayed.providerAt+48*hour,escalate:true});
  expect(observationSchedule(0,71*hour,30000)).toMatchObject({
    nextAt:72*hour,reviewAt:72*hour,providerAt:72*hour+30000,escalate:false
  });
});
