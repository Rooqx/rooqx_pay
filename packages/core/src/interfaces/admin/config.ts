import { types } from "node:util";
import { createHash } from "node:crypto";
import { readSecretBytes,readSecretString,type ValidatedRooqxConfig,type AdminConfigInput,type SecretHandle } from "../../foundation/config";
import type { AdminConfig } from "../../types";
import { RooqxError } from "../../foundation/errors";
const invalid=():never=>{throw new RooqxError("VALIDATION_ERROR");};

/** Foundation keeps the original credential and deployment checks. Strip only
 * the SDK-owned admin extensions before invoking its unchanged parser. */
export function adminInput(admin:AdminConfig|undefined):AdminConfigInput|undefined {
  if(admin===undefined)return undefined;
  if(!admin||types.isProxy(admin)||Object.getPrototypeOf(admin)!==Object.prototype)return invalid();
  const keys:Record<string,string[]>={disabled:["mode"],local_preview:["mode"],embedded:["mode","authorize","csrfKey","credentialEvidence"],
    standalone:["mode","secretVersion","network","credentialEvidence"]};
  if(!Object.hasOwn(keys,admin.mode)||Reflect.ownKeys(admin).some(k=>typeof k!=="string"||!keys[admin.mode]!.includes(k)))return invalid();
  for(const k of ["authorize","network","credentialEvidence"] as const){
    if(Object.hasOwn(admin,k)) {
      const f=Object.getOwnPropertyDescriptor(admin,k)?.value;
      if(typeof f!=="function"||types.isProxy(f))return invalid();
    }
  }
  if(admin.mode==="embedded"){
    if(typeof admin.authorize!=="function")return invalid();
    return {mode:"embedded",authorize:admin.authorize as (request:unknown)=>unknown};
  }
  if(admin.mode==="standalone"&&admin.secretVersion!==undefined&&(!Number.isSafeInteger(admin.secretVersion)||admin.secretVersion<1||admin.secretVersion>2147483647))return invalid();
  return {mode:admin.mode};
}
const digest=(value:Uint8Array|string)=>createHash("sha256").update(value).digest();
function matchesKey(handle:SecretHandle,key:Buffer){
  try{return digest(readSecretBytes(handle)).equals(digest(key));}
  catch{
    const text=readSecretString(handle);
    return [key.toString("base64"),key.toString("base64url"),key.toString("hex")].some(x=>digest(x).equals(digest(text)))||
      digest(text).equals(digest(key));
  }
}
/** Validate admin-only key material after foundation's independent-secret checks. */
export function adminConfig(raw:AdminConfig|undefined,config:ValidatedRooqxConfig,statusKey?:Buffer){
  if(config.admin.mode==="disabled")return {mode:"disabled" as const};
  if(!raw||raw.mode!==config.admin.mode||!config.appOrigin)return invalid();
  const origin=new URL(config.appOrigin);
  if(origin.protocol!=="https:"&&(config.deployment!=="local"||config.environment!=="test"||
    !["localhost","127.0.0.1","[::1]"].includes(origin.hostname)))return invalid();
  if(raw.mode==="local_preview") {
    if(config.deployment!=="local"||config.environment!=="test"||!["localhost","127.0.0.1","[::1]"].includes(origin.hostname))return invalid();
    return {mode:raw.mode};
  }
  if(raw.mode==="embedded"){
    let csrfKey:Buffer|undefined;
    if(raw.csrfKey!==undefined){
      if(!types.isUint8Array(raw.csrfKey)||raw.csrfKey.byteLength!==32||new Set(raw.csrfKey).size<16)return invalid();
      csrfKey=Buffer.from(raw.csrfKey);
      for(const s of [config.security.checkoutSigningKey,config.security.tempDataEncryptionKey,...(config.vault.enabled?config.vault.keys.map(k=>k.key):[])]){
        if(s&&matchesKey(s,csrfKey))return invalid();
      }
      for(const cron of [config.cron,config.vercelCron])if(cron.enabled&&matchesKey(cron.secret,csrfKey))return invalid();
      if(statusKey?.equals(csrfKey))return invalid();
    }
    return {mode:raw.mode,authorize:raw.authorize,csrfKey,credentialEvidence:raw.credentialEvidence};
  }
  if(raw.mode==="standalone"&&config.admin.mode==="standalone"){
    const secret=readSecretString(config.admin.secret);
    // Accept canonical encodings of at least 32 random bytes, not a human password.
    const bytes=/^(?:[a-f0-9]{2}){32,128}$/i.test(secret)?Buffer.from(secret,"hex"):
      /^[A-Za-z0-9_-]{43,171}$/.test(secret)&&Buffer.from(secret,"base64url").toString("base64url")===secret?Buffer.from(secret,"base64url"):
      /^[A-Za-z0-9+/]{43,172}={0,2}$/.test(secret)&&Buffer.from(secret,"base64").toString("base64")===secret?Buffer.from(secret,"base64"):null;
    if(!bytes||bytes.length<32||bytes.length>128||new Set(bytes).size<16)return invalid();
    if(statusKey?.equals(bytes))return invalid();
    for(const s of [config.security.checkoutSigningKey,config.security.tempDataEncryptionKey,...(config.vault.enabled?config.vault.keys.map(k=>k.key):[])])
      if(s&&matchesKey(s,bytes))return invalid();
    for(const cron of [config.cron,config.vercelCron])if(cron.enabled&&matchesKey(cron.secret,bytes))return invalid();
    return {mode:raw.mode,secret,secretBytes:bytes,secretVersion:raw.secretVersion??1,network:raw.network,credentialEvidence:raw.credentialEvidence};
  }
  return invalid();
}
export type InstalledAdmin=ReturnType<typeof adminConfig>;
