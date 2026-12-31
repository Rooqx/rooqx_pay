// Keep the existing public runtime export name and legacy three-argument
// contract. Only an explicitly discriminated owner provisioning call selects
// checkout; no request-time action, endpoint fallback or implicit permission.
import { startInstalledOperationsHost as legacy } from "./installed-host";
import { startInstalledCheckoutHost } from "./installed-checkout";
import { record } from "../../infra/database/operations-protocol";

export async function startInstalledOperationsHost(...args){
  if(args.length===3)return legacy(...args);
  if(args.length!==4)throw Error("invalid installed operations provision");
  const [endpoint,selection,paths,source]=args;
  const selected=record(selection);
  if(!selected||Object.keys(selected).sort().join(",")!=="access,kind"||selected.kind!=="checkout-offline-v1")
    throw Error("invalid checkout owner provision");
  const access=record(selected.access);
  if(!access||Object.keys(access).sort().join(",")!=="groupId,ownerUid,runtimeUid"||
    !Number.isSafeInteger(access.ownerUid)||access.ownerUid<=0||!Number.isSafeInteger(access.runtimeUid)||access.runtimeUid<=0||
    access.runtimeUid===access.ownerUid||!Number.isSafeInteger(access.groupId)||access.groupId<0)
    throw Error("invalid checkout owner provision");
  return startInstalledCheckoutHost(endpoint,Object.freeze({...access}),paths,source);
}
