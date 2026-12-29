import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { runtime } from "./runtime.ts";
import { deliver, SyntheticCarrier } from "./carrier.ts";

/** Explicit bounded local operator run. No browser route promotes status to
 * receipt or dispatches the carrier. Use the same private merchant directory. */
async function main() {
  const carrierDir=process.env.RQXP042_CARRIER_DIR;
  if(!process.env.RQXP042_STORE_DIR||!carrierDir||!isAbsolute(carrierDir)||
      !/^rqxp042_carrier_[A-Za-z0-9_-]+$/.test(carrierDir.split("/").at(-1)??""))throw Error("isolated_directories_required");
  mkdirSync(carrierDir,{recursive:true,mode:0o700});
  const stat=lstatSync(carrierDir);
  if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077)!==0)throw Error("unsafe_carrier_directory");
  const rt=await runtime();
  if(!rt.pay)throw Error("qualified_installation_required");
  try {
    const hooks=await rt.pay.deliverHooks();
    const file=join(carrierDir,"carrier.sqlite"),carrier=new SyntheticCarrier(file);
    chmodSync(file,0o600);
    const counts:Record<string,number>={};
    for(const task of rt.store.deliveryTasks()){
      const result=deliver(rt.store,carrier,task.order_id);counts[result]=(counts[result]??0)+1;
    }
    console.log(JSON.stringify({hooks,syntheticCarrier:counts}));
  } finally {await rt.pay.close();}
}
main().catch(()=>{console.error("Worker unavailable or outcome uncertain; reconcile the same tasks.");process.exitCode=1;});
