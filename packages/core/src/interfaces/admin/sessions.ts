import { createHash,createHmac,hkdfSync,randomBytes,timingSafeEqual } from "node:crypto";
import { sql } from "kysely";
import type { DatabaseSchema } from "../../infra/database/schema";
import type { DatabaseTransaction } from "../../infra/database/transaction";
import { generateUuidV7 } from "../../infra/database/uuid";
import type { Environment } from "../../types";
import type { Principal } from "./policy";

export type AdminTx=DatabaseTransaction<DatabaseSchema>;
export type AdminScope={projectId:string;environment:Environment};
export const columns=(s:AdminScope)=>({project_id:s.projectId,environment:s.environment});
const sessionMs=8*60*60*1000, proofMs=5*60*1000, windowMs=15*60*1000;
const hash=(s:string)=>createHash("sha256").update(s).digest();
const hmac=(key:Buffer,value:string)=>createHmac("sha256",key).update(value).digest("base64url");
const equal=(a:string,b:string)=>timingSafeEqual(hash(a),hash(b));
const tokenPart=/^[A-Za-z0-9_-]{43}$/;
const canonical=(s:string)=>tokenPart.test(s)&&Buffer.from(s,"base64url").toString("base64url")===s;
const epoch=(s:AdminScope,installation:string,nonce:string)=>JSON.stringify([s.projectId,s.environment,installation,nonce]);
const derive=(secret:Buffer,salt:string,label:string)=>Buffer.from(hkdfSync("sha256",secret,Buffer.from(salt),label,32));

/** Sign scoped proof, random nonce and expiry; verify strictly before mutation.
 * The subject is the current session digest, opaque host actor, or keyed login IP. */
export function csrfProof(key:Buffer,subject:string,origin:string,now:Date){
  const payload=String(now.getTime()+proofMs)+"."+randomBytes(32).toString("base64url");
  return payload+"."+hmac(key,JSON.stringify(["rqxp-admin-csrf-v1",origin,subject,payload]));
}
export function validProof(key:Buffer,subject:string,origin:string,proof:string|null,now:Date){
  const m=/^(\d{1,16})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(proof??"");
  if(!m||!canonical(m[2]!)||!canonical(m[3]!))return false;
  const end=Number(m[1]);if(!Number.isSafeInteger(end)||end<=now.getTime()||end>now.getTime()+proofMs)return false;
  return equal(m[3]!,hmac(key,JSON.stringify(["rqxp-admin-csrf-v1",origin,subject,m[1]+"."+m[2]])));
}
export function embeddedCsrfKey(key:Buffer,s:AdminScope,i:string,n:string){
  return derive(key,epoch(s,i,n),"rqxp-embedded-admin-csrf");
}
export function readCookie(request:Request,name:string){
  const parts=(request.headers.get("cookie")??"").split(";").map(s=>s.trim());
  const found=parts.filter(p=>p.startsWith(name+"="));
  return found.length===1?found[0]!.slice(name.length+1):null;
}
export function cookie(name:string,token:string,secure:boolean,seconds:number){
  return name+"="+token+"; Path=/; HttpOnly; SameSite=Strict"+(secure?"; Secure":"")+"; Max-Age="+seconds;
}
const advisory=(label:string)=>hash(label).readBigInt64BE().toString();
async function lock(tx:AdminTx,label:string){await sql`SELECT pg_advisory_xact_lock(${advisory(label)}::bigint)`.execute(tx.db);}
export async function adminAudit(tx:AdminTx,s:AdminScope,action:string,actor:string,resource:string|null,command:string|null,reason:string|null,outcome:string,correlation=generateUuidV7()){
  await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),...columns(s),action,actor_ref:actor,resource_ref:resource,command_ref:command,reason_code:reason,outcome,correlation_id:correlation}).execute();
}

/** Scoped durable standalone operator sessions; raw bearer and IP never enter storage.
 * Monotonic secret version fences stale processes and allows atomic replacement
 * using only existing append-only audit and revocation columns. */
