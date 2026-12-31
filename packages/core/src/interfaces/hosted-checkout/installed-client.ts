import { constants,openSync,readFileSync,fstatSync,closeSync,lstatSync,realpathSync } from "node:fs";
import { dirname,isAbsolute,resolve } from "node:path";
import { callInstalledCheckout,type CheckoutSocketAccess,type OperationsClientEndpoint } from "../operations/local-transport";
import { record,type Intent } from "../../infra/database/operations-protocol";
import { RooqxError } from "../../foundation/errors";
import type { CheckoutPresentation,CheckoutStartResult,InstalledCheckoutSelector,PayConfig } from "../../types";
import type { ValidatedRooqxConfig } from "../../foundation/config";
declare const CORE_OPERATIONS_VERSION:string;
const denied=():never=>{throw new RooqxError("UNSUPPORTED_CAPABILITY");};
const invalid=():never=>{throw new RooqxError("VALIDATION_ERROR");};

function privateRead(path:string,uid:number,secret:boolean):Buffer{
  if(!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path)throw Error("invalid provisioned path");
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const s=fstatSync(fd);if(!s.isFile()||s.uid!==uid||s.nlink!==1||s.size<1||s.size>65536||
      (secret?(s.mode&0o077)!==0:(s.mode&0o022)!==0))throw Error("invalid provisioned file");
    const body=readFileSync(fd);if(body.length!==s.size)throw Error("provisioned file changed");return body;
  }finally{closeSync(fd);}
}
/** No runtime/API-supplied path, pin, CA or transport. A distinct owner places
 * one manifest in a fixed root-controlled installation directory. */
