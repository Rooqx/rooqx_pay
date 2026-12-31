import { types } from "node:util";
import { parseConfig,readSecretString,readSecretBytes, type RooqxConfigInput } from "../../foundation/config";
import { DEFAULT_REFERENCE_PREFIX } from "../../foundation/reference";
import { isSupportedCurrency } from "../../foundation/money";
import type { ProviderAdapter } from "../../infra/providers/contract";
import type { PayConfig,ProviderId,ProviderAccount } from "../../types";
import { parse,invalid,unsupported,opaque,provider,uuid } from "./validation";
import { z } from "zod";
import { adminConfig,adminInput } from "../admin/config";
import { installedClient } from "../hosted-checkout/installed-client";
import { checkoutBinding } from "../hosted-checkout/config";

const accounts=z.array(z.strictObject({provider,accountId:uuid,merchantRef:opaque})).max(3);
const routing=z.strictObject({byCurrency:z.record(z.string().refine(isSupportedCurrency),provider).optional(),fallback:provider.optional()});
// Preflight the data tree before any spread or foundation parser. Opaque handles
// are checked separately; never enumerate their private connection state.
function preflight(value:unknown,path:string[]=[],seen=new WeakSet<object>()) {
  if(types.isProxy(value)) return invalid();
  if(value===null||typeof value!=="object") return;
  if(path.join(".")==="database"||(/^webhooks\.\d+\.adapter$/.test(path.join(".")))) return;
  if(types.isUint8Array(value)) {
    if(!["security.checkoutSigningKey","security.tempDataEncryptionKey","status.rateKey","admin.csrfKey"].includes(path.join("."))||
      ![Uint8Array.prototype,Buffer.prototype].includes(Object.getPrototypeOf(value))||
      Reflect.ownKeys(value).some(k=>typeof k!=="string"||!/^\d+$/.test(k))) return invalid();
    return;
  }
  if(seen.has(value)||path.length>10) return invalid();
  seen.add(value);
  try {
    const array=Array.isArray(value);
    if(array?Object.getPrototypeOf(value)!==Array.prototype:Object.getPrototypeOf(value)!==Object.prototype) return invalid();
    for(const k of Reflect.ownKeys(value)) {
      if(array&&k==="length") continue;
      const d=Object.getOwnPropertyDescriptor(value,k);
      if(typeof k!=="string"||["__proto__","prototype","constructor"].includes(k)||!d?.enumerable||!("value" in d)||
        (array&&!/^\d+$/.test(k))) return invalid();
      preflight(d.value,[...path,k],seen);
    }
    if(array&&Object.keys(value).length!==value.length) return invalid();
  } finally {seen.delete(value);}
}
const epoch=z.strictObject({installationId:opaque,readinessNonce:uuid});
/** Enforce the foundation's startup rules before creating a pool; never synthesize merchant proof. */
export function sdkConfig(input:PayConfig) {
  if(!input||typeof input!=="object"||types.isProxy(input)||Object.getPrototypeOf(input)!==Object.prototype) return invalid();
  preflight(input);
  const allowed=new Set(["environment","deployment","database","schema","referencePrefix","appOrigin","allowedDestinations","projectId","authorize",
    "resolveCustomer","providers","webhooks","routing","plans","planRevisions","packs","vault","security","cron","vercelCron","admin","checkout","status","hooks","privacy","recovery","checkoutStart","installedCheckout"]);
  for(const k of Reflect.ownKeys(input)) {
    if(typeof k!=="string"||!allowed.has(k)||!("value" in Object.getOwnPropertyDescriptor(input,k)!)) return invalid();
  }
  const {projectId,authorize,resolveCustomer,providers,webhooks,routing:rawRouting,planRevisions,status,hooks,privacy,recovery,checkoutStart,installedCheckout,admin,...root}=input;
  parse(uuid,projectId);
  if(typeof authorize!=="function"||types.isProxy(authorize)||resolveCustomer!==undefined&&(typeof resolveCustomer!=="function"||types.isProxy(resolveCustomer))) return invalid();
  const scopeEpoch=parse(epoch,privacy);
  const registered=parse(accounts,providers===undefined?[]:providers);
  const map=new Map<ProviderId,ProviderAccount>();
  for(const p of registered) {
    if(map.has(p.provider)||registered.filter(a=>a.accountId===p.accountId).length!==1) return invalid();
    map.set(p.provider,p);
  }
  const routes=parse(routing,rawRouting===undefined?{}:rawRouting);
  for(const p of [...Object.values(routes.byCurrency??{}),routes.fallback]) if(p!==undefined&&!map.has(p)) return invalid();
  // These factory credentials need independently qualified operation resolvers. Do not silently use
  // environment credentials or manufacture a foundation scope proof from an account label.
  if(Object.keys(process.env).some(k=>/^(STRIPE|PAYSTACK|FLUTTERWAVE)_(SECRET_KEY|WEBHOOK_SECRET)(?:_PREVIOUS)?$/.test(k)&&process.env[k])) return unsupported();
  const checkout=root.checkout===undefined?{}:parse(z.strictObject({pullVerifyOnStatus:z.boolean().optional()}),root.checkout);
  const config=parseConfig({...root,admin:adminInput(admin),checkout:{pullVerifyOnStatus:false,...checkout}} as RooqxConfigInput,process.env);
  if(installedCheckout!==undefined&&checkoutStart!==undefined)return invalid();
  const installed=installedCheckout===undefined?undefined:installedClient(installedCheckout,input,config);
  const startBinding=checkoutBinding(checkoutStart,input,config);
  let reconcile:NonNullable<PayConfig["recovery"]>["reconcile"]|undefined;
  if(recovery!==undefined) {
    if(!recovery||Object.getPrototypeOf(recovery)!==Object.prototype||
       Reflect.ownKeys(recovery).length!==5||Object.keys(recovery).some(k=>!["projectId","environment","installationId","readinessNonce","reconcile"].includes(k))||
       recovery.projectId!==projectId||recovery.environment!==config.environment||
       recovery.installationId!==scopeEpoch.installationId||recovery.readinessNonce!==scopeEpoch.readinessNonce||
       typeof recovery.reconcile!=="function"||types.isProxy(recovery.reconcile)) return invalid();
    // Capture the trusted service function, never a request-supplied callback or raw DB.
    const installedReconcile=recovery.reconcile;
    reconcile=signal=>installedReconcile(signal);
  }
  if(installed)reconcile=installed.reconcile;
  if((config.cron.enabled||config.vercelCron.enabled)&&!reconcile) return unsupported();
  if(config.checkout.pullVerifyOnStatus) return unsupported();
  const endpoints=new Map<ProviderId,{adapter:Pick<ProviderAdapter,"scope"|"parseAndVerifyWebhook">;admit:(request:Request)=>Promise<boolean>}>();
  if(installed&&(webhooks!==undefined||hooks!==undefined))return invalid();
  if(webhooks!==undefined) {
    if(types.isProxy(webhooks)||!Array.isArray(webhooks)||webhooks.length>3) return invalid();
    for(const entry of webhooks) {
      if(!entry||types.isProxy(entry)||Object.getPrototypeOf(entry)!==Object.prototype||Reflect.ownKeys(entry).length!==3||
        Reflect.ownKeys(entry).some(k=>typeof k!=="string"||!["provider","adapter","admit"].includes(k)||!("value" in Object.getOwnPropertyDescriptor(entry,k)!))) return invalid();
      const p=parse(provider,entry.provider),registered=map.get(p);
      const candidate=entry.adapter;
      if(!registered||endpoints.has(p)||!candidate||types.isProxy(candidate)||typeof entry.admit!=="function"||types.isProxy(entry.admit)) return invalid();
      const scope=Object.getOwnPropertyDescriptor(candidate,"scope"),verify=Object.getOwnPropertyDescriptor(candidate,"parseAndVerifyWebhook");
      if(!scope||!("value" in scope)||!verify||!("value" in verify)||typeof verify.value!=="function"||types.isProxy(verify.value)) return invalid();
      const binding=parse(z.strictObject({provider,merchantRef:opaque,environment:z.enum(["test","live"]),apiVersion:opaque}),scope.value);
      if(binding.provider!==p||binding.merchantRef!==registered.merchantRef||binding.environment!==config.environment) return invalid();
      const qualified=verify.value as ProviderAdapter["parseAndVerifyWebhook"],admit=entry.admit;
      endpoints.set(p,{adapter:{scope:binding,parseAndVerifyWebhook:(raw,headers)=>qualified.call(candidate,raw,headers)},admit:async request=>(await admit(request))===true});
    }
  }
  const pinnedPlans=parse(z.record(opaque,uuid),planRevisions===undefined?{}:planRevisions);
  for(const name of Object.keys(pinnedPlans)) if(!Object.hasOwn(config.plans,name)) return invalid();
  if(config.referencePrefix!==DEFAULT_REFERENCE_PREFIX) return unsupported();
  let statusKey:Buffer|undefined, clientIp:((request:Request)=>string)|undefined;
  if(status!==undefined) {
    if(!status||types.isProxy(status)||Object.getPrototypeOf(status)!==Object.prototype||Reflect.ownKeys(status).length!==2||
      !Object.getOwnPropertyDescriptor(status,"rateKey")||!Object.getOwnPropertyDescriptor(status,"clientIp")) return invalid();
    const key=Object.getOwnPropertyDescriptor(status,"rateKey")!,ip=Object.getOwnPropertyDescriptor(status,"clientIp")!;
    if(!("value" in key)||!("value" in ip)||!types.isUint8Array(key.value)||types.isProxy(key.value)||key.value.byteLength!==32||typeof ip.value!=="function"||types.isProxy(ip.value)) return invalid();
    statusKey=Buffer.from(key.value as Uint8Array);clientIp=ip.value as typeof clientIp;
    if(statusKey.every(x=>x===statusKey![0])) return invalid();
    for(const secret of [config.security.checkoutSigningKey,config.security.tempDataEncryptionKey,...(config.vault.enabled?config.vault.keys.map(k=>k.key):[])])
      if(secret&&Buffer.from(readSecretBytes(secret)).equals(statusKey)) return invalid();
    for(const cron of [config.cron,config.vercelCron]) if(cron.enabled&&Buffer.from(readSecretString(cron.secret)).equals(statusKey)) return invalid();
  }
  let hook:PayConfig["hooks"] = undefined;
  if(hooks!==undefined) {
    if(!hooks||types.isProxy(hooks)||Object.getPrototypeOf(hooks)!==Object.prototype||Reflect.ownKeys(hooks).some(k=>k!=="onPaymentSucceeded")) return invalid();
    const d=Object.getOwnPropertyDescriptor(hooks,"onPaymentSucceeded");
    if(d&&(!("value" in d)||typeof d.value!=="function"||types.isProxy(d.value))) return invalid();
    hook=d?{onPaymentSucceeded:d.value as NonNullable<NonNullable<PayConfig["hooks"]>["onPaymentSucceeded"]>}:undefined;
  }
  const installedAdmin=adminConfig(admin,config,statusKey);
  return {config,installedAdmin,scope:{projectId,environment:config.environment},authorize,resolveCustomer,map,routes,scopeEpoch,statusKey,clientIp,
    hook,endpoints,pinnedPlans,reconcile,startBinding,installed,cronSecret:config.cron.enabled?readSecretString(config.cron.secret):undefined,
    vercelSecret:config.vercelCron.enabled?readSecretString(config.vercelCron.secret):undefined};
}
