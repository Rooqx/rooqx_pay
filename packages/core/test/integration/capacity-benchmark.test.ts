import { expect, test } from "vitest";
import { Pool, type QueryConfig } from "pg";
import { sql, type RawBuilder } from "kysely";
import { performance } from "node:perf_hooks";
import { startPostgres } from "./postgres";
import { install, provision, roles, financialGraph, insertGraph, ownerPool } from "./initial-schema-fixtures";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type PgQueryConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../src/infra/database/transaction";
import { dueBacklogStatement, dueCandidates, dueCandidateStatement, readyDueCandidateStatement, readyDueCursor, type ReadyDueCursor } from "../../src/orchestration/reconciliation/due";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import { createOrder } from "../../src/domain/checkout/orders";
import { observeResource } from "../../src/orchestration/reconciliation/observation";
import { capacityPurchase } from "./capacity-purchase-fixture";
import { createMigrationAuthority, runMigrations } from "../../src/infra/database/migrations/runner";
import { installationMigrations } from "../../src/infra/database/migrations/003_capacity_indexes";

/**
 * Disposable PG16 experiment. 1,000 rows by default; RQXP_CAPACITY_ROWS=1000000
 * runs the large experiment. Compare historical v2 with the actual v3 installer
 * on the same data, then exercise real limit-one repair under purchase load.
 */
