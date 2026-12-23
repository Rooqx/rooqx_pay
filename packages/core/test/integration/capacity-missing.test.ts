import { expect, test } from "vitest";
import { Pool } from "pg";
import { startPostgres } from "./postgres";
import { install, provision, roles, financialGraph, insertGraph } from "./initial-schema-fixtures";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import { dueCandidates } from "../../src/orchestration/reconciliation/due";

test("F19 short restarted limit-one sweeps progress dated and missing money and subscriptions",async()=>{
  const h=await startPostgres(),schema="capacity_missing";
  const pool=new Pool({connectionString:h.databaseUrl,max:2,options:`-c role=${roles.runtime}`});
  try {
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const scope={projectId,environment:"test" as const};
    const f=financialGraph(projectId);await insertGraph(h.client,schema,f);
    await h.client.query(`INSERT INTO ${schema}.refunds(id,project_id,environment,customer_id,account_id,payment_id,
      amount_minor,currency,business_key,provider_ref,reverse_units,status,created_at,next_reconcile_at)
      SELECT gen_random_uuid(),$1,'test',$2,$3,$4,1,'USD','missing-'||g,'missing-'||g,false,'pending',
      now()-interval '1 hour',CASE WHEN g=26 THEN NULL ELSE now()-interval '2 hours' END FROM generate_series(1,26) g`,
      [projectId,f.customer,f.account,f.payment]);
    await h.client.query(`INSERT INTO ${schema}.subscriptions(id,project_id,environment,customer_id,plan_key,trial_terms,auto_renew,state,created_at,next_reconcile_at)
      SELECT gen_random_uuid(),$1,'test',$2,'missing-'||g,'{}',false,'active',now()-interval '1 hour',
      CASE WHEN g=26 THEN NULL ELSE now()-interval '2 hours' END FROM generate_series(1,26) g`,[projectId,f.customer]);
    const missingRefund=(await h.client.query(`SELECT id FROM ${schema}.refunds WHERE business_key='missing-26'`)).rows[0]!.id;
    const missingSubscription=(await h.client.query(`SELECT id FROM ${schema}.subscriptions WHERE plan_key='missing-26'`)).rows[0]!.id;
    const seen={money:new Set<string>(),subscriptions:new Set<string>()};
    for(let sweep=0;sweep<4;sweep++){
      // New client/transaction and no in-memory cursor: simulate the shortest sweep.
      const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
      try {
        for(const kind of ["money","subscriptions"] as const){
          const result=await runTransaction(db,tx=>dueCandidates(tx,scope,kind,1,undefined,true));
          if(result.status!=="committed")throw result.error;
          expect(result.value).toHaveLength(1);
          const row=result.value[0]!;
          // This fixture advances only the discovery deadline, never financial status.
          expect(seen[kind].has(row.id)).toBe(false);
          seen[kind].add(row.id);
          const table=kind==="money"?"refunds":"subscriptions";
          await h.client.query(`UPDATE ${schema}.${table} SET next_reconcile_at=now()+interval '1 day' WHERE id=$1`,[row.id]);
        }
      } finally {await db.close();}
      // Replenish older dated work after every short sweep, not just once.
      await h.client.query(`INSERT INTO ${schema}.refunds(id,project_id,environment,customer_id,account_id,payment_id,
        amount_minor,currency,business_key,provider_ref,reverse_units,status,created_at,next_reconcile_at)
        VALUES(gen_random_uuid(),$1,'test',$2,$3,$4,1,'USD',$5,$5,false,'pending',now()-interval '1 hour',now()-interval '3 hours')`,
        [projectId,f.customer,f.account,f.payment,"arrival-"+sweep]);
      await h.client.query(`INSERT INTO ${schema}.subscriptions(id,project_id,environment,customer_id,plan_key,trial_terms,auto_renew,state,created_at,next_reconcile_at)
        VALUES(gen_random_uuid(),$1,'test',$2,$3,'{}',false,'active',now()-interval '1 hour',now()-interval '3 hours')`,
        [projectId,f.customer,"arrival-"+sweep]);
    }
    expect(seen.money.has(missingRefund)).toBe(true);
    expect(seen.subscriptions.has(missingSubscription)).toBe(true);
    expect(seen.money.size).toBe(4);
    expect(seen.subscriptions.size).toBe(4);
    const check=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
    try {
      for(const kind of ["money","subscriptions"] as const){
        const result=await runTransaction(check,tx=>dueCandidates(tx,{...scope,environment:"live"},kind,1,undefined,true));
        if(result.status!=="committed")throw result.error;
        expect(result.value).toEqual([]);
      }
      const counters=await h.client.query(`SELECT environment,job_key,generation::int FROM ${schema}.job_leases WHERE job_key LIKE 'repair:due:%' ORDER BY environment,job_key`);
      expect(counters.rows).toEqual([
        {environment:"live",job_key:"repair:due:money",generation:1},
        {environment:"live",job_key:"repair:due:subscriptions",generation:1},
        {environment:"test",job_key:"repair:due:money",generation:4},
        {environment:"test",job_key:"repair:due:subscriptions",generation:4}
      ]);
      // Reserving the missing-date lane must not truncate a multi-item page.
      const page=await runTransaction(check,tx=>dueCandidates(tx,scope,"money",25,undefined,true));
      if(page.status!=="committed")throw page.error;
      expect(page.value).toHaveLength(25);
      const keys=page.value.map(r=>[r.due_at,r.id,r.kind].join("|"));
      expect(keys).toEqual(keys.slice().sort());
      expect(new Set(page.value.map(r=>r.id)).size).toBe(25);
    } finally {await check.close();}
  } finally {await pool.end();await h.stop();}
});
