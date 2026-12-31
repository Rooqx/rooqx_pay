import type { DatabaseSync } from "node:sqlite";
import { lstatSync,realpathSync } from "node:fs";
import { dirname,isAbsolute,resolve } from "node:path";
import { createHash } from "node:crypto";
import { record,checkNames,type Action } from "./operations-protocol";

export const permissions=["doctor",...checkNames.map(n=>"doctor:"+n),"plan:compare","plan:prepare","plan:dispatch","plan:finalize","plan:recover","vault:rotate","webhook:test","checkout:ready","checkout:present","checkout:start","checkout:reconcile","checkout:webhook"];
export interface OperatorGrant {
  readonly peer:string;readonly installationId:string;readonly actor:string;readonly projectId:string;readonly environment:"test";
  readonly accountId:string;readonly provider:"stripe"|"paystack"|"flutterwave";readonly merchantRef:string;
  readonly authorityVersion:number;readonly policyVersion:number;readonly restoreEpoch:number;readonly binding:string;
  readonly expiresAtMs:number;readonly permissions:readonly string[];
}
const key=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9_.:-]{1,128}$/.test(v);
const uuid=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const positive=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0;
const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
const pin=(v:string)=>/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(v);
function privateFile(path:string):void{
  if(!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path)throw Error("invalid authority path");
  const s=lstatSync(path),p=lstatSync(dirname(path));
  if(!s.isFile()||s.nlink!==1||(s.mode&0o077)!==0||!p.isDirectory()||(p.mode&0o077)!==0||s.uid!==process.getuid?.()||p.uid!==s.uid)throw Error("authority ownership");
}
export interface AuthorityStorePaths {readonly control:string;readonly journal:string;readonly witness:string;readonly installationId:string}
type State={authority_version:number;policy_version:number;restore_epoch:number;binding:string;installation_id:string};
type Witness={seq:number;digest:string;authority_version:number;policy_version:number;restore_epoch:number;installation_id:string;control_digest:string};
export const actionPermission=(a:Action)=>({"doctor":"doctor","plan.compare":"plan:compare","plan.apply":"plan:prepare","plan.recover":"plan:recover","vault.rotate":"vault:rotate","webhook.test":"webhook:test","checkout.ready":"checkout:ready","checkout.present":"checkout:present","checkout.start":"checkout:start","checkout.reconcile":"checkout:reconcile","checkout.webhook":"checkout:webhook"})[a];

/**
 * Separate owner-provisioned control, journal and monotonic witness stores.
 * Never initialize a missing store automatically. The payment database role
 * receives no file access or provisioning API. Control mutations are an
 * administrative action, not an installed operations request.
 */
