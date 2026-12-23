import { expect, test } from "vitest";
import { Pool } from "pg";
import { startPostgres } from "./postgres";
import { createDatabaseClientFromConfig } from "../../src/infra/database/client";
import { install, provision, roles, financialGraph, insertGraph } from "./owner-integration-fixtures";
import { parseConfig } from "../../src/foundation/config";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";

const schema="capacity_traversal";
async function setup(){
  const h=await startPostgres();
  try{
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${roles.runtime}`});
    const db=()=>createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
    return {h,projectId,pool,db};
  }catch(e){await h.stop();throw e;}
}
import {claimInbox} from "../../src/orchestration/webhooks/inbox";
test("old undated inbox event must progress with repeated younger arrivals",async()=>{
 const {h,projectId,pool,db}=await setup(),client=db();
 try {
  const g=financialGraph(projectId); await insertGraph(h.client,schema,g);
  const scope={projectId,environment:"test" as const,accountId:g.account};
  const original=(await h.client.query(`UPDATE ${schema}.webhook_events SET created_at=now()-interval '1 day', next_reconcile_at=NULL RETURNING id`)).rows[0]!.id;
  let picked=0;
  for(let i=0;i<12;i++){
   await h.client.query(`INSERT INTO ${schema}.webhook_events(id,project_id,environment,account_id,kind,payload_digest,envelope,state,next_reconcile_at)
   VALUES ($1,$2,'test',$3,'observed',$4,'{}','pending',now()-interval '1 second')`,[id(),projectId,g.account,"arrival-"+i]);
   const c=await claimInbox(client,scope);expect(c).toBeDefined();
   if(c!.id===original)picked++;
  }
  console.log({claims:12,oldUndatedPicked:picked});expect(picked).toBe(1);
 }finally{await client.close();await pool.end();await h.stop();}
});

import { releaseUnsentInbox } from "../../src/orchestration/webhooks/inbox";
import { pollHooks } from "../../src/orchestration/hooks";

test("competing inbox consumers skip a locked lane head, recover expired claims and fence releases",async()=>{
  const {h,projectId,pool,db}=await setup(),first=db(),second=db();
  const lock=await h.connect();
  try {
    const g=financialGraph(projectId);await insertGraph(h.client,schema,g);
    const scope={projectId,environment:"test" as const,accountId:g.account};
    const original=(await h.client.query(`UPDATE ${schema}.webhook_events SET next_reconcile_at=NULL RETURNING id`)).rows[0]!.id;
    const dated=id();
    await h.client.query(`INSERT INTO ${schema}.webhook_events(id,project_id,environment,account_id,kind,payload_digest,envelope,state,next_reconcile_at)
      VALUES($1,$2,'test',$3,'observed','synthetic-dated','{}','pending',now()-interval '1 day')`,[dated,projectId,g.account]);
    await lock.query("BEGIN");
    await lock.query(`SELECT id FROM ${schema}.webhook_events WHERE id=$1 FOR UPDATE`,[original]);
    expect((await claimInbox(first,scope))?.id).toBe(dated);
    await lock.query("ROLLBACK");
    const old=await claimInbox(second,scope);
    expect(old?.id).toBe(original);
    await h.client.query(`UPDATE ${schema}.webhook_events SET lease_until=now()-interval '1 second' WHERE id=$1`,[original]);
    const claims=await Promise.all([claimInbox(first,scope),claimInbox(second,scope)]);
    const current=claims.find(c=>c?.id===original)!;
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(current.generation).not.toBe(old!.generation);
    expect(await releaseUnsentInbox(first,old!)).toBe(false);
    expect(await releaseUnsentInbox(second,current)).toBe(true);
    expect((await h.client.query(`SELECT attempts FROM ${schema}.webhook_events WHERE id=$1`,[original])).rows[0]!.attempts).toBe(old!.attempts);
  }finally{await lock.query("ROLLBACK");await h.close(lock);await first.close();await second.close();await pool.end();await h.stop();}
});

test("real hook poller alternates dated and undated arrivals across short runs without duplicate dispatch",async()=>{
  const {h,projectId,pool,db}=await setup(),client=db();
  try {
    const g=financialGraph(projectId);await insertGraph(h.client,schema,g);
    const scope={projectId,environment:"test" as const};
    const original=(await h.client.query(`UPDATE ${schema}.hook_deliveries SET created_at=now()-interval '1 day', next_reconcile_at=NULL RETURNING delivery_key`)).rows[0]!.delivery_key;
    const delivered:string[]=[];
    for(let n=0;n<8;n++){
      // Dated arrivals deliberately have a deadline older than the missing row's creation.
      await h.client.query(`INSERT INTO ${schema}.hook_deliveries(id,project_id,environment,event_key,destination,delivery_key,envelope,state,next_reconcile_at)
        VALUES($1,$2,'test',$3,'synthetic',$4,'{}','pending',now()-interval '2 days')`,[id(),projectId,id(),id()]);
      const fresh=db();
      try{await pollHooks(fresh,{...scope,limit:1,deadline:Date.now()+10000,signal:new AbortController().signal,paused:false},
        new Map([["synthetic",async d=>{delivered.push(d.deliveryKey);}]]));}finally{await fresh.close();}
    }
    expect(delivered).toHaveLength(8);expect(new Set(delivered).size).toBe(8);
    expect(delivered.filter(k=>k===original)).toHaveLength(1);
  }finally{await client.close();await pool.end();await h.stop();}
});

import { selectDueHookSignal } from "../../src/orchestration/hooks/runtime";
test("optional signal selects both lanes without claiming or changing delivery attempts",async()=>{
  const {h,projectId,pool,db}=await setup(),client=db();
  try{
    const g=financialGraph(projectId);await insertGraph(h.client,schema,g);
    const scope={projectId,environment:"test" as const};
    const original=(await h.client.query(`UPDATE ${schema}.hook_deliveries SET next_reconcile_at=NULL RETURNING delivery_key`)).rows[0]!.delivery_key;
    const dated=id(),future=id();
    for(const [key,offset] of [[dated,"-1 day"],[future,"1 day"]])
      await h.client.query(`INSERT INTO ${schema}.hook_deliveries(id,project_id,environment,event_key,destination,delivery_key,envelope,state,next_reconcile_at)
        VALUES($1,$2,'test',$3,'synthetic',$4,'{}','pending',now()+$5::interval)`,[id(),projectId,id(),key,offset]);
    const picked=[];
    for(let i=0;i<4;i++){
      const r=await selectDueHookSignal(client,scope);
      expect(r.status).toBe("committed");
      if(r.status==="committed")picked.push(r.value?.deliveryKey);
    }
    expect(picked).toEqual([original,dated,original,dated]);
    expect((await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.hook_deliveries WHERE attempts=0 AND state='pending'`)).rows[0]!.n).toBe(3);
  }finally{await client.close();await pool.end();await h.stop();}
});

