import { actionPermission,type OperationsAuthorityStore,type OperatorGrant } from "../../infra/database/operations-authority";
import { parsePayload,type Request,type Payload } from "../../infra/database/operations-protocol";
export type InstalledDispatch=(grant:OperatorGrant,request:Request,signal:AbortSignal)=>Promise<Payload>;
const unknown=(request:Request):Payload=>({status:request.intent.action==="doctor"||request.intent.action==="plan.compare"||request.intent.action==="checkout.present"||request.intent.action==="checkout.ready"?"unavailable":"outcome_unknown"});
export function createAuthenticatedHandler(store:OperationsAuthorityStore,dispatch:InstalledDispatch){
  return async(peer:string,request:Request,signal:AbortSignal):Promise<Payload>=>{
    const permission=actionPermission(request.intent.action),grant=store.current(peer);
    if(!grant||signal.aborted||!store.same(grant,permission))return {status:"denied"};
    const extras=request.intent.action==="plan.apply"?["plan:dispatch","plan:finalize"]:request.intent.action==="plan.recover"?["plan:finalize"]:request.intent.action==="checkout.start"?["checkout:ready","checkout:present","checkout:reconcile","checkout:webhook"]:request.intent.action==="checkout.ready"?["checkout:present","checkout:start","checkout:reconcile","checkout:webhook"]:[];
    if(extras.some(p=>!store.same(grant,p)))return {status:"denied"};
    if(request.intent.action==="checkout.webhook"&&!store.admitCheckoutWebhook(grant))return {status:"ok",checkoutWebhookStatus:429};
    if(!store.admit(grant,request.intent.action,request.id))return {status:"denied"};
    if(signal.aborted||!store.same(grant,permission))return {status:"denied"};
    try{
      const result=parsePayload(await dispatch(grant,request,signal),request.intent.action);
      if(!store.same(grant,permission)||extras.some(p=>!store.same(grant,p)))return unknown(request);
      return result??unknown(request);
    }catch{return unknown(request);}
  };
}
