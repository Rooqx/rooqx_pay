import { expect, test } from "vitest";
import { Pool, type QueryConfig } from "pg";
import { startPostgres, type PostgresHarness } from "./postgres";
import { install, provision, roles, financialGraph, insertGraph } from "./initial-schema-fixtures";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type PgQueryConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { dueCandidates, readyDueCursor, type DueCandidate, type ReadyDueCursor } from "../../src/orchestration/reconciliation/due";
import { capacityPurchase, committed } from "./capacity-purchase-fixture";
import { resolveCustomer } from "../../src/domain/customers";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { slice2Runtime } from "../../src/interfaces/http/webhooks/runtime";
import type { ProviderAdapter } from "../../src/infra/providers/contract";

const schema="capacity_traversal";
const key=(row:DueCandidate)=>row.kind+":"+row.id;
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

async function populate(h:PostgresHarness,projectId:string,environment:"test"|"live",count:number){
  const graph=financialGraph(projectId,environment);
  await insertGraph(h.client,schema,graph);
  // Dated rows are earlier than missing-date rows; microsecond ties test the exact keyset.
  await h.client.query(`INSERT INTO ${schema}.subscriptions(id,project_id,environment,customer_id,plan_key,trial_terms,auto_renew,state,created_at,next_reconcile_at)
    SELECT gen_random_uuid(),$1,$2,$3,'sub-'||g,'{}',false,'active',now()-interval '1 hour',
      CASE WHEN g%2=0 THEN NULL ELSE now()-interval '2 hours'+(g%3)*interval '1 microsecond' END
    FROM generate_series(1,$4::int) g`,[projectId,environment,graph.customer,count]);
  await h.client.query(`INSERT INTO ${schema}.refunds(id,project_id,environment,customer_id,account_id,payment_id,
    amount_minor,currency,business_key,provider_ref,reverse_units,status,created_at,next_reconcile_at)
    SELECT gen_random_uuid(),$1,$2,$3,$4,$5,1,'USD','ref-'||g,'ref-'||g,false,'pending',
      CASE WHEN g=1 THEN now()-interval '4 days' ELSE now()-interval '1 hour' END,
      CASE WHEN g%2=0 THEN NULL ELSE now()-interval '2 hours'+(g%3)*interval '1 microsecond' END
    FROM generate_series(1,$6::int) g`,[projectId,environment,graph.customer,graph.account,graph.payment,count]);
  return graph;
}

test("C4 complete ready traversal on both turns, both scopes, both classes and limits 1/25",async()=>{
  const {h,projectId,pool,db}=await setup();
  try {
    await populate(h,projectId,"test",54);
    await populate(h,projectId,"live",6);
    for(const environment of ["test","live"] as const){
      const scope={projectId,environment};
      for(const workClass of ["money","subscriptions"] as const){
        const diagnostic=db();
        const expected=new Set<string>();
        try {
          let after:Parameters<typeof dueCandidates>[4];
          for(;;){
            const rows=await committed(diagnostic,tx=>dueCandidates(tx,scope,workClass,25,after));
            if(!rows.length)break;
            for(const row of rows)expected.add(key(row));
            const last=rows.at(-1)!;after={dueAt:last.due_at,id:last.id,kind:last.kind};
          }
        }finally{await diagnostic.close();}
        for(const limit of [1,25]){
          for(const preferred of ["dated","missing"] as const){
            const client=db(); // Cold restart between complete traversals.
            try{
              let after:ReadyDueCursor|undefined;
              const seen=new Set<string>(), ordered:string[]=[];
              let turn:string|null=null;
              for(let i=0;i<=expected.size+1;i++){
                const page=await committed(client,tx=>dueCandidates(tx,scope,workClass,limit,after,true));
                if(!page.length)break;
                expect(page.length).toBe(Math.min(limit,expected.size-seen.size));
                for(const row of page){
                  expect(expected.has(key(row))).toBe(true);expect(seen.has(key(row))).toBe(false);seen.add(key(row));
                  if(row.preferred_lane)turn=row.preferred_lane;
                }
                // The returned page is chronological; its logical continuation is lane-ranked.
                const pageKeys=page.map(row=>row.due_at+"|"+row.id+"|"+row.kind);
                expect(pageKeys).toEqual([...pageKeys].sort());
                ordered.push(...page.map(row=>row.ready_rank+"|"+row.due_at+"|"+row.id+"|"+row.kind).sort());
                after=readyDueCursor(page);
              }
              expect(seen).toEqual(expected);expect(turn).toBe(preferred);
              expect(ordered).toEqual([...ordered].sort());
              expect(await committed(client,tx=>dueCandidates(tx,scope,workClass,limit,after,true))).toEqual([]);
            }finally{await client.close();}
          }
        }
      }
    }
  } finally {await pool.end();await h.stop();}
});