import { recoverDueSubscriptions } from "../../src/domain/subscriptions/recovery";
test("actual subscription discovery reaches both normal lanes and retains cooldown",async()=>{
  const {h,projectId,pool,db}=await setup(),client=db();
  try{
    const scope={projectId,environment:"test" as const};
    const seed=async(missing:boolean)=>{
      const g=financialGraph(projectId);await insertGraph(h.client,schema,g);
      await h.client.query(`UPDATE ${schema}.subscriptions SET remote_id=$2,paid_from='2026-01-01',
        paid_through='2027-01-01', next_reconcile_at=CASE WHEN $3 THEN NULL ELSE now()-interval '1 day' END,
        state='incomplete' WHERE id=$1`,[g.subscription,id(),missing]);
      return g.subscription;
    };
    const missing=await seed(true),dated=await seed(false),seen:string[]=[];
    for(let n=0;n<3;n++){
      await recoverDueSubscriptions(client,scope,{lookup:async t=>{seen.push(t.subscriptionId);return {kind:"rate_limited",retryAfterMs:60000};}},
        {limit:1,deadline:Date.now()+5000});
    }
    expect(seen).toEqual(expect.arrayContaining([missing,dated]));
    expect(new Set(seen).size).toBe(seen.length);
  }finally{await client.close();await pool.end();await h.stop();}
});

test("unknown project stays empty without a rotation-row insert across queue paths",async()=>{
  const {h,pool,db}=await setup(),client=db();
  try{
    const scope={projectId:id(),environment:"test" as const};
    expect(await claimInbox(client,scope)).toBeUndefined();
    expect(await selectDueHookSignal(client,scope)).toMatchObject({status:"committed",value:undefined});
    expect((await pollHooks(client,{...scope,limit:1,deadline:Date.now()+10000,signal:new AbortController().signal,paused:false},new Map())).claimed).toBe(0);
    expect((await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.job_leases WHERE project_id=$1`,[scope.projectId])).rows[0]!.n).toBe(0);
  }finally{await client.close();await pool.end();await h.stop();}
});
