// Private worker-only installed config, never routed to a guest or provider.
// The scheduler has already drained SDK success hooks before this worker
// runs. Carrier recovery uses the actual worker:once entry point.
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
const path=process.env.RQXP042_RECOVERY_WORKER_CONFIG;
assert(process.env.NODE_ENV==="test"&&path&&path.endsWith("/worker.json"));
const f=JSON.parse(readFileSync(path,"utf8"));
assert(["127.0.0.1","localhost","[::1]"].includes(new URL(f.database).hostname));
assert(f.checkoutStart.environment==="test");
export const installation={
  provisionGuest:async()=>{throw Error("worker may not provision guests");},
  config:{
    projectId:f.projectId,database:f.database,schema:f.schema,providers:f.providers,routing:f.routing,privacy:f.privacy,
    security:{checkoutSigningKey:Buffer.from(f.signing,"hex"),tempDataEncryptionKey:Buffer.from(f.temp,"hex")},
    status:{rateKey:Buffer.from(f.rate,"hex"),clientIp:()=>"127.0.0.1"},
    checkoutStart:{...f.checkoutStart,withApproval:async(_lookup,use)=>use(null),
      send:async()=>{throw Error("worker has no checkout dispatch authority");},reserveNonce:async()=>false,isTempKeyActive:()=>true}
  }
};