test.each(["dated-to-missing","missing-to-dated","dated-to-urgent"] as const)(
  "C5 one snapshot fills a page during concurrent %s transition",async movement=>{
    const {h,projectId,pool,db}=await setup();
    let measured:ReturnType<typeof db>|undefined;
    const normal=db();
    try {
      await populate(h,projectId,"test",8);
      const scope={projectId,environment:"test" as const};
      const reference=movement==="missing-to-dated"?"ref-2":"ref-3";
      const selected=await h.client.query<{id:string}>(`SELECT id FROM ${schema}.refunds WHERE provider_ref=$1`,[reference]);
      const target=selected.rows[0]!.id;
      const before=await committed(normal,tx=>dueCandidates(tx,scope,"money",25));
      // Hold the scheduling row so the reader starts its statement snapshot
      // and blocks at the rotation upsert. Change the resource before releasing it.
      await committed(normal,tx=>dueCandidates(tx,scope,"money",25,undefined,true));
      const holder=await h.connect();
      let statements=0;
      const adapter={async connect(){
        const c=await pool.connect();
        return {async query(config:PgQueryConfig){
          if(config.text.includes("WITH urgent AS MATERIALIZED"))statements++;
          return c.query(config as QueryConfig);
        },release(error?:boolean|Error){c.release(error);}};
      },query:pool.query.bind(pool)};
      measured=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:adapter}));
      let pending:Promise<DueCandidate[]>|undefined;
      let page:DueCandidate[];
      try{
        await holder.query("BEGIN");
        await holder.query(`SELECT id FROM ${schema}.job_leases WHERE project_id=$1 AND environment='test'
          AND job_key='repair:due:money' FOR UPDATE`,[projectId]);
        pending=committed(measured,tx=>dueCandidates(tx,scope,"money",25,undefined,true));
        // Poll the actual PostgreSQL lock wait, not a timing guess.
        let blocked=false;
        const start=Date.now();
        while(Date.now()-start<5000){
          const waiting=await h.client.query<{waiting:boolean}>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE wait_event_type='Lock' AND query LIKE '%WITH urgent AS MATERIALIZED%') AS waiting`);
          if(waiting.rows[0]!.waiting){blocked=true;break;}
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        expect(blocked).toBe(true);
        await holder.query(`UPDATE ${schema}.refunds SET next_reconcile_at=${movement==="dated-to-missing"?"NULL":"now()-interval '2 hours'"},
          created_at=${movement==="dated-to-urgent"?"now()-interval '4 days'":"created_at"} WHERE id=$1`,[target]);
        await holder.query("COMMIT");
        page=await pending;
      }finally{
        await holder.query("ROLLBACK");await h.close(holder);
        await pending?.catch(()=>{});
      }
      expect(statements).toBe(1);
      expect(page).toHaveLength(before.length);
      expect(new Set(page.map(key))).toEqual(new Set(before.map(key)));
      expect(page.filter(r=>r.id===target)).toHaveLength(1);
      const next=await committed(normal,tx=>dueCandidates(tx,scope,"money",25,undefined,true));
      expect(next.filter(r=>r.id===target)).toHaveLength(1);
      if(movement==="dated-to-urgent")expect(next.find(r=>r.id===target)?.ready_rank).toBe(0);
      console.info(JSON.stringify({movement,lockBarrier:true,statements,rows:page.length,unique:new Set(page.map(key)).size}));
    } finally {await measured?.close();await normal.close();await pool.end();await h.stop();}
  });

test("C4 actual money processor limit-one sweep reaches older dated aliases after missing turn",async()=>{
  const {h,projectId,pool,db}=await setup();
  const client=db();
  try{
    const scope={projectId,environment:"test" as const};
    const identity={externalId:id()};
    const customer=await committed(client,tx=>resolveCustomer(tx,scope,identity,{scope,identity}));
    const targets:Awaited<ReturnType<typeof capacityPurchase>>[]=[];
    for(let i=0;i<3;i++){
      const t=await capacityPurchase(h,schema,client,scope,customer.customerId);
      targets.push(t);
      const due=i===2?null:"2026-01-01T00:00:00.123456Z";
      await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=$1,remote_intent_id=$3 WHERE id=$2`,[due,t.dispatch.claim.attemptId,"pi_"+t.dispatch.claim.attemptId]);
      await h.client.query(`UPDATE ${schema}.payments SET next_reconcile_at=$1 WHERE attempt_id=$2`,[due,t.dispatch.claim.attemptId]);
    }
    // First opportunity is dated. The first runtime call must then pick the missing lane.
    expect((await committed(client,tx=>dueCandidates(tx,scope,"money",1,undefined,true)))[0]?.preferred_lane).toBe("dated");
    const reads:string[]=[];
    const noop={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
    const runtime=slice2Runtime(client,scope,{policy:{destination:"synthetic",assignee:"review"},
      resolvePayment:async terms=>{
        const t=targets.find(t=>t.dispatch.claim.attemptId===terms.target.attemptId);
        if(!t)throw Error("Unexpected attempt");
        const providerScope={provider:"stripe",merchantRef:t.fact.binding.merchantRef,environment:"test",apiVersion:"2025-03-31.basil"} as const;
        const verifyPayment:ProviderAdapter["verifyPayment"]=async()=>{
          reads.push(t.dispatch.claim.attemptId);
          const at=Date.now(),captureId=t.fact.captureId;
          return {observations:[{...providerScope,reference:t.dispatch.reference,resource:"payment",source:"api_read",
            schemaVersion:1,observedAt:at,effectiveAt:at,ids:{charge:captureId,payment:captureId,intent:terms.remoteIntentId!},
            outcome:"verified_success",reason:"confirmed",nextAction:"none",amount:{kind:"canonical_money",amountMinor:100n,currency:"USD"}}]};
        };
        return {scope:providerScope,verifyPayment,region:"US",method:"card"};
      },destinations:new Map([["synthetic",async()=>{}]]),paused:()=>false,
      otherMoney:noop,subscriptions:noop,cleanup:noop,readNonPayment:async()=>({kind:"review"})});
    try{const report=await runtime.sweep({deadline:Date.now()+30000,requestMs:10000,reserveMs:1000});console.info(JSON.stringify(report));expect(report.acquired).toBe(true);}
    finally{await runtime.close();}
    expect(reads[0]).toBe(targets[2]!.dispatch.claim.attemptId);
    expect(new Set(reads)).toEqual(new Set(targets.map(t=>t.dispatch.claim.attemptId)));
    expect(reads).toHaveLength(3);
    const receipts=await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.purchase_receipts WHERE customer_id=$1`,[customer.customerId]);
    expect(receipts.rows[0]!.n).toBe(3);
  }finally{await client.close();await pool.end();await h.stop();}
});
