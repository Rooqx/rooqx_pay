import { beforeEach, expect, test, vi } from "vitest";
import { runRepair, repairClasses, type RepairProcessors, type WorkCounts } from "../../src/orchestration/reconciliation/runner";
import type { RepairDb, RepairTx } from "../../src/orchestration/reconciliation/leases";

// This seam tests admission accounting only. It does not model PostgreSQL lease safety.
const state=vi.hoisted(()=>({finish:vi.fn(), write:vi.fn()}));
vi.mock("../../src/orchestration/reconciliation/leases",()=>({
  acquireLease:async()=>({id:"job",owner:"owner",generation:"1",nextClass:0}),
  heartbeat:async()=>true,
  releaseLease:state.finish,
  withFence:async(_db:unknown,_leases:unknown,work:(tx:RepairTx)=>Promise<unknown>)=>work({
    db:{updateTable:()=>({set:()=>({where:()=>({execute:async()=>{}})})})},
    readClockTimestamp:async()=>new Date()
  } as unknown as RepairTx)
}));
beforeEach(()=>{
  state.finish.mockReset().mockResolvedValue(true);
  state.write.mockReset().mockResolvedValue(undefined);
});
const scope={projectId:"synthetic",environment:"test" as const};
const db={} as RepairDb;
const idle:WorkCounts={processed:0,healed:0,skipped:0,error:null};
const active:WorkCounts={processed:1,healed:1,skipped:0,error:null};
const options=()=>({deadline:Date.now()+30000,requestMs:1000,reserveMs:1000,
  backlogStore:{write:state.write,read:async()=>null}});
function processors(results:Partial<Record<typeof repairClasses[number],WorkCounts>>, order:string[]):RepairProcessors {
  return Object.fromEntries(repairClasses.map(kind=>[kind,{
    async work(){order.push(kind);return results[kind]??idle;},
    async backlog(){return {remaining:results[kind]?100:0,oldestAt:results[kind]?0:null};}
  }])) as unknown as RepairProcessors;
}

test("F19 all five busy classes receive five admissions in the default sweep",async()=>{
  const order:string[]=[];
  const p=processors({inbox:active,money:active,subscriptions:active,hooks:active,cleanup:active},order);
  const report=await runRepair(db,scope,p,options());
  expect(report.processed).toBe(25);
  expect(order.slice(0,5)).toEqual(repairClasses);
  for(const kind of repairClasses) expect(report.byClass[kind].processed).toBe(5);
});
test("F19 verified empty neighbors return their unused quota to cleanup",async()=>{
  const order:string[]=[];
  const report=await runRepair(db,scope,processors({cleanup:active},order),options());
  expect(report.processed).toBe(25);
  expect(order).toHaveLength(29);
  for(const kind of repairClasses.slice(0,4)) expect(order.filter(k=>k===kind)).toHaveLength(1);
});
test("F19 a paused class consumes one uncertain admission; idle probes do not consume quota",async()=>{
  const order:string[]=[];
  const report=await runRepair(db,scope,processors({money:{...idle,deferred:1,error:"unavailable"},cleanup:active},order),options());
  expect(report.processed).toBe(24);
  expect(report.deferred).toBe(1);
  expect(report.remaining).toBe(200);
  expect(report.error).toBe("partial_failure");
  expect(order).toHaveLength(28);
});
test("F30 failed history keeps the durable sweep from recording a successful completion",async()=>{
  const report=await runRepair(db,scope,processors({},[]),{...options(),coverage:async()=>({...idle,error:"unavailable"})});
  expect(report.coverageError).toBe("unavailable");
  expect(state.finish).toHaveBeenCalledWith(db,expect.anything(),expect.objectContaining({error:"unavailable"}));
});

test("F30 a completed operator review remains separate from scheduler failure",async()=>{
  const report=await runRepair(db,scope,processors({},[]),{...options(),coverage:async()=>({...active,healed:0,error:"review"})});
  expect(report.coverageError).toBe("review");
  expect(state.finish).toHaveBeenCalledWith(db,expect.anything(),expect.objectContaining({error:null}));
});

test("F19 stop admitting at the earlier full-request and commit reserve cutoff",async()=>{
  vi.useFakeTimers();
  try {
    const started=Date.now();
    const order:string[]=[];
    const p=processors({inbox:active,cleanup:active},order);
    const initial=p.inbox.work;
    p.inbox.work=async context=>{
      const result=await initial(context);
      vi.setSystemTime(started+18000);
      return result;
    };
    const report=await runRepair(db,scope,p,{...options(),deadline:started+30000,requestMs:10000,reserveMs:2000});
    expect(order).toEqual(["inbox"]);
    expect(report).toMatchObject({processed:1,error:"deadline",remaining:200});
  } finally {vi.useRealTimers();}
});

test("F19 error, deferred and skipped probes spend admission; idle and history probes are bounded",async()=>{
  const order:string[]=[];
  const report=await runRepair(db,scope,processors({
    inbox:{...idle,error:"unavailable"},
    money:{...idle,deferred:1},
    subscriptions:{...idle,skipped:1},
    cleanup:active
  },order),{...options(),coverage:async()=>{order.push("coverage");return idle;}});
  expect(report.processed+report.skipped+report.deferred).toBe(24); // one error also spent admission
  expect(report.byClass.inbox.error).toBe("unavailable");
  expect(report.byClass.money.deferred).toBe(1);
  expect(report.byClass.subscriptions.skipped).toBeGreaterThan(0);
  expect(order.filter(k=>k==="inbox")).toHaveLength(1);
  expect(order.filter(k=>k==="money")).toHaveLength(1);
  expect(order.filter(k=>k==="hooks")).toHaveLength(1);
  expect(order.filter(k=>k==="coverage")).toHaveLength(1);
  expect(order).toHaveLength(27);
});
