import { types } from "node:util";
import { z } from "zod";
import type { CheckoutStartBinding,PayConfig } from "../../types";
import type { ValidatedRooqxConfig } from "../../foundation/config";
import { isSupportedCurrency } from "../../foundation/money";
import { RooqxError } from "../../foundation/errors";
import { providerOrigin } from "./security";

const invalid=():never=>{throw new RooqxError("VALIDATION_ERROR");};
const minor=z.string().regex(/^[1-9][0-9]{0,18}$/);
const account=z.strictObject({provider:z.enum(["stripe","paystack","flutterwave"]),accountId:z.string(),merchantRef:z.string()});
const qualification=z.strictObject({
  account,
  credentialEvidence:z.strictObject({binding:account.extend({projectId:z.string(),environment:z.literal("test")}),
    purpose:z.literal("api"),version:z.number().int().positive(),source:z.enum(["environment","vault"]),status:z.literal("verified")}),
  credentialVersion:z.number().int().positive().max(2147483647),credentialSource:z.enum(["environment","vault"]),
  method:z.enum(["card","bank_transfer","direct_debit","mobile_money"]),region:z.string().regex(/^[A-Z]{2}$/),
  apiVersion:z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),currency:z.string().refine(isSupportedCurrency),
  minMinor:minor,maxMinor:minor,validUntil:z.iso.datetime(),origins:z.array(z.string()).min(1).max(5),
  endpoints:z.array(z.strictObject({method:z.literal("POST"),path:z.string().regex(/^\/[A-Za-z0-9_:/.-]{1,128}$/)})).min(1).max(3)
});
/** Validate the explicit synthetic installation after the SDK's structural preflight. */
export function checkoutBinding(raw:CheckoutStartBinding|undefined,input:PayConfig,config:ValidatedRooqxConfig) {
  if(raw===undefined) return;
  const keys=["kind","projectId","environment","installationId","readinessNonce","brand","qualification","withApproval","send","reserveNonce","isTempKeyActive"];
  if(!raw||Object.getPrototypeOf(raw)!==Object.prototype||Object.keys(raw).length!==keys.length||
      Object.keys(raw).some(k=>!keys.includes(k))||raw.kind!=="synthetic-checkout-v1"||
      raw.projectId!==input.projectId||raw.environment!=="test"||config.environment!=="test"||config.deployment!=="local"||
      raw.installationId!==input.privacy.installationId||raw.readinessNonce!==input.privacy.readinessNonce||
      !config.appOrigin||!config.security.checkoutSigningKey||!config.security.tempDataEncryptionKey||
      typeof raw.brand!=="string"||!raw.brand.trim()||raw.brand.length>120||/[\x00-\x1f\x7f]/.test(raw.brand)) return invalid();
  for(const f of [raw.withApproval,raw.send,raw.reserveNonce,raw.isTempKeyActive]) if(typeof f!=="function"||types.isProxy(f)) return invalid();
  // ISO time is data, not an executable Date object in startup configuration.
  const q=qualification.safeParse(raw.qualification);
  if(!q.success) return invalid();
  const data=q.data;
  const evidence=data.credentialEvidence;
  if(evidence.binding.projectId!==input.projectId||evidence.binding.accountId!==data.account.accountId||
      evidence.binding.provider!==data.account.provider||evidence.binding.merchantRef!==data.account.merchantRef||
      evidence.version!==data.credentialVersion||evidence.source!==data.credentialSource) return invalid();
  if(!input.providers?.some(p=>p.accountId===data.account.accountId&&p.provider===data.account.provider&&p.merchantRef===data.account.merchantRef)||
     BigInt(data.minMinor)>BigInt(data.maxMinor)||BigInt(data.maxMinor)>9223372036854775807n||
     (data.account.provider==="flutterwave"&&data.apiVersion!=="v3")) return invalid();
  const origins=data.origins.map(providerOrigin);
  if(origins.includes(config.appOrigin)||new Set(origins).size!==origins.length) return invalid();
  const {withApproval,send,reserveNonce,isTempKeyActive}=raw;
  // Take an immutable snapshot of the installation metadata and its bound functions.
  return Object.freeze({brand:raw.brand,qualification:Object.freeze({...data,account:Object.freeze(data.account),credentialEvidence:Object.freeze({...evidence,binding:Object.freeze(evidence.binding)}),
    origins:Object.freeze(origins),endpoints:Object.freeze(data.endpoints.map(e=>Object.freeze(e)))}),withApproval,send,reserveNonce,isTempKeyActive});
}
