import { expect,test } from "vitest";
import { startPostgres } from "./postgres";
import { install,provision,roles } from "./owner-integration-fixtures";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";

test("installed cleanup actual due/held cost and scoped quota at synthetic scale",async()=>{
  const n=Number(process.env.RQXP_OWNER_ROWS??1000);
  expect([1000,1000000]).toContain(n);
  const h=await startPostgres(),schema="owner_capacity";
  try{
    await provision(h);await install(h,schema);
    const project=(await h.client.query(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const nonce=id();
    await h.client.query(`INSERT INTO ${schema}.privacy_scopes(project_id,environment,installation_id,ready,readiness_nonce) VALUES($1,'test','synthetic',true,$2)`,[project,nonce]);
    // Synthetic due rows, half held; protected contact bytes never participate in the query.
    const start=performance.now();
    await h.client.query(`INSERT INTO ${schema}.privacy_diagnostics
      SELECT gen_random_uuid(),$1,'test',now()-interval '2 days',now()-interval '1 day',gen_random_uuid(),decode('aa','hex') FROM generate_series(1,$2)`,[project,n]);
    await h.client.query(`INSERT INTO ${schema}.privacy_holds(id,project_id,environment,record_kind,record_id,owner_id,reason_ref,review_at)
      SELECT gen_random_uuid(),$1,'test','diagnostic',id,gen_random_uuid(),gen_random_uuid(),now()+interval '1 day'
      FROM ${schema}.privacy_diagnostics ORDER BY id LIMIT $2`,[project,n/2]);
    await h.client.query(`ANALYZE ${schema}.privacy_diagnostics; ANALYZE ${schema}.privacy_holds`);
    const j=id(),o=id();
    await h.client.query(`INSERT INTO ${schema}.job_leases(id,project_id,environment,job_key,generation,lease_owner,lease_until,started_at)
      VALUES($1,$2,'test','repair:sweep',1,$3,now()+interval '90 seconds',clock_timestamp())`,[j,project,o]);
    const worker=await h.connect();
    try{
      await worker.query(`SET ROLE ${roles.cleanup}`);
      const backlog=await worker.query(`SELECT * FROM ${schema}.privacy_backlog($1,'test','synthetic',$2)`,[project,nonce]);
      expect(Number(backlog.rows[0]!.remaining)).toBe(n);
      const query=`SELECT ${schema}.privacy_cleanup_one($1,'test','synthetic',$2,$3,1,$4)`;
      await worker.query("BEGIN");
      const plan=await worker.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) "+query,[project,j,o,nonce]);
      await worker.query("ROLLBACK");
      const timings:number[]=[];
      for(let k=0;k<5;k++){
        const t=performance.now();
        expect((await worker.query(query,[project,j,o,nonce])).rows[0]!.privacy_cleanup_one).toBe("changed");
        timings.push(performance.now()-t);
      }
      console.info(JSON.stringify({scale:n,setupAndMeasureMs:performance.now()-start,cleanupMs:timings,plan:plan.rows[0],memory:process.memoryUsage().rss}));
    }finally{await worker.query("ROLLBACK");await h.close(worker);}
    expect(Number((await h.client.query(`SELECT count(*) FROM ${schema}.privacy_diagnostics`)).rows[0]!.count)).toBe(n-5);
    expect(Number((await h.client.query(`SELECT count(*) FROM ${schema}.privacy_holds h JOIN ${schema}.privacy_diagnostics d ON d.id=h.record_id`)).rows[0]!.count)).toBe(n/2);
  }finally{await h.stop();}
},300000);

import { Pool } from "pg";
import { createDatabaseClientFromConfig } from "../../src/infra/database/client";
import { parseConfig } from "../../src/foundation/config";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { claimInbox } from "../../src/orchestration/webhooks/inbox";
import { pollHooks } from "../../src/orchestration/hooks";
import { financialGraph,insertGraph } from "./owner-integration-fixtures";
test("actual rotated inbox and hook claims at both prior queue scales",async()=>{
  const n=Number(process.env.RQXP_OWNER_ROWS??1000);
  const h=await startPostgres(),schema="owner_queue_capacity";
  const pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${roles.runtime}`});
  const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
  try{
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const g=financialGraph(projectId);await insertGraph(h.client,schema,g);
    await h.client.query(`INSERT INTO ${schema}.webhook_events(id,project_id,environment,account_id,kind,payload_digest,envelope,state,created_at,next_reconcile_at)
      SELECT gen_random_uuid(),$1,'test',$2,'synthetic','synthetic','{}',CASE WHEN g%100=0 THEN 'pending' ELSE 'processed' END,
      '2026-01-01',CASE WHEN g%200=0 THEN NULL ELSE '2026-01-01'::timestamptz END FROM generate_series(1,$3::int) g`,[projectId,g.account,n]);
    await h.client.query(`INSERT INTO ${schema}.hook_deliveries(id,project_id,environment,event_key,destination,delivery_key,envelope,state,created_at,next_reconcile_at)
      SELECT gen_random_uuid(),$1,'test','bench-'||g,'synthetic',gen_random_uuid(),'{}',CASE WHEN g%100=0 THEN 'pending' ELSE 'delivered' END,
      '2026-01-01',CASE WHEN g%200=0 THEN NULL ELSE '2026-01-01'::timestamptz END FROM generate_series(1,$2::int) g`,[projectId,n]);
    await h.client.query(`ANALYZE ${schema}.webhook_events; ANALYZE ${schema}.hook_deliveries`);
    const times:{inbox:number[];hook:number[]}={inbox:[],hook:[]},scope={projectId,environment:"test" as const};
    const seen=new Set<string>();
    for(let k=0;k<5;k++){
      const a=performance.now();
      const claim=await claimInbox(db,{...scope,accountId:g.account});
      expect(claim).toBeDefined();expect(claim!.next_reconcile_at===null).toBe(k%2===0);
      times.inbox.push(performance.now()-a);
      const b=performance.now();
      const hook=await pollHooks(db,{...scope,limit:1,deadline:Date.now()+20000,signal:new AbortController().signal,paused:false},
        new Map([["synthetic",async d=>{expect(seen.has(d.deliveryKey)).toBe(false);seen.add(d.deliveryKey);}]]));
      expect(hook.delivered).toBe(1);times.hook.push(performance.now()-b);
    }
    const candidate="CASE WHEN state='claimed' THEN lease_until ELSE next_reconcile_at END";
    const eligible="((state IN ('pending','failed') AND (next_reconcile_at IS NULL OR next_reconcile_at<=clock_timestamp())) OR (state='claimed' AND (lease_until IS NULL OR lease_until<=clock_timestamp())))";
    const plans=[];
    for(const table of ["webhook_events","hook_deliveries"]){
      await h.client.query("BEGIN");
      try{
        const row=await h.client.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT * FROM ${schema}.${table}
          WHERE project_id=$1 AND environment='test' AND ${eligible} ORDER BY ((${candidate}) IS NULL)<>TRUE,coalesce(${candidate},created_at),id LIMIT 1 FOR UPDATE SKIP LOCKED`,[projectId]);
        plans.push({table,plan:row.rows[0]});
      }finally{await h.client.query("ROLLBACK");}
    }
    console.info(JSON.stringify({scale:n,times,plans}));
  }finally{await db.close();await pool.end();await h.stop();}
},300000);
