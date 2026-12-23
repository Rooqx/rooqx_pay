import { describe, expect, it } from "vitest";
import { retentionDue } from "../../src/orchestration/privacy/policy";
import { authorizeRights } from "../../src/orchestration/privacy/rights";
import { createCleanupProcessor } from "../../src/orchestration/reconciliation/cleanup";
import type { WorkContext } from "../../src/orchestration/reconciliation/runner";

const hour=3600000;
const scope={installationId:"installation-a",projectId:"project-a",environment:"test" as const,customerId:"customer-a"};
describe("privacy policy",()=>{
  it("never invents a financial or network retention period",()=>{
    expect(retentionDue("financial",0,0)).toBeNull();
    expect(retentionDue("network",0,0)).toBeNull();
    expect(retentionDue("network",0,0,900000)).toBe(900000);
  });
  it("caps diagnostics at 30 days but honors completion-based cache expiry",()=>{
    expect(retentionDue("diagnostic",0,40*24*hour)).toBe(30*24*hour);
    expect(retentionDue("cache",0,10*hour)).toBe(10*hour);
    expect(retentionDue("cache",0,100*hour)).toBe(100*hour);
  });
  it("rejects forged scope, other customers, and insufficient privilege",async()=>{
    const verified={...scope,requesterId:"requester",operatorId:"operator",permissions:["access" as const]};
    const authorize=async()=>verified;
    await expect(authorizeRights(authorize,scope,"access")).resolves.toEqual(verified);
    await expect(authorizeRights(authorize,{...scope,customerId:"other"},"access")).rejects.toThrow();
    await expect(authorizeRights(authorize,{...scope,environment:"live"},"access")).rejects.toThrow();
    await expect(authorizeRights(authorize,scope,"erase")).rejects.toThrow();
    await expect(authorizeRights(async()=>{throw new Error("synthetic-secret");},scope,"access")).rejects.not.toThrow("synthetic-secret");
  });
  it("does not admit work after cancellation or beyond the limit",async()=>{
    const controller=new AbortController();
    let commits=0;
    const processor=createCleanupProcessor({
      async next(){return {kind:"cache",id:"one",dueAt:0};},
      async apply(){return true;},
      async retry(){},
      async backlog(){return {remaining:1,oldestAt:0};}
    });
    const context:WorkContext={...scope,job:{...scope,id:"lease",owner:"worker",generation:"1",nextClass:0},limit:2,deadline:Date.now()+1000,signal:controller.signal,
      commit:async (fn)=>{commits++;return fn({} as never);}
    };
    expect(await processor.work(context)).toMatchObject({processed:2,healed:2});
    controller.abort();
    expect(await processor.work(context)).toMatchObject({processed:0,error:"deadline"});
    expect(commits).toBe(2);
  });
});

it("records a retry without exposing a raw diagnostic error, then admits unrelated work",async()=>{
  const controller=new AbortController();
  let attempt=0;
  const retries:string[]=[];
  const processor=createCleanupProcessor({
    async next(){return {kind:"diagnostic",id:String(++attempt),dueAt:0};},
    async apply(_tx,_scope,target){if(target.id==="1") throw new Error("synthetic-secret-url-canary");return true;},
    async retry(_tx,_scope,target){retries.push(target.id);},
    async backlog(){return {remaining:1,oldestAt:0};}
  });
  const context:WorkContext={...scope,job:{...scope,id:"lease",owner:"worker",generation:"1",nextClass:0},
    limit:2,deadline:Date.now()+1000,signal:controller.signal,commit:fn=>fn({} as never)};
  const result=await processor.work(context);
  expect(result).toEqual({processed:2,healed:1,skipped:0,error:"partial_failure"});
  expect(retries).toEqual(["1"]);
  expect(JSON.stringify(result)).not.toContain("synthetic-secret-url-canary");
});

it("snapshots requested scope across asynchronous verification",async()=>{
  const mutable={...scope};
  const actor={...scope,customerId:"other",requesterId:"requester",operatorId:"operator",permissions:["access" as const]};
  await expect(authorizeRights(async()=>{mutable.customerId="other";return actor;},mutable,"access")).rejects.toThrow();
});

import { restoreSuppressions, type SuppressionJournal } from "../../src/orchestration/privacy/suppression";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import type { ApprovedErasure } from "../../src/orchestration/privacy/requests";

it("C1 restore pages a pinned scope, copies records before callbacks, and rejects bad pages or abort",async()=>{
  const key={installationId:"installation-a",projectId:generateUuidV7(),environment:"test" as "test"|"live"};
  const a={...key,customerId:generateUuidV7(),requestId:generateUuidV7(),requesterId:generateUuidV7(),
    operatorId:generateUuidV7(),reviewerId:generateUuidV7(),jurisdiction:"NG",dueAt:new Date().toISOString(),
    copyRefs:[generateUuidV7()],recipientRefs:[],exceptionRefs:[]};
  const approvals:ApprovedErasure[]=Array.from({length:101},()=>({...a,requestId:generateUuidV7()})).sort((x,y)=>x.requestId.localeCompare(y.requestId));
  const originalIds=approvals.map(x=>x.requestId),seen:string[]=[];
  const controller=new AbortController();
  const journal:SuppressionJournal={async record(){},async contains(){return false;},async page(scope,after,limit){
    expect(scope.environment).toBe("test");
    key.environment="live";Reflect.set(scope,"environment","live");
    return approvals.filter(x=>after===null||x.requestId>after).slice(0,limit);
  }};
  await restoreSuppressions(journal,key,async record=>{
    seen.push(record.requestId);Reflect.set(record,"environment","live");record.requestId=generateUuidV7();
  },controller.signal);
  expect(seen).toEqual(originalIds);
  const valid={...key,environment:"test" as const};
  await expect(restoreSuppressions({...journal,async page(){throw Error("synthetic-private-canary");}},valid,async()=>{},controller.signal)).rejects.not.toThrow("synthetic-private-canary");
  await expect(restoreSuppressions({...journal,async page(){return [{...a,environment:"live"}];}},valid,async()=>{},controller.signal)).rejects.toThrow();
  await expect(restoreSuppressions({...journal,async page(){controller.abort();return [];}},valid,async()=>{},controller.signal)).rejects.toThrow();
});

it("C4 rejects an entire invalid page before any restore callback",async()=>{
  const key={installationId:"installation-a",projectId:generateUuidV7(),environment:"test" as const};
  const a={...key,customerId:generateUuidV7(),requestId:generateUuidV7({timestampMs:1000}),requesterId:generateUuidV7(),
    operatorId:generateUuidV7(),reviewerId:generateUuidV7(),jurisdiction:"NG",dueAt:new Date().toISOString(),
    copyRefs:[],recipientRefs:[],exceptionRefs:[]};
  const later={...a,requestId:generateUuidV7({timestampMs:1001})};
  const applied:string[]=[];
  for(const invalid of [{...later,environment:"live" as const},{...later,requestId:a.requestId}]) {
    const journal:SuppressionJournal={async record(){},async contains(){return false;},async page(){return [a,invalid];}};
    const result=await restoreSuppressions(journal,key,async x=>{applied.push(x.requestId);},new AbortController().signal)
      .then(()=>null,(e:unknown)=>e);
    expect(result).toMatchObject({code:"OUTCOME_UNKNOWN"});
    expect(applied).toEqual([]);
  }
});
