import assert from "node:assert/strict";

/** A durable dispatch candidate reserves the approved amount, but does not recognize money. */
export function assertUnsettledCheckout({payments, attempts, orders, facts, effects}, expected) {
  assert.equal(payments.length,1,"exactly one durable payment candidate");
  assert.equal(attempts.length,1,"exactly one provider attempt");
  assert.equal(orders.length,1,"exactly one joined checkout/revision/order");
  const [payment]=payments,[attempt]=attempts,[order]=orders;
  const scope={project_id:expected.projectId,environment:"test",customer_id:expected.customerId};
  for(const row of [payment,attempt,order]) for(const [key,value] of Object.entries(scope)) assert.equal(row[key],value,key);
  assert.deepEqual(payment,{
    id:payment.id,...scope,order_id:order.order_id,revision_id:order.revision_id,
    account_id:expected.accountId,attempt_id:attempt.id,amount_minor:expected.amountMinor,currency:expected.currency,
    status:"pending",capture_id:null,captured_at:null,fee_minor:null,fee_currency:null,
    refund_status:"none",dispute_status:"none"
  },"approved candidate is not a captured or successful payment");
  assert.equal(typeof payment.id,"string");
  assert.equal(typeof attempt.id,"string");
  assert.notEqual(payment.id,attempt.id);
  assert.deepEqual(attempt,{
    id:attempt.id,...scope,order_id:order.order_id,revision_id:order.revision_id,session_id:expected.sessionId,
    account_id:expected.accountId,reference:expected.reference,remote_session_id:"cs_test_compat",
    remote_intent_id:"pi_compat",remote_item_id:null,state:"usable",attempts:1
  },"same single usable dispatch and provider identity");
  assert.equal(order.session_id,expected.sessionId);
  assert.equal(order.external_ref,expected.orderReference);
  assert.equal(order.revision,1);
  assert.equal(order.amount_minor,expected.amountMinor);
  assert.equal(order.currency,expected.currency);
  assert.equal(order.mode,"payment");
  assert.equal(order.session_state,"open");
  // The checkout route fact is intentionally durable even before settlement.
  // A signed hint alone must not append any additional financial observation.
  assert.deepEqual(facts,[{
    ...scope,account_id:expected.accountId,payment_id:payment.id,kind:"payment_route",source:"checkout",
    fact_key:JSON.stringify(["payment-route",1,payment.id]),
    facts:{attemptId:attempt.id,provider:"stripe",merchantRef:expected.merchantRef,
      route:{method:"card",region:"US",apiVersion:"2025-03-31.basil"}}
  }],"only the original checkout route fact may exist");
  assert.deepEqual(effects,{
    captures:0,capturedMinor:"0",receipts:0,grants:0,purchaseCreditBuckets:0,refunds:0,hooks:0
  },"no recognized funds or purchase-side effects");
}