test("F33 actual scoped discovery, keysets and installed v3 index cost",async()=>{
  const n=Number(process.env.RQXP_CAPACITY_ROWS??1000);
  if(![1000,1000000].includes(n)) throw new Error("Unsupported capacity fixture size");
  const schema="capacity_bench";
  const h=await startPostgres();
  let pool:Pool|undefined,db:ReturnType<typeof createDatabaseClientFromConfig<DatabaseSchema>>|undefined;
  try {
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const scope={projectId,environment:"test" as const};
    const hot=financialGraph(projectId);
    await insertGraph(h.client,schema,hot);
    pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${roles.runtime} -c statement_timeout=120000`});
    const rawPool=pool;
    let statementsExecuted=0;
    const poolWaitMs:number[]=[];
    const measured={
      async connect(){
        const start=performance.now();
        const client=await rawPool.connect();
        poolWaitMs.push(performance.now()-start);
        return {
          query(config:PgQueryConfig){statementsExecuted++;return client.query(config as QueryConfig);},
          release(error?:boolean|Error){client.release(error);}
        };
      },
      query:rawPool.query.bind(rawPool)
    };
    db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:measured}));
    // The hot customer/payment/account are real foreign-key targets. Synthetic
    // workload rows are not settlement facts; no provider is contacted.
    await h.client.query(`INSERT INTO ${schema}.refunds(id,project_id,environment,customer_id,account_id,payment_id,
      amount_minor,currency,business_key,provider_ref,reverse_units,status,created_at,next_reconcile_at)
      SELECT gen_random_uuid(),$1,'test',$2,$3,$4,1,'USD','bench-'||g,'bench-'||g,false,
        CASE WHEN g%100=0 THEN 'pending' ELSE 'failed' END,'2026-01-01'::timestamptz,
        CASE WHEN g%200=0 THEN NULL WHEN g%3=0 THEN '2099-01-01'::timestamptz ELSE '2026-01-01'::timestamptz END
      FROM generate_series(1,$5::int) g`,[projectId,hot.customer,hot.account,hot.payment,n]);
    await h.client.query(`INSERT INTO ${schema}.subscriptions(id,project_id,environment,customer_id,plan_key,trial_terms,auto_renew,state,created_at,next_reconcile_at)
      SELECT gen_random_uuid(),$1,'test',$2,'bench-'||g,'{}',false,
        CASE WHEN g%100=0 THEN 'trialing' ELSE 'expired' END,'2026-01-01'::timestamptz,
        CASE WHEN g%200=0 THEN NULL WHEN g%3=0 THEN '2099-01-01'::timestamptz ELSE '2026-01-01'::timestamptz END
      FROM generate_series(1,$3::int) g`,[projectId,hot.customer,n]);
    await h.client.query(`INSERT INTO ${schema}.login_attempts(id,project_id,environment,action,ip_hash,created_at)
      SELECT gen_random_uuid(),$1,'test','status.ip',decode(md5((g%1000)::text),'hex'),
      CASE WHEN g%100=0 THEN clock_timestamp() ELSE '2026-01-01'::timestamptz END FROM generate_series(1,$2::int) g`,[projectId,n]);
    await h.client.query(`ANALYZE ${schema}.refunds; ANALYZE ${schema}.subscriptions; ANALYZE ${schema}.login_attempts`);
    const hotIdentity={accountId:hot.account,kind:"refund",originalId:hot.refund};
    let hotReads=0;
    const observationOptions=()=>({deadline:Date.now()+20000,reserveMs:500});
    expect(await observeResource(db,scope,hotIdentity,observationOptions(),async()=>{
      hotReads++;return {kind:"rate_limited",retryAfterMs:3600000};
    },async()=>{})).toBe("applied");
    const rateWindow=new Date(Date.now()-60000);
    const statements:Array<[string,RawBuilder<unknown>]>=[
      ["ready-money-1",readyDueCandidateStatement(scope,"money",1)],
      ["ready-money-25",readyDueCandidateStatement(scope,"money",25)],
      ["ready-subscriptions-1",readyDueCandidateStatement(scope,"subscriptions",1)],
      ["ready-subscriptions-25",readyDueCandidateStatement(scope,"subscriptions",25)],
      ["money-1",dueCandidateStatement(scope,"money",1,undefined,true)],
      ["money-25",dueCandidateStatement(scope,"money",25,undefined,true)],
      ["money-backlog",dueBacklogStatement(scope,"money")],
      ["money-missing-lane",dueCandidateStatement(scope,"money",1,undefined,true,"missing")],
      ["money-dated-lane",dueCandidateStatement(scope,"money",1,undefined,true,"dated")],
      ["money-urgent-lane",dueCandidateStatement(scope,"money",1,undefined,true,"urgent")],
      ["subscriptions-missing-lane",dueCandidateStatement(scope,"subscriptions",1,undefined,true,"missing")],
      ["subscriptions-1",dueCandidateStatement(scope,"subscriptions",1)],
      ["subscriptions-25",dueCandidateStatement(scope,"subscriptions",25)],
      ["subscriptions-backlog",dueBacklogStatement(scope,"subscriptions")],
      ["missing-refunds",sql`SELECT id FROM refunds WHERE project_id=${projectId} AND environment='test'
        AND status IN ('pending','sending','processing','uncertain','needs_attention') AND next_reconcile_at IS NULL
        ORDER BY created_at,id LIMIT 25`],
      ["missing-subscriptions",sql`SELECT id FROM subscriptions WHERE project_id=${projectId} AND environment='test'
        AND state IN ('incomplete','trialing','active','past_due','paused') AND next_reconcile_at IS NULL
        ORDER BY created_at,id LIMIT 25`],
      ["login-count",sql`SELECT count(*) FROM login_attempts WHERE project_id=${projectId} AND environment='test'
        AND action='status.ip' AND ip_hash=decode(md5('0'),'hex') AND created_at>${rateWindow}`],
      ["hot-customer-history-proposal",sql`SELECT id FROM refunds WHERE project_id=${projectId} AND environment='test'
        AND customer_id=${hot.customer} ORDER BY created_at,id LIMIT 25`]
    ];
    const execute=async<T>(work:(tx:DatabaseTransaction<DatabaseSchema>)=>Promise<T>)=>{
      const r=await runTransaction(db!,work);
      if(r.status!=="committed")throw r.error;
      return r.value;
    };
    const percentile=(times:number[],p:number)=>times.slice().sort((a,b)=>a-b)[Math.ceil(p*times.length)-1];
    async function measure(phase:string){
      for(const [name,statement] of statements){
        const plan=await execute(tx=>sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`.execute(tx.db));
        const times:number[]=[];
        const countBefore=statementsExecuted;
        for(let i=0;i<20;i++){
          const start=performance.now();
          await execute(tx=>statement.execute(tx.db));
          times.push(performance.now()-start);
        }
        console.info(JSON.stringify({phase,n,name,plan:plan.rows,p50:percentile(times,.5),p95:percentile(times,.95),p99:percentile(times,.99),samples:times.length,statements:statementsExecuted-countBefore,peakRssKiB:process.resourceUsage().maxRSS}));
      }
      const seen=new Set<string>();
      let cursor:Parameters<typeof dueCandidates>[4];
      for(let i=0;i<5;i++){
        const page=await execute(tx=>dueCandidates(tx,scope,"subscriptions",25,cursor));
        if(!page.length)break;
        for(const row of page){expect(seen.has(row.id)).toBe(false);seen.add(row.id);}
        const tail=page.at(-1)!;cursor={dueAt:tail.due_at,id:tail.id,kind:tail.kind};
      }
      expect(seen.size).toBeGreaterThan(0);
      expect(await execute(tx=>dueCandidates(tx,{...scope,environment:"live"},"subscriptions",25))).toEqual([]);
      // Concurrent order admissions compete with discovery through the same bounded
      // pool; these are local order creations, not completed purchases.
      const waitsBefore=poolWaitMs.length, writerTimes:number[]=[];
      await Promise.all(Array.from({length:20},async()=>{
        const start=performance.now();
        await execute(tx=>createOrder(tx,{...scope,customerId:hot.customer},generateUuidV7()));
        writerTimes.push(performance.now()-start);
      }).concat(Array.from({length:20},async()=>{
        await execute(tx=>dueCandidateStatement(scope,"money",25,undefined,true).execute(tx.db));
      })));
      const waits=poolWaitMs.slice(waitsBefore);
      console.info(JSON.stringify({phase,n,concurrentLocalOrders:writerTimes.length,orderP50:percentile(writerTimes,.5),orderP95:percentile(writerTimes,.95),orderP99:percentile(writerTimes,.99),
        poolWaitP95:percentile(waits,.95),poolWaitMax:Math.max(...waits)}));
      // Compare index maintenance under identical rollback-only due-date writes.
      const writer=await h.connect();
      try {
        await writer.query("BEGIN");
        const writePlan=await writer.query(`EXPLAIN (ANALYZE,BUFFERS,WAL,FORMAT JSON) UPDATE ${schema}.refunds
          SET next_reconcile_at='2099-01-01' WHERE project_id=$1 AND environment='test' AND status='pending' AND next_reconcile_at IS NULL`,[projectId]);
        console.info(JSON.stringify({phase,n,writePlan:writePlan.rows}));
        const loginWrite=await writer.query(`EXPLAIN (ANALYZE,BUFFERS,WAL,FORMAT JSON) INSERT INTO ${schema}.login_attempts
          (id,project_id,environment,action,ip_hash) SELECT gen_random_uuid(),$1,'test','status.ip',
          decode(md5(g::text)||md5(g::text),'hex') FROM generate_series(1,100) g`,[projectId]);
        console.info(JSON.stringify({phase,n,loginWritePlan:loginWrite.rows}));
      } finally {await writer.query("ROLLBACK");await h.close(writer);}
      console.info(JSON.stringify({phase,n,columnStats:(await h.client.query(`SELECT tablename,attname,null_frac,n_distinct,correlation FROM pg_stats
        WHERE schemaname=$1 AND tablename IN ('refunds','subscriptions','login_attempts') AND attname IN ('status','state','next_reconcile_at','created_at','ip_hash') ORDER BY tablename,attname`,[schema])).rows}));
      console.info(JSON.stringify({phase,n,keysetUnique:seen.size,relations:(await h.client.query(`SELECT relname,n_live_tup,n_dead_tup,pg_total_relation_size(relid) AS total_bytes,pg_indexes_size(relid) AS index_bytes FROM pg_stat_user_tables WHERE schemaname=$1 ORDER BY relname`,[schema])).rows}));
    }
    const history=async()=>(await h.client.query<{version:number;checksum:string}>(`SELECT version,checksum FROM ${schema}.rqxp_schema_migrations ORDER BY version`)).rows;
    const indexes=async()=>(await h.client.query<{indexname:string}>(`SELECT indexname FROM pg_indexes WHERE schemaname=$1 ORDER BY indexname`,[schema])).rows.map(r=>r.indexname);
    const priorHistory=await history(),priorIndexes=await indexes();
    expect(priorHistory.map(r=>r.version)).toEqual([1,2]);
    await measure("installed-v2-baseline");
    const started=performance.now();
    const migrationPool=ownerPool(h),authority=createMigrationAuthority({pool:migrationPool,schema,expectedOwner:roles.owner});
    try {
      const result=await runMigrations({authority,migrations:installationMigrations(roles)});
      expect(result.status).toBe("applied");
    }finally{await authority.close();await migrationPool.end();}
    const finalHistory=await history(),finalIndexes=await indexes();
    expect(finalHistory.slice(0,2)).toEqual(priorHistory);
    expect(finalHistory.map(r=>r.version)).toEqual([1,2,3]);
    const added=finalIndexes.filter(name=>!priorIndexes.includes(name));
    expect(added).toEqual(["rqxp_refund_due","rqxp_status_rate"]);
    console.info(JSON.stringify({n,phase:"installed-v3-registration",migrationMs:performance.now()-started,history:finalHistory,added,indexNames:finalIndexes}));
    await h.client.query(`ANALYZE ${schema}.refunds; ANALYZE ${schema}.subscriptions; ANALYZE ${schema}.login_attempts`);
    await measure("installed-v3");
    // The mixed workload uses only the actual installed v3 indexes.
    // Historical hot rows have already been escalated locally in this synthetic fixture.
    // Preserve their provider backlog/cooldown and do not synthesize financial outcomes for them.
    await h.client.query(`INSERT INTO ${schema}.audit_logs(id,project_id,environment,action,actor_ref,resource_ref,correlation_id,outcome)
      SELECT gen_random_uuid(),project_id,environment,'refund.read.review','synthetic',id::text,gen_random_uuid(),'recorded'
      FROM ${schema}.refunds WHERE project_id=$1 AND status='pending'`,[projectId]);
    await h.client.query(`UPDATE ${schema}.adjustment_cases SET next_reconcile_at=now()+interval '1 day' WHERE id=$1`,[hot.adjustment]);
    await h.client.query(`ANALYZE ${schema}.audit_logs`);
    type Purchase=Awaited<ReturnType<typeof capacityPurchase>>;
    const queued=new Map<string,Purchase>();
    let serial=0;
    async function arrive(){
      const target=await capacityPurchase(h,schema,db!,scope,hot.customer);
      const due=serial++%2===0?null:"2026-01-01T00:00:00.123456Z";
      // Both payment aliases share the canonical attempt and lane.
      await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=$1 WHERE id=$2`,[due,target.dispatch.claim.attemptId]);
      await h.client.query(`UPDATE ${schema}.payments SET next_reconcile_at=$1 WHERE attempt_id=$2`,[due,target.dispatch.claim.attemptId]);
      queued.set(target.dispatch.claim.attemptId,target);
    }
    for(let i=0;i<12;i++)await arrive();
    const startBacklog=await execute(tx=>dueBacklogStatement(scope,"money").execute(tx.db));
    const times:number[]=[],repairTimes:number[]=[];
    const waitOffset=poolWaitMs.length,statementOffset=statementsExecuted;
    const startedMixed=performance.now();
    let arrivals=0,repaired=0,purchases=0,limitOneProbes=0;
    for(let wave=0;wave<4;wave++){
      // All three streams overlap in each wave against the same bounded pool.
      await Promise.all([
        (async()=>{await arrive();arrivals++;})(),
        ...Array.from({length:3},async()=>{
          const start=performance.now();
          const target=await capacityPurchase(h,schema,db!,scope,hot.customer);
          await execute(tx=>target.apply(tx,{kind:"verified",value:target.fact}));
          times.push(performance.now()-start);purchases++;
        }),
        (async()=>{
          expect(await observeResource(db!,scope,{...hotIdentity,originalId:"other"},observationOptions(),async()=>{
            hotReads++;return {kind:"unavailable"};
          },async()=>{})).toBe("busy");
          let cursor:ReadyDueCursor|undefined;
          let healed=0;
          for(let i=0;i<25 && healed<3;i++){
            const start=performance.now();
            const page=await execute(tx=>dueCandidates(tx,scope,"money",1,cursor,true));
            limitOneProbes++;
            const candidate=page[0];
            if(!candidate)break;
            cursor=readyDueCursor(page);
            if(!queued.has(candidate.id))continue;
            const target=queued.get(candidate.id)!;
            const result=await observeResource(db!,scope,target.identity,observationOptions(),async({identity})=>{
              expect(identity.originalId).toBe(candidate.id);
              return {kind:"verified",value:target.fact};
            },target.apply);
            expect(result).toBe("applied");
            queued.delete(candidate.id);repaired++;healed++;repairTimes.push(performance.now()-start);
          }
        })()
      ]);
    }
    const elapsed=(performance.now()-startedMixed)/1000;
    const endBacklog=await execute(tx=>dueBacklogStatement(scope,"money").execute(tx.db));
    expect(hotReads).toBe(1);
    expect(purchases).toBe(12);
    expect(repaired).toBeGreaterThan(arrivals);
    expect(queued.size).toBe(12+arrivals-repaired);
    const receipts=await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.purchase_receipts WHERE customer_id=$1`,[hot.customer]);
    expect(receipts.rows[0]!.n).toBe(1+purchases+repaired);
    console.info(JSON.stringify({phase:"installed-v3-mixed-limit-one",n,purchases,arrivals,repaired,hotReads,limitOneProbes,elapsed,
      purchasesPerSecond:purchases/elapsed,arrivalsPerSecond:arrivals/elapsed,repairsPerSecond:repaired/elapsed,
      purchaseP50:percentile(times,.5),purchaseP95:percentile(times,.95),purchaseP99:percentile(times,.99),
      repairP95:percentile(repairTimes,.95),poolWaitP95:percentile(poolWaitMs.slice(waitOffset),.95),
      poolWaitMax:Math.max(...poolWaitMs.slice(waitOffset)),statements:statementsExecuted-statementOffset,
      peakRssKiB:process.resourceUsage().maxRSS,before:startBacklog.rows[0],after:endBacklog.rows[0],healthyRemaining:queued.size}));
  } finally {
    try{await db?.close();}finally{try{await pool?.end();}finally{await h.stop();}}
  }
},900000);
