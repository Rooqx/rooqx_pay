import {test} from "node:test";
import assert from "node:assert/strict";
import {assertFreshTarget, incomplete, reopenOrder} from "./operator.mjs";

test("never accepts an external database, backup or supplied target",()=>{
  for(const env of [{DATABASE_URL:"postgres://prod"},{RQXP_DATABASE_URL:"postgres://prod"},{PGHOST:"prod"},{PGDATABASE:"billing"},{RQXP044_BACKUP:"backup.dump"}]) {
    assert.throws(()=>assertFreshTarget([],env),/fixture-only/);
  }
  assert.throws(()=>assertFreshTarget(["postgres://localhost/db"],{}),/fixture-only/);
  assert.doesNotThrow(()=>assertFreshTarget([],{}));
});
test("incomplete or out-of-order evidence cannot reopen a class",()=>{
  assert.deepEqual(reopenOrder({privacy:true,keys:true,provider:true,receipts:false,hooks:true}),["privacy","keys","provider"]);
  assert.deepEqual(reopenOrder({privacy:true,keys:false,provider:true,receipts:true,hooks:true}),["privacy"]);
  assert.deepEqual(incomplete({privacy:true,keys:true,provider:false,receipts:true,hooks:true}),["provider"]);
  assert.deepEqual(reopenOrder({privacy:true,keys:true,provider:true,receipts:true,hooks:true}),["privacy","keys","provider","receipts","hooks"]);
});