export function standaloneSessions(s:AdminScope,installation:string,nonce:string,secret:string,bytes:Buffer,version:number,origin:string){
  const context=epoch(s,installation,nonce);
  const sign=derive(bytes,context,"rqxp-admin-session"),csrf=derive(bytes,context,"rqxp-admin-csrf"),rate=derive(bytes,JSON.stringify([s.projectId,s.environment]),"rqxp-admin-rate");
  const fingerprint=hash(derive(bytes,JSON.stringify(s),"rqxp-admin-secret-fingerprint").toString("base64url")).toString("hex");
  const secure=new URL(origin).protocol==="https:";
  const name=secure?"__Host-rqxp_admin_session":"rqxp_admin_loopback";
  const sessionRows=(t:AdminTx)=>t.db.selectFrom("admin_sessions").selectAll().where(eb=>eb.and(columns(s)));
  const ipDigest=(ip:string)=>createHmac("sha256",rate).update(ip).digest();
  const subject=(token:string)=>hash(token).toString("hex");
  const loginSubject=(ip:string)=>"login:"+ipDigest(ip).toString("hex");
  async function revokeAll(t:AdminTx,now:Date){
    await t.db.updateTable("admin_sessions").set({revoked_at:now}).where(eb=>eb.and(columns(s))).where("revoked_at","is",null).execute();
  }
  // Use a scope lock, not the key itself, so old and new configurations serialize.
  async function current(t:AdminTx){
    await lock(t,"rqxp-admin-secret:"+JSON.stringify(s));
    const markers=await t.db.selectFrom("audit_logs").select(["command_ref","resource_ref"]).where(eb=>eb.and(columns(s)))
      .where("action","=","admin.secret_epoch").orderBy(sql`command_ref::bigint`,"desc").limit(2).execute();
    const last=markers[0],prior=last?Number(last.command_ref):0;
    // Version, not wall-clock ordering, fences stale configurations even if
    // time moves backwards. Duplicate or corrupt current markers deny.
    if(!Number.isSafeInteger(prior)||prior<0||(last!==undefined&&prior===0)||(last!==undefined&&markers[1]?.command_ref===last.command_ref)||
      prior>version||prior===version&&last?.resource_ref!==fingerprint)return false;
    if(prior<version){
      const now=await t.readClockTimestamp();
      await revokeAll(t,now);
      await adminAudit(t,s,"admin.secret_epoch","installation",fingerprint,String(version),"rotation","recorded");
    }
    return true;
  }
  function parseToken(request:Request,now:Date){
    const raw=readCookie(request,name);
    const m=/^([A-Za-z0-9_-]{43})\.(\d{1,16})\.(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(raw??"");
    if(!raw||!m||!canonical(m[1]!)||!canonical(m[4]!))return null;
    const issued=Number(m[2]),expires=Number(m[3]);
    if(!Number.isSafeInteger(issued)||!Number.isSafeInteger(expires)||issued>now.getTime()||expires<=now.getTime()||
      expires<=issued||expires-issued>sessionMs||!equal(m[4]!,hmac(sign,m.slice(1,4).join("."))))return null;
    return {raw,issued,expires};
  }
  async function authenticate(t:AdminTx,request:Request,now:Date){
    const token=parseToken(request,now);if(!token)return null;
    const row=await sessionRows(t).where("session_digest","=",hash(token.raw)).where("revoked_at","is",null).forUpdate().executeTakeFirst();
    if(!row||row.expires_at.getTime()!==token.expires||row.authenticated_at.getTime()!==token.issued||row.expires_at<=now)return null;
    const principal:Principal={actor:"session:"+row.id,role:"owner",mode:"standalone",recentAt:row.authenticated_at.getTime(),sessionId:row.id};
    return {principal,token:token.raw,expires:row.expires_at};
  }
  async function issue(t:AdminTx,now:Date,expires:Date){
    const id=generateUuidV7(),value=randomBytes(32).toString("base64url")+"."+now.getTime()+"."+expires.getTime();
    const token=value+"."+hmac(sign,value);
    await t.db.insertInto("admin_sessions").values({id,...columns(s),session_digest:hash(token),authenticated_at:now,expires_at:expires,revoked_at:null}).execute();
    await adminAudit(t,s,"admin.session.issue","session:"+id,id,null,null,"recorded");
    return {id,token,expires,header:cookie(name,token,secure,Math.floor((expires.getTime()-now.getTime())/1000))};
  }
  async function revoke(t:AdminTx,id:string,now:Date){
    await t.db.updateTable("admin_sessions").set({revoked_at:now}).where(eb=>eb.and(columns(s))).where("id","=",id).where("revoked_at","is",null).execute();
  }
  // Serialize before reading any counters or testing the secret. Only short-lived
  // keyed material is saved. Account and global budgets count all attempts.
  async function checkSecret(t:AdminTx,ip:string,candidate:string){
    await lock(t,"rqxp-admin-login-global-v1:"+t.schema);
    const now=await t.readClockTimestamp(),cut=new Date(now.getTime()-windowMs),key=ipDigest(ip);
    const base=t.db.selectFrom("login_attempts").select(eb=>eb.fn.countAll<string>().as("count")).where("created_at",">",cut);
    const global=await base.where("action","=","admin.login.attempt").executeTakeFirstOrThrow();
    const account=await base.where(eb=>eb.and(columns(s))).where("action","=","admin.login.attempt").executeTakeFirstOrThrow();
    const failed=await base.where(eb=>eb.and(columns(s))).where("action","=","admin.login.failure").where("ip_hash","=",key).executeTakeFirstOrThrow();
    if(BigInt(global.count)>=60n||BigInt(account.count)>=20n||BigInt(failed.count)>=5n)return {status:"limited" as const,now};
    const add=(action:string)=>t.db.insertInto("login_attempts").values({id:generateUuidV7(),...columns(s),action,ip_hash:key,created_at:now}).execute();
    await add("admin.login.attempt");
    if(!equal(candidate,secret)){await add("admin.login.failure");return {status:"denied" as const,now};}
    return {status:"valid" as const,now};
  }
  return {current,authenticate,issue,revoke,revokeAll,checkSecret,subject,loginSubject,csrf,sessionMs,
    clearCookie:cookie(name,"",secure,0)};
}
