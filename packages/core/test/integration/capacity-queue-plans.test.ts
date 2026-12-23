import { expect, test } from "vitest";
import { startPostgres } from "./postgres";
import { financialGraph, insertGraph, install, provision } from "./initial-schema-fixtures";

/** Measure existing peer selectors without changing peer processors or installing indexes. */
test("F33 inbox, hook, history and legacy cleanup predicate plans",async()=>{
  const n=Number(process.env.RQXP_CAPACITY_ROWS??1000);
  if(![1000,1000000].includes(n))throw Error("Unsupported capacity fixture size");
  const schema="capacity_peer";
  const h=await startPostgres();
  try{
    await provision(h);await install(h,schema);
    const project=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const hot=financialGraph(project);
    await insertGraph(h.client,schema,hot);
    await h.client.query(`INSERT INTO ${schema}.webhook_events(id,project_id,environment,account_id,kind,payload_digest,envelope,state,created_at,next_reconcile_at)
      SELECT gen_random_uuid(),$1,'test',$2,'synthetic','synthetic','{}',
      CASE WHEN g%100=0 THEN 'pending' ELSE 'processed' END,'2026-01-01',
      CASE WHEN g%200=0 THEN NULL ELSE '2026-01-01'::timestamptz END FROM generate_series(1,$3::int) g`,[project,hot.account,n]);
    await h.client.query(`INSERT INTO ${schema}.hook_deliveries(id,project_id,environment,event_key,destination,delivery_key,envelope,state,created_at,next_reconcile_at)
      SELECT gen_random_uuid(),$1,'test','bench-'||g,'synthetic',gen_random_uuid(),'{}',
      CASE WHEN g%100=0 THEN 'pending' ELSE 'delivered' END,'2026-01-01',
      CASE WHEN g%200=0 THEN NULL ELSE '2026-01-01'::timestamptz END FROM generate_series(1,$2::int) g`,[project,n]);
    await h.client.query(`INSERT INTO ${schema}.payment_events(id,project_id,environment,customer_id,account_id,payment_id,case_id,fact_key,kind,source,correlation_id,observed_at,facts)
      SELECT gen_random_uuid(),$1,'test',$2,$3,$4,$5,'bench-'||g,
      CASE WHEN g%100=0 THEN 'case_transition' ELSE 'observed' END,'synthetic',gen_random_uuid(),'2026-01-01','{}'
      FROM generate_series(1,$6::int) g`,[project,hot.customer,hot.account,hot.payment,hot.adjustment,n]);
    await h.client.query(`INSERT INTO ${schema}.checkout_tokens(id,project_id,environment,session_id,token_hash,expires_at)
      SELECT gen_random_uuid(),$1,'test',$2,decode(md5(g::text),'hex'),CASE WHEN g%100=0 THEN '2026-01-01'::timestamptz ELSE '2099-01-01'::timestamptz END
      FROM generate_series(1,$3::int) g`,[project,hot.session,n]);
    await h.client.query(`ANALYZE ${schema}.webhook_events; ANALYZE ${schema}.hook_deliveries; ANALYZE ${schema}.payment_events; ANALYZE ${schema}.checkout_tokens`);
    const eligible="((state IN ('pending','failed') AND (next_reconcile_at IS NULL OR next_reconcile_at<=clock_timestamp())) OR (state='claimed' AND (lease_until IS NULL OR lease_until<=clock_timestamp())))";
    const queries:Array<[string,string,unknown[]]>=[
      ["inbox-claim",`SELECT * FROM ${schema}.webhook_events WHERE project_id=$1 AND environment='test' AND ${eligible} ORDER BY next_reconcile_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[project]],
      ["hook-claim",`SELECT * FROM ${schema}.hook_deliveries WHERE project_id=$1 AND environment='test' AND ${eligible} ORDER BY coalesce(case when state='claimed' then lease_until else next_reconcile_at end, created_at),id LIMIT 1 FOR UPDATE SKIP LOCKED`,[project]],
      ...(["webhook_events","hook_deliveries"] as const).map(table=>[`${table}-backlog`,`SELECT count(*)::text AS remaining,min(CASE WHEN state='claimed' THEN coalesce(lease_until,created_at) ELSE coalesce(next_reconcile_at,created_at) END) FROM ${schema}.${table} WHERE project_id=$1 AND environment='test' AND ${eligible}`,[project]] as [string,string,unknown[]]),
      ["case-history-actual",`SELECT * FROM ${schema}.payment_events WHERE project_id=$1 AND environment='test' AND account_id=$2 AND payment_id=$3 AND kind IN ('case_transition','case_loss_confirmed')`,[project,hot.account,hot.payment]],
      // Legacy v1 cleanup is global, not a scoped bounded worker. Measure its
      // expiry predicate only; Task 033 owns the replacement and privacy rules.
      ["legacy-expiry-unscoped-read",`SELECT id FROM ${schema}.checkout_tokens WHERE expires_at<statement_timestamp()`,[]],
      ["scoped-expiry-proposal",`SELECT id FROM ${schema}.checkout_tokens WHERE project_id=$1 AND environment='test' AND expires_at<statement_timestamp() ORDER BY expires_at,id LIMIT 25`,[project]]
    ];
    for(const [name,query,params] of queries){
      const result=await h.client.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query}`,params);
      expect(result.rows).toHaveLength(1);
      console.info(JSON.stringify({n,name,plan:result.rows}));
    }
  }finally{await h.stop();}
},900000);