export class OperationsAuthorityStore {
  #fenced=false;
  #poisoned=false;
  private constructor(private readonly control:DatabaseSync,private readonly journal:DatabaseSync,
    private readonly witness:DatabaseSync,private readonly installationId:string){}
  static async open(paths:AuthorityStorePaths):Promise<OperationsAuthorityStore>{
    if(Number(process.versions.node.split(".")[0])<24||!key(paths.installationId)||new Set([paths.control,paths.journal,paths.witness]).size!==3)throw Error("independent stores required");
    for(const p of [paths.control,paths.journal,paths.witness])privateFile(p);
    const {DatabaseSync}=await import("node:sqlite");
    const dbs:DatabaseSync[]=[];
    try{
      for(const p of [paths.control,paths.journal,paths.witness]){
        const d=new DatabaseSync(p);dbs.push(d);d.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF");
      }
      const s=new OperationsAuthorityStore(dbs[0]!,dbs[1]!,dbs[2]!,paths.installationId);
      s.#consistent();s.#auditChain();
      return s;
    }catch(e){for(const d of dbs)d.close();throw e;}
  }
  #state():State {
    const r=this.control.prepare("SELECT installation_id,authority_version,policy_version,restore_epoch,binding FROM control WHERE singleton=1").get() as unknown as State|undefined;
    if(!r||r.installation_id!==this.installationId||!positive(r.authority_version)||!positive(r.policy_version)||!positive(r.restore_epoch)||!key(r.binding))throw Error("control unavailable");
    return r;
  }
  #controlDigest(state:State):string{
    const rows=this.control.prepare("SELECT fingerprint,actor,project_id,environment,account_id,provider,merchant_ref,expires_at_ms,permissions,enabled FROM operators ORDER BY fingerprint LIMIT 10001").all();
    const approvals=this.control.prepare("SELECT peer,kind,ref,payload FROM approvals ORDER BY peer,kind,ref LIMIT 10001").all();
    if(rows.length>10000||approvals.length>10000)throw Error("authority inventory too large");
    return hash(JSON.stringify([state,rows,approvals]));
  }
  #auditChain():void{
    let n=0,previous="genesis";
    for(const raw of this.journal.prepare("SELECT seq,kind,identity,value,digest,authority_version,policy_version,restore_epoch FROM events ORDER BY seq").iterate()){
      const expected=hash(JSON.stringify([previous,++n,raw.kind,raw.identity,raw.value,raw.authority_version,raw.policy_version,raw.restore_epoch]));
      if(raw.seq!==n||raw.digest!==expected)throw Error("journal integrity");
      previous=expected;
    }
    const {witness:w}=this.#consistent();if(n!==w.seq||previous!==w.digest)throw Error("journal integrity");
  }
  #consistent():{state:State;witness:Witness;controlDigest:string}{
    if(this.#poisoned)throw Error("authority reconciliation required");
    const state=this.#state(),w=this.witness.prepare("SELECT installation_id,seq,digest,authority_version,policy_version,restore_epoch,control_digest FROM witness WHERE singleton=1").get() as unknown as Witness|undefined;
    const last=this.journal.prepare("SELECT seq,digest FROM events ORDER BY seq DESC LIMIT 1").get() as unknown as {seq:number;digest:string}|undefined;
    if(!w||w.installation_id!==state.installation_id||!Number.isSafeInteger(w.seq)||w.seq<0||
      w.seq!==(last?.seq??0)||w.digest!==(last?.digest??"genesis")||
      state.authority_version<w.authority_version||state.policy_version<w.policy_version||state.restore_epoch<w.restore_epoch)throw Error("restored or inconsistent authority");
    const controlDigest=this.#controlDigest(state);
    if(state.authority_version===w.authority_version&&state.policy_version===w.policy_version&&state.restore_epoch===w.restore_epoch&&
      controlDigest!==w.control_digest)throw Error("control changed without version");
    return {state,witness:w,controlDigest};
  }
  /** Pin a newer control version even when its operator is revoked or absent.
   * Otherwise an observed revocation followed by restoring the old control
   * file could re-enable an old certificate without a successful request. */
  #observeControl():State{
    const initial=this.#consistent();
    const advanced=initial.state.authority_version>initial.witness.authority_version||
      initial.state.policy_version>initial.witness.policy_version||initial.state.restore_epoch>initial.witness.restore_epoch;
    if(!advanced)return initial.state;
    let began=false;
    try{
      this.witness.exec("BEGIN IMMEDIATE");began=true;
      const observed=this.#consistent(),state=observed.state;
      this.witness.prepare("UPDATE witness SET authority_version=?,policy_version=?,restore_epoch=?,control_digest=? WHERE singleton=1")
        .run(state.authority_version,state.policy_version,state.restore_epoch,observed.controlDigest);
      this.witness.exec("COMMIT");began=false;
      return state;
    }finally{if(began)try{this.witness.exec("ROLLBACK");}catch{this.#poisoned=true;}}
  }
  current(peer:string):OperatorGrant|null{
    try{
      if(!pin(peer))return null;
      const state=this.#observeControl();
      const r=record(this.control.prepare("SELECT actor,project_id,environment,account_id,provider,merchant_ref,expires_at_ms,permissions FROM operators WHERE fingerprint=? AND enabled=1").get(peer));
      if(!r||!key(r.actor)||!uuid(r.project_id)||r.environment!=="test"||!uuid(r.account_id)||
        typeof r.provider!=="string"||!["stripe","paystack","flutterwave"].includes(r.provider)||!key(r.merchant_ref)||!positive(r.expires_at_ms)||r.expires_at_ms<=Date.now()||typeof r.permissions!=="string")return null;
      const p:unknown=JSON.parse(r.permissions);
      if(!Array.isArray(p)||p.length>permissions.length||!p.every(x=>typeof x==="string"&&permissions.includes(x))||new Set(p).size!==p.length)return null;
      return Object.freeze({peer,installationId:state.installation_id,actor:r.actor,projectId:r.project_id,environment:"test",
        accountId:r.account_id,provider:r.provider as OperatorGrant["provider"],merchantRef:r.merchant_ref,
        authorityVersion:state.authority_version,policyVersion:state.policy_version,restoreEpoch:state.restore_epoch,binding:state.binding,
        expiresAtMs:r.expires_at_ms,permissions:Object.freeze([...p].sort())});
    }catch{return null;}
  }
  same(grant:OperatorGrant,permission:string):boolean{
    const now=this.current(grant.peer);
    return !!now&&now.permissions.includes(permission)&&JSON.stringify(now)===JSON.stringify(grant);
  }
  approval(grant:OperatorGrant,permission:string,kind:string,ref:string):unknown{
    if(!key(kind)||!key(ref)||!this.same(grant,permission))return null;
    try{
      const value=this.control.prepare("SELECT payload FROM approvals WHERE peer=? AND kind=? AND ref=?").get(grant.peer,kind,ref);
      if(typeof value?.payload!=="string"||Buffer.byteLength(value.payload)>16384)return null;
      const parsed:unknown=JSON.parse(value.payload);
      return JSON.stringify(parsed)===value.payload&&this.same(grant,permission)?parsed:null;
    }catch{return null;}
  }
  /** Commit the witness first; a lost journal commit cannot free a previously
   * reserved nonce or replay key. A mismatch permanently fails closed until
   * independently administered reconciliation. No automatic rewind.
   */
  append(grant:OperatorGrant,permission:string,kind:string,identity:string,value:string):boolean{
    if(!key(kind)||identity.length>512||value.length>4096||!this.same(grant,permission))return false;
    let witnessBegun=false,journalBegun=false,advanced=false;
    try{
      this.witness.exec("BEGIN IMMEDIATE");witnessBegun=true;
      this.journal.exec("BEGIN IMMEDIATE");journalBegun=true;
      const {state,witness:w,controlDigest}=this.#consistent();
      if(!this.same(grant,permission))return false;
      // Legacy identities are opaque account-scoped hashes. A restored
      // database cannot prove the inventory includes the original account.
      // Preserve old reads but never admit a new business reservation while
      // unclassified legacy evidence remains in this installation.
      if(kind==="checkout.order-send.v2"&&this.journal.prepare("SELECT 1 FROM events WHERE kind='checkout.order-send' LIMIT 1").get())return false;
      if(kind==="checkout.order-send"&&this.journal.prepare("SELECT 1 FROM events WHERE kind='checkout.order-send.v2' LIMIT 1").get())return false;
      const seq=w.seq+1;if(!Number.isSafeInteger(seq))return false;
      const digest=hash(JSON.stringify([w.digest,seq,kind,identity,value,state.authority_version,state.policy_version,state.restore_epoch]));
      const inserted=this.journal.prepare("INSERT INTO events(seq,kind,identity,value,digest,authority_version,policy_version,restore_epoch) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(kind,identity) DO NOTHING").run(seq,kind,identity,value,digest,state.authority_version,state.policy_version,state.restore_epoch);
      if(inserted.changes!==1)return false;
      this.witness.prepare("UPDATE witness SET seq=?,digest=?,authority_version=?,policy_version=?,restore_epoch=?,control_digest=? WHERE singleton=1").run(seq,digest,state.authority_version,state.policy_version,state.restore_epoch,controlDigest);
      this.witness.exec("COMMIT");witnessBegun=false;advanced=true;
      this.journal.exec("COMMIT");journalBegun=false;
      return true;
    }catch{if(advanced)this.#poisoned=true;return false;}
    finally{if(journalBegun)try{this.journal.exec("ROLLBACK");}catch{this.#poisoned=true;}if(witnessBegun)try{this.witness.exec("ROLLBACK");}catch{this.#poisoned=true;}}
  }
  value(grant:OperatorGrant,permission:string,kind:string,identity:string):string|null{
    if(!this.same(grant,permission))return null;
    try{const row=this.journal.prepare("SELECT value FROM events WHERE kind=? AND identity=?").get(kind,identity);return typeof row?.value==="string"?row.value:null;}catch{return null;}
  }
  reserveCheckoutOrder(grant:OperatorGrant,reference:string,attempt:string,wire:string):boolean{
    if(!key(reference)||!uuid(attempt)||! /^[a-f0-9]{64}$/.test(wire))return false;
    const identity=hash(JSON.stringify([grant.projectId,grant.environment,reference]));
    return this.append(grant,"checkout:start","checkout.order-send.v2",identity,JSON.stringify([grant.accountId,attempt,wire]));
  }
  hasCheckoutOrder(grant:OperatorGrant,permission:string,reference:string,attempt:string,wire:string):boolean{
    if(!key(reference)||!uuid(attempt)||! /^[a-f0-9]{64}$/.test(wire)||!this.same(grant,permission))return false;
    const identity=hash(JSON.stringify([grant.projectId,grant.environment,reference]));
    try{
      // Missing and failed reads are not interchangeable. Never allow legacy
      // fallback to override a conflicting v2 reservation.
      const row=this.journal.prepare("SELECT value FROM events WHERE kind='checkout.order-send.v2' AND identity=?").get(identity);
      if(row)return row.value===JSON.stringify([grant.accountId,attempt,wire])&&this.same(grant,permission);
      const old=hash(JSON.stringify([grant.projectId,grant.accountId,reference]));
      const legacy=this.journal.prepare("SELECT value FROM events WHERE kind='checkout.order-send' AND identity=?").get(old);
      return legacy?.value===JSON.stringify([attempt,wire])&&this.same(grant,permission);
    }catch{return false;}
  }
  /** Latest append-only cursor for one independently approved inventory.
   * Null denotes no cursor; a failed read throws rather than restarting work. */
  vaultCursor(grant:OperatorGrant,scope:string):string|null{
    if(!/^[a-f0-9]{64}$/.test(scope)||!this.same(grant,"vault:rotate"))throw Error("cursor denied");
    const row=this.journal.prepare("SELECT value FROM events WHERE kind='vault.cursor' AND substr(identity,1,65)=? ORDER BY seq DESC LIMIT 1").get(scope+":");
    if(!row)return null;
    if(typeof row.value!=="string"||!/^[a-f0-9]{64}$/.test(row.value))throw Error("cursor invalid");
    return row.value;
  }
  /** Latest target admission for the logical credential across rotations. */
  vaultLineage(grant:OperatorGrant,scope:string):{id:string;approval:string}|null{
    if(!/^[a-f0-9]{64}$/.test(scope)||!this.same(grant,"vault:rotate"))throw Error("lineage denied");
    const row=this.journal.prepare("SELECT value FROM events WHERE kind='vault.lineage' AND substr(identity,1,65)=? ORDER BY seq DESC LIMIT 1").get(scope+":");
    if(!row)return null;
    if(typeof row.value!=="string")throw Error("lineage invalid");
    const v=record(JSON.parse(row.value));
    if(!v||Object.keys(v).length!==2||typeof v.id!=="string"||typeof v.approval!=="string"||
      !/^[a-f0-9]{64}$/.test(v.id)||!/^[a-f0-9]{64}$/.test(v.approval))throw Error("lineage invalid");
    return {id:v.id,approval:v.approval};
  }
  /** Checkout webhook pressure is bounded across owner restarts. This is
   * ingress admission only; signature and independent lookup remain separate. */
  admitCheckoutWebhook(grant:OperatorGrant):boolean{
    if(!this.same(grant,"checkout:webhook"))return false;
    const minute=Math.floor(Date.now()/60_000);
    const prefix=hash(JSON.stringify([grant.projectId,grant.accountId,minute]))+":";
    try{
      const used=this.journal.prepare("SELECT count(*) AS n FROM events WHERE kind='checkout.webhook-slot' AND substr(identity,1,65)=?").get(prefix);
      const n=used?.n;
      if(typeof n!=="number"||!Number.isSafeInteger(n)||n<0||n>=32)return false;
      return this.append(grant,"checkout:webhook","checkout.webhook-slot",prefix+n,"reserved");
    }catch{return false;}
  }
  admit(grant:OperatorGrant,action:Action,id:string):boolean{
    return this.append(grant,actionPermission(action),"request",id,hash(JSON.stringify([grant.peer,action,grant.authorityVersion,grant.restoreEpoch])));
  }
  /** Serialize administration changes with the actual asynchronous commit/dispatch.
   * The externally administered control store must remain on this independent
   * storage and administrators use its transaction/version protocol.
   */
  async fence<T>(grant:OperatorGrant,permission:string,work:()=>Promise<T>):Promise<T|null>{
    if(this.#fenced||!this.same(grant,permission))return null;
    this.#fenced=true;let begun=false;
    try{
      this.control.exec("BEGIN IMMEDIATE");begun=true;
      if(!this.same(grant,permission))return null;
      const result=await work();
      if(!this.same(grant,permission))return null;
      return result;
    }finally{
      if(begun)try{this.control.exec("ROLLBACK");}catch{this.#poisoned=true;}
      this.#fenced=false;
    }
  }
  close():void{if(this.#fenced)throw Error("active fence");for(const d of [this.control,this.journal,this.witness])d.close();}
}