/** Read only the disposable database; do not filter away wrong-scope rows. */
export async function checkoutEvidence(admin,schema) {
  assert.match(schema,/^[a-z][a-z0-9_]*$/);
  const rows=async sql=>(await admin.query(sql)).rows;
  const payments=await rows(`SELECT id,project_id,environment,customer_id,order_id,revision_id,account_id,attempt_id,
    amount_minor::text,currency,status,capture_id,captured_at,fee_minor,fee_currency,refund_status,dispute_status
    FROM ${schema}.payments ORDER BY id`);
  const attempts=await rows(`SELECT id,project_id,environment,customer_id,order_id,revision_id,session_id,account_id,reference,
    remote_session_id,remote_intent_id,remote_item_id,state,attempts FROM ${schema}.provider_transactions ORDER BY id`);
  const orders=await rows(`SELECT s.project_id,s.environment,s.customer_id,s.id AS session_id,s.order_id,s.revision_id,
    o.external_ref,v.revision,v.amount_minor::text,v.currency,v.mode,s.state AS session_state
    FROM ${schema}.checkout_sessions s JOIN ${schema}.orders o
      ON (o.project_id,o.environment,o.customer_id,o.id)=(s.project_id,s.environment,s.customer_id,s.order_id)
    JOIN ${schema}.order_revisions v
      ON (v.project_id,v.environment,v.customer_id,v.order_id,v.id)=(s.project_id,s.environment,s.customer_id,s.order_id,s.revision_id)
    ORDER BY s.id`);
  const facts=await rows(`SELECT project_id,environment,customer_id,account_id,payment_id,kind,source,fact_key,facts
    FROM ${schema}.payment_events ORDER BY id`);
  const [effects]=await rows(`SELECT
    (SELECT count(*)::int FROM ${schema}.payments WHERE capture_id IS NOT NULL OR captured_at IS NOT NULL OR status='succeeded') AS captures,
    (SELECT coalesce(sum(amount_minor),0)::text FROM ${schema}.payments WHERE capture_id IS NOT NULL OR captured_at IS NOT NULL OR status='succeeded') AS "capturedMinor",
    (SELECT count(*)::int FROM ${schema}.purchase_receipts) AS receipts,
    (SELECT count(*)::int FROM ${schema}.entitlement_grants) AS grants,
    (SELECT count(*)::int FROM ${schema}.credit_buckets WHERE receipt_id IS NOT NULL OR payment_id IS NOT NULL) AS "purchaseCreditBuckets",
    (SELECT count(*)::int FROM ${schema}.refunds) AS refunds,
    (SELECT count(*)::int FROM ${schema}.hook_deliveries) AS hooks`);
  const receipts=await rows(`SELECT id,project_id,environment,customer_id,order_id,payment_id FROM ${schema}.purchase_receipts ORDER BY id`);
  const grants=await rows(`SELECT id,project_id,environment,customer_id,receipt_id,payment_id,feature_key,valid_from,valid_until,revoked_at FROM ${schema}.entitlement_grants ORDER BY id`);
  const outbox=await rows(`SELECT id,project_id,environment,receipt_id,event_key,destination,delivery_key,state,attempts,envelope FROM ${schema}.hook_deliveries ORDER BY id`);
  return {payments,attempts,orders,facts,effects,receipts,grants,outbox};
}


/** Deployed checkout can prepare/read the approved revision, but no start authority exists. */
export function assertPreparedCheckout({payments,attempts,orders,facts,effects},expected){
  assert.deepEqual(payments,[]);assert.deepEqual(attempts,[]);assert.deepEqual(facts,[]);
  assert.equal(orders.length,1);
  const [order]=orders;
  assert.deepEqual(order,{project_id:expected.projectId,environment:"test",customer_id:expected.customerId,
    session_id:expected.sessionId,order_id:order.order_id,revision_id:order.revision_id,external_ref:expected.orderReference,
    revision:1,amount_minor:expected.amountMinor,currency:expected.currency,mode:"payment",session_state:"open"});
  assert.deepEqual(effects,{captures:0,capturedMinor:"0",receipts:0,grants:0,purchaseCreditBuckets:0,refunds:0,hooks:0});
}

/** Negative startup controls compare every fixture table, not just payment totals. */
export async function databaseFingerprint(admin,schema){
  const names=[schema,"compat_merchant"];
  const {rows}=await admin.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname=ANY($1::text[]) ORDER BY schemaname,tablename",[names]);
  const result={};
  for(const row of rows){
    const {schemaname,tablename}=row;
    assert(names.includes(schemaname));assert.match(schemaname,/^[a-z][a-z0-9_]*$/);assert.match(tablename,/^[a-z][a-z0-9_]*$/);
    const data=await admin.query(`SELECT count(*)::int AS entries, md5(coalesce(string_agg(row_to_json(t)::text, E'\\n' ORDER BY row_to_json(t)::text),'')) AS digest FROM "${schemaname}"."${tablename}" t`);
    result[schemaname+"."+tablename]=data.rows[0];
  }
  assert(Object.keys(result).length>5);
  return result;
}
