import { createHmac,timingSafeEqual,createHash } from "node:crypto";
import { RooqxError } from "../../foundation/errors";
import { sealSecret,useSecret,type SecretContext,type VaultAuthority } from "../../infra/vault/cipher";
import type { ValidatedVaultConfig } from "../../foundation/config";

const deny=():never=>{throw new RooqxError("VALIDATION_ERROR");};
const MAX_URL=2048;
export const FORM_LIFETIME_MS=5*60_000;

/** Provider origins are exact canonical HTTPS origins, not suffixes or wildcard hosts. */
export function providerOrigin(raw:string):string {
  const u=new URL(raw);
  if (u.protocol!=="https:"||u.username||u.password||u.port||u.origin!==raw||!/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(u.hostname)) return deny();
  return u.origin;
}

/** Never emit or store an unapproved URL, including an approved host's credential-bearing alias. */
export function providerUrl(raw:string,origins:readonly string[]):string {
  if(typeof raw!=="string"||raw.length>MAX_URL||/[\x00-\x20\x7f\\]/.test(raw)||/%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i.test(raw)) return deny();
  const u=new URL(raw);
  if(u.protocol!=="https:"||u.username||u.password||u.port||!origins.includes(u.origin)||u.hash||
    raw!==u.href) return deny();
  return u.href;
}

function mac(key:Buffer,digest:Buffer,session:string,epoch:string,expiry:number) {
  return createHmac("sha256",key).update(JSON.stringify(["rqxp-checkout-start-v1",digest.toString("hex"),session,epoch,expiry])).digest();
}
/** Short-lived form proof is bound to this capability, session, purpose and restore epoch. */
export function formProof(key:Buffer,digest:Buffer,session:string,epoch:string,expiry:number):string {
  return expiry+"."+mac(key,digest,session,epoch,expiry).toString("base64url");
}
export function checkProof(key:Buffer,digest:Buffer,session:string,epoch:string,proof:string,now:number,cutoff:number):boolean {
  const m=/^([0-9]{1,16})\.([A-Za-z0-9_-]{43})$/.exec(proof);
  if(!m) return false;
  const end=Number(m[1]),signature=Buffer.from(m[2]!,"base64url");
  return Number.isSafeInteger(end)&&String(end)===m[1]&&end>now&&end<=cutoff&&end<=now+FORM_LIFETIME_MS&&
    signature.toString("base64url")===m[2]&&timingSafeEqual(signature,mac(key,digest,session,epoch,end));
}

/** Reuse the vault's authenticated encryption and independent nonce reservation.
 * Dedicated temporary key, installation salt and attempt-bound AAD; no plaintext persistence. */
export function redirectCipher(config:ValidatedVaultConfig,installation:string,authority:VaultAuthority) {
  const salt=createHash("sha256").update(JSON.stringify(["checkout-redirect",installation])).digest();
  return {
    async seal(context:SecretContext,url:string) {
      const v=await sealSecret(config,salt,context,Buffer.from(url),authority);
      // Version is explicit; nonce and authentication tag have fixed lengths.
      const version=Buffer.alloc(4);version.writeUInt32BE(v.keyVersion);
      return Buffer.concat([version,v.nonce,v.tag,v.ciphertext]);
    },
    open(context:SecretContext,bytes:Buffer):string {
      if(bytes.length<33||bytes.length>MAX_URL*4+32) return deny();
      let result="";
      useSecret(config,salt,context,{keyVersion:bytes.readUInt32BE(0),nonce:bytes.subarray(4,16),
        tag:bytes.subarray(16,32),ciphertext:bytes.subarray(32)},authority,plain=>{result=plain.toString("utf8");});
      return result;
    }
  };
}
