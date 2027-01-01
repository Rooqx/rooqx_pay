import { expect, test } from "vitest";
import { Pool } from "pg";
import { startPostgres } from "./postgres";
import { install, provision, roles, financialGraph, insertGraph } from "./initial-schema-fixtures";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import { dueCandidates } from "../../src/orchestration/reconciliation/due";

/** Keep the original graph but exclude its unrelated scheduled work from the fairness population. */
async function isolateDiscovery(h:Awaited<ReturnType<typeof startPostgres>>,schema:string,projectId:string,f:ReturnType<typeof financialGraph>,future:Date) {
  for(const [table,key] of [["payments",f.payment],["refunds",f.refund],["subscriptions",f.subscription],["adjustment_cases",f.adjustment]] as const) {
    const result=await h.client.query(`UPDATE ${schema}.${table} SET next_reconcile_at=$1 WHERE project_id=$2 AND environment='test' AND id=$3 RETURNING id`,[future,projectId,key]);
    expect(result.rows).toEqual([{id:key}]);
  }
}

test("F19 short restarted limit-one sweeps progress dated and missing money and subscriptions",async()=>{
  const h=await startPostgres(),schema="capacity_missing";
  const pool=new Pool({connectionString:h.databaseUrl,max:2,options:`-c role=${roles.runtime}`});
  try {
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const scope={projectId,environment:"test" as const};
    const future=(await h.client.query<{at:Date}>("SELECT clock_timestamp()+interval '1 day' AS at")).rows[0]!.at;
    const f=financialGraph(projectId,"test",future);await insertGraph(h.client,schema,f);
    await isolateDiscovery(h,schema,projectId,f,future);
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
    const seeded={
      money:new Set((await h.client.query<{id:string}>(`SELECT id FROM ${schema}.refunds WHERE project_id=$1 AND environment='test' AND business_key LIKE 'missing-%'`,[projectId])).rows.map(r=>r.id)),
      subscriptions:new Set((await h.client.query<{id:string}>(`SELECT id FROM ${schema}.subscriptions WHERE project_id=$1 AND environment='test' AND plan_key LIKE 'missing-%'`,[projectId])).rows.map(r=>r.id))
    };
    for(let sweep=0;sweep<4;sweep++){
      // New client/transaction and no in-memory cursor: simulate the shortest sweep.
      const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
      try {
        for(const kind of ["money","subscriptions"] as const){
          const result=await runTransaction(db,tx=>dueCandidates(tx,scope,kind,1,undefined,true));
          if(result.status!=="committed")throw result.error;
          expect(result.value).toHaveLength(1);
          const row=result.value[0]!;
          expect(row.kind).toBe(kind==="money"?"refund":"subscription");
          expect(seeded[kind].has(row.id)).toBe(true);
          // This fixture advances only the discovery deadline, never financial status.
          expect(seen[kind].has(row.id)).toBe(false);
          seen[kind].add(row.id);
          const table=kind==="money"?"refunds":"subscriptions";
          const advanced=await h.client.query(`UPDATE ${schema}.${table} SET next_reconcile_at=now()+interval '1 day' WHERE project_id=$2 AND environment=$3 AND id=$1 RETURNING id`,[row.id,projectId,scope.environment]);
          expect(advanced.rowCount).toBe(1);
          expect(advanced.rows).toEqual([{id:row.id}]);
        }
      } finally {await db.close();}
      // Replenish older dated work after every short sweep, not just once.
      const arrivingRefund=await h.client.query<{id:string}>(`INSERT INTO ${schema}.refunds(id,project_id,environment,customer_id,account_id,payment_id,
        amount_minor,currency,business_key,provider_ref,reverse_units,status,created_at,next_reconcile_at)
        VALUES(gen_random_uuid(),$1,'test',$2,$3,$4,1,'USD',$5,$5,false,'pending',now()-interval '1 hour',now()-interval '3 hours') RETURNING id`,
        [projectId,f.customer,f.account,f.payment,"arrival-"+sweep]);
      seeded.money.add(arrivingRefund.rows[0]!.id);
      const arrivingSubscription=await h.client.query<{id:string}>(`INSERT INTO ${schema}.subscriptions(id,project_id,environment,customer_id,plan_key,trial_terms,auto_renew,state,created_at,next_reconcile_at)
        VALUES(gen_random_uuid(),$1,'test',$2,$3,'{}',false,'active',now()-interval '1 hour',now()-interval '3 hours') RETURNING id`,
        [projectId,f.customer,"arrival-"+sweep]);
      seeded.subscriptions.add(arrivingSubscription.rows[0]!.id);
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

test("F19 adjustment case enters the urgent lane at its database deadline, independently of billing history",async()=>{
  const h=await startPostgres(),schema="capacity_boundary";
  const pool=new Pool({connectionString:h.databaseUrl,max:2,options:`-c role=${roles.runtime}`});
  try {
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const scope={projectId,environment:"test" as const};
    const future=(await h.client.query<{at:Date}>("SELECT clock_timestamp()+interval '1 day' AS at")).rows[0]!.at;
    const f=financialGraph(projectId,"test",future);
    await insertGraph(h.client,schema,f);await isolateDiscovery(h,schema,projectId,f,future);
    // The opted-in operational deadline does not alter the historical financial period.
    expect((await h.client.query(`SELECT period_start,period_end FROM ${schema}.billing_occurrences WHERE id=$1`,[f.occurrence])).rows)
      .toEqual([{period_start:new Date("2026-01-01T00:00:00Z"),period_end:new Date("2027-01-01T00:00:00Z")}]);
    const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
    try {
      async function select() {
        const result=await runTransaction(db,tx=>dueCandidates(tx,scope,"money",1,undefined,true));
        if(result.status!=="committed")throw result.error;
        return result.value;
      }
      // No clock manipulation or sleep: explicitly place the stored deadline on either side of DB time.
      const setBoundary=async(offset:"1 day"|"0 seconds"|"-1 second")=>{
        const result=await h.client.query<{relation:number}>(`UPDATE ${schema}.adjustment_cases
          SET deadline=statement_timestamp()+$1::interval WHERE project_id=$2 AND environment='test' AND id=$3
          RETURNING CASE WHEN deadline<statement_timestamp() THEN -1 WHEN deadline=statement_timestamp() THEN 0 ELSE 1 END AS relation`,[offset,projectId,f.adjustment]);
        expect(result.rowCount).toBe(1);
        return result.rows[0]!.relation;
      };
      expect(await setBoundary("1 day")).toBe(1);
      expect(await select()).toEqual([]);
      expect(await setBoundary("0 seconds")).toBe(0);
      expect(await select()).toMatchObject([{kind:"case",id:f.adjustment,provider_due:false,ready_rank:0}]);
      // The case identity cannot advance the refund queue. This is a scoped no-op on the wrong table.
      const wrong=await h.client.query(`UPDATE ${schema}.refunds SET next_reconcile_at=$1 WHERE project_id=$2 AND environment='test' AND id=$3 RETURNING id`,[future,projectId,f.adjustment]);
      expect(wrong.rowCount).toBe(0);
      expect(wrong.rows).toEqual([]);
      expect(await setBoundary("-1 second")).toBe(-1);
      expect(await select()).toMatchObject([{kind:"case",id:f.adjustment,provider_due:false,ready_rank:0}]);
      expect((await h.client.query(`SELECT id,status,next_reconcile_at FROM ${schema}.refunds WHERE id=$1`,[f.refund])).rows)
        .toEqual([{id:f.refund,status:"pending",next_reconcile_at:future}]);
      expect((await h.client.query(`SELECT id,state FROM ${schema}.adjustment_cases WHERE id=$1`,[f.adjustment])).rows)
        .toEqual([{id:f.adjustment,state:"open"}]);
    } finally {await db.close();}
  } finally {await pool.end();await h.stop();}
});