export function installedClient(selector:InstalledCheckoutSelector,input:PayConfig,config:ValidatedRooqxConfig){
  if(Object.keys(selector).sort().join(",")!=="environment,installationId,kind,projectId,readinessNonce"||
    selector.kind!=="installed-stripe-checkout-v1"||selector.environment!=="test"||config.environment!=="test"||config.deployment!=="deployed"||
    selector.projectId!==input.projectId||selector.installationId!==input.privacy.installationId||selector.readinessNonce!==input.privacy.readinessNonce||
    !/^[A-Za-z0-9_-]{1,96}$/.test(selector.installationId)||!config.appOrigin||input.recovery!==undefined)return invalid();
  const scope={projectId:selector.projectId,installationId:selector.installationId,readinessNonce:selector.readinessNonce};
  const path="/etc/rooqx-pay/checkout/"+selector.installationId+".json";
  const runtimeUid=process.getuid?.();if(runtimeUid===undefined||runtimeUid===0)return denied();
  let endpoint:OperationsClientEndpoint,access:CheckoutSocketAccess;
  try{
    for(const dir of ["/etc","/etc/rooqx-pay","/etc/rooqx-pay/checkout"]){
      const d=lstatSync(dir);if(!d.isDirectory()||realpathSync(dir)!==dir||d.uid!==0||(d.mode&0o022)!==0)throw Error();
    }
    const raw=record(JSON.parse(privateRead(path,0,false).toString("utf8")));
    if(!raw||Object.keys(raw).sort().join(",")!=="ca,cert,groupId,key,ownerUid,projectId,readinessNonce,runtimeUid,serverPin,socket"||
      raw.projectId!==scope.projectId||raw.readinessNonce!==scope.readinessNonce||raw.runtimeUid!==runtimeUid||
      typeof raw.ownerUid!=="number"||!Number.isSafeInteger(raw.ownerUid)||raw.ownerUid===runtimeUid||raw.ownerUid<=0||
      typeof raw.groupId!=="number"||!Number.isSafeInteger(raw.groupId)||raw.groupId<0||
      typeof raw.socket!=="string"||typeof raw.serverPin!=="string"||typeof raw.ca!=="string"||typeof raw.cert!=="string"||typeof raw.key!=="string")throw Error();
    if(dirname(raw.ca)!=="/etc/rooqx-pay/checkout"||dirname(raw.cert)!=="/etc/rooqx-pay/checkout")throw Error();
    // Owner-controlled anchor and separate runtime private client key.
    if(!raw.socket.startsWith("/run/rooqx-pay/")||dirname(raw.socket)!=="/run/rooqx-pay/"+selector.installationId)throw Error();
    const base=lstatSync("/run/rooqx-pay");if(!base.isDirectory()||base.uid!==0||(base.mode&0o022)!==0||realpathSync("/run/rooqx-pay")!=="/run/rooqx-pay")throw Error();
    access={ownerUid:raw.ownerUid,runtimeUid,groupId:raw.groupId};
    endpoint={socket:raw.socket,version:CORE_OPERATIONS_VERSION,serverPin:raw.serverPin,
      ca:privateRead(raw.ca,0,false),cert:privateRead(raw.cert,0,false),key:privateRead(raw.key,runtimeUid,true)};
  }catch{return denied();}
  const shutdown=new AbortController();
  const call=async(intent:Intent,signal?:AbortSignal)=>callInstalledCheckout(endpoint,intent,AbortSignal.any([shutdown.signal,...(signal?[signal]:[])]),access);
  return {
    origin:config.appOrigin,origins:["https://checkout.stripe.com"],
    async ready(){const r=await call({action:"checkout.ready",...scope});if(r.status!=="ok"){process.stderr.write("installed checkout client ready status="+r.status+"\n");return denied();}},
    async presentation(token:string):Promise<CheckoutPresentation>{
      const r=await call({action:"checkout.present",...scope,token});
      if(r.status!=="ok"||!r.checkoutView||r.checkoutView.form&&r.checkoutView.form.action!=="/api/pay/checkout/"+token+"/start")return denied();
      return r.checkoutView;
    },
    async start(token:string,presentation:"browser"|"redirect",proof?:string,signal?:AbortSignal):Promise<CheckoutStartResult>{
      const r=await call({action:"checkout.start",...scope,token,presentation,...(proof===undefined?{}:{proof})},signal);
      if(r.status==="denied")return denied();
      return r.status==="ok"&&r.checkoutStart?r.checkoutStart:{state:"pending"};
    },
    async webhook(request:Request){
      const reply=(status:number)=>new Response(null,{status,headers:{"Cache-Control":"no-store"}});
      if(request.method!=="POST")return reply(400);
      if(request.bodyUsed||!request.body||request.body.locked||request.headers.has("content-encoding")&&request.headers.get("content-encoding")!=="identity")return reply(400);
      const length=request.headers.get("content-length");
      if(length!==null&&!/^\d+$/.test(length))return reply(400);
      if(length!==null&&Number(length)>1_048_576)return reply(413);
      const reader=request.body.getReader(),buffer=new Uint8Array(1_048_576);let size=0,chunks=0;
      const signal=AbortSignal.any([request.signal,AbortSignal.timeout(15_000)]);
      const abort=()=>{void reader.cancel().catch(()=>undefined);};
      signal.addEventListener("abort",abort,{once:true});
      try{
        while(true){
          if(signal.aborted)return reply(400);const item=await reader.read();
          if(signal.aborted)return reply(400);if(item.done)break;
          if(++chunks>1_048_577||size+item.value.length>buffer.length){abort();return reply(413);}
          buffer.set(item.value,size);size+=item.value.length;
        }
        if(length!==null&&Number(length)!==size)return reply(400);
      }catch{return reply(400);}finally{signal.removeEventListener("abort",abort);reader.releaseLock();}
      const signature=request.headers.get("stripe-signature")??"";
      const result=await call({action:"checkout.webhook",...scope,body:Buffer.from(buffer.subarray(0,size)).toString("base64"),signature},signal);
      return reply(result.status==="ok"&&result.checkoutWebhookStatus!==undefined?result.checkoutWebhookStatus:503);
    },
    async reconcile(signal:AbortSignal){
      const r=await call({action:"checkout.reconcile",...scope},signal);
      if(r.status!=="ok"||!r.checkoutRecovery)return denied();
      return r.checkoutRecovery;
    },
    close(){shutdown.abort();endpoint.key.fill(0);}
  };
}
