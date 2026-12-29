// Child intentionally exits after the durable carrier send, before merchant
// acknowledgement. The follow-up process uses the real lookup-only helper.
import { readFileSync,chmodSync } from "node:fs";
import assert from "node:assert/strict";
import { Store } from "../../app/store/store.ts";
import { deliver,SyntheticCarrier } from "../../app/store/carrier.ts";
const config=JSON.parse(readFileSync(process.argv[2]!,"utf8"));
assert(process.env.NODE_ENV==="test"&&config.store.includes("/rqxp042_merchant/")&&config.carrier.includes("/rqxp042_carrier_fixture/"));
const store=new Store(config.store,config.scope),carrier=new SyntheticCarrier(config.carrier);
chmodSync(config.carrier,0o600);
for(const task of store.deliveryTasks()) {
  const result=deliver(store,carrier,task.order_id,()=>{if(process.argv[3]==="lose")process.exit(73);});
  console.log(result);
}
