import assert from "node:assert/strict";

/** Positive acceptance depends on independently queried actual PG, provider
 * journal and recipient storage; no child marker or success callback. */
export function assertDeployedFinancialEvidence(e,remote,recipient,expected){
  const scope={project_id:expected.projectId,environment:"test",customer_id:expected.customerId};
  assert.equal(e.payments.length,1);assert.equal(e.attempts.length,1);assert.equal(e.orders.length,1);
  const [p]=e.payments,[a]=e.attempts,[o]=e.orders;
  for(const row of [p,a,o])for(const [k,v] of Object.entries(scope))assert.equal(row[k],v);
  assert.equal(a.order_id,o.order_id);assert.equal(a.revision_id,o.revision_id);assert.equal(a.session_id,o.session_id);
  assert.equal(p.order_id,o.order_id);assert.equal(p.revision_id,o.revision_id);assert.equal(p.attempt_id,a.id);
  assert.equal(p.account_id,expected.accountId);assert.equal(a.account_id,expected.accountId);
  assert.equal(p.currency,"USD");assert.equal(p.amount_minor,"100");assert.equal(p.status,"succeeded");
  assert.equal(p.capture_id,remote.charge);assert(p.captured_at instanceof Date&&Number.isFinite(p.captured_at.getTime()));assert.equal(p.captured_at.getTime(),remote.created*1000);assert.equal(a.reference,remote.reference);
  assert.equal(a.remote_session_id,remote.session);assert.equal(a.remote_intent_id,remote.intent);
  assert.equal(a.attempts,1);assert.equal(remote.mutations,1);assert(remote.reads>=1);assert.equal(remote.captured,1);
  assert.equal(o.external_ref,expected.orderReference);assert.equal(o.session_id,expected.sessionId);
  assert.equal(o.amount_minor,"100");assert.equal(o.currency,"USD");assert.equal(o.session_state,"completed");
  const dispatch=e.facts.filter(f=>f.kind==="checkout_dispatch");
  assert.equal(dispatch.length,1);assert.equal(dispatch[0].payment_id,p.id);for(const [k,v] of Object.entries(scope))assert.equal(dispatch[0][k],v);assert.equal(dispatch[0].account_id,expected.accountId);
  const wire=dispatch[0].facts;
  assert.equal(wire.version,1);assert.equal(wire.operationId,a.id);assert.equal(wire.requestKey,a.reference);
  assert.match(wire.digest,/^[a-f0-9]{64}$/);assert.equal(wire.digest,remote.wireDigest);
  assert.equal(expected.authority.order,JSON.stringify([expected.accountId,a.id,wire.digest]));assert.equal(expected.authority.attempt,wire.digest);
  assert.deepEqual({...expected.authority.totals},{sessions:1,mutations:1,captured:1});assert.equal(remote.operationId,a.id);
  assert.deepEqual(e.effects,{captures:1,capturedMinor:"100",receipts:1,grants:1,purchaseCreditBuckets:0,refunds:0,hooks:1+(expected.reviewHooks??0)});
  assert.equal(e.receipts.length,1);assert.equal(e.grants.length,1);
  const [receipt]=e.receipts,[grant]=e.grants;
  for(const row of [receipt,grant])for(const [k,v] of Object.entries(scope))assert.equal(row[k],v);
  assert.equal(receipt.id,expected.receiptId);assert.equal(receipt.order_id,o.order_id);assert.equal(receipt.payment_id,p.id);
  assert.equal(grant.receipt_id,receipt.id);assert.equal(grant.payment_id,p.id);assert.equal(grant.feature_key,"download");
  assert(grant.valid_from instanceof Date&&Number.isFinite(grant.valid_from.getTime()));assert.equal(grant.valid_until,null);assert.equal(grant.revoked_at,null);
  assert.equal(e.outbox.length,1+(expected.reviewHooks??0));
  const delivered=e.outbox.filter(row=>row.receipt_id===receipt.id);
  assert.equal(delivered.length,1);const [outbox]=delivered;
  assert.equal(outbox.project_id,expected.projectId);assert.equal(outbox.environment,"test");assert.equal(outbox.destination,"sdk");
  assert.equal(outbox.state,"delivered");
  assert.equal(recipient.length,1);assert.equal(recipient[0].receiptId,expected.receiptId);
  assert.equal(recipient[0].projectId,expected.projectId);assert.equal(recipient[0].environment,"test");
  assert.equal(recipient[0].destination,"sdk");assert(receiverKey(recipient[0].deliveryKey));assert.equal(recipient[0].deliveryKey,outbox.delivery_key);
  return {captures:1,receipts:1,grants:1,recipientEffects:1,providerMutations:1,providerReads:remote.reads};
}
const receiverKey=value=>typeof value==="string"&&value.length>0;
