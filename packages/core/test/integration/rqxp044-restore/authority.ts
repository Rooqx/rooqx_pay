// Synthetic independent provider and fulfillment journals persist outside the backed-up database.
import { createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync } from "node:fs";
import assert from "node:assert/strict";

export interface SealedEvidence { body:string; digest:string }
export class DrillAuthority {
  private readonly file:string;
  private readonly key:Buffer;
  constructor(file:string,key:Buffer) {
    this.file=file;this.key=key;
    this.work(db=>db.exec(`
      CREATE TABLE IF NOT EXISTS admissions(key TEXT PRIMARY KEY, terms TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observations(key TEXT PRIMARY KEY, evidence TEXT NOT NULL, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operator_decisions(key TEXT PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(key TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries(key TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS nonces(fingerprint TEXT,nonce TEXT,PRIMARY KEY(fingerprint,nonce));
    `));
    chmodSync(file,0o600);
  }
  private work<T>(fn:(db:DatabaseSync)=>T):T {
    const db=new DatabaseSync(this.file);
    try{db.exec("BEGIN IMMEDIATE");const value=fn(db);db.exec("COMMIT");return value;}
    catch(e){if(db.isTransaction)db.exec("ROLLBACK");throw e;}
    finally{db.close();}
  }
  admit(key:string, terms:object) {this.work(db=>db.prepare("INSERT INTO admissions VALUES(?,?)").run(key,JSON.stringify(terms)));}
  /** A provider observation is created only following a pre-existing independent admission. */
  confirm(key:string, terms:object, proof:object):SealedEvidence {
    return this.work(db=>{
      assert.equal(db.prepare("SELECT terms FROM admissions WHERE key=?").get(key)?.terms,JSON.stringify(terms));
      const body=JSON.stringify({key,terms,proof}),digest=createHmac("sha256",this.key).update(body).digest("hex");
      db.prepare("INSERT INTO observations VALUES(?,?,?)").run(key,body,digest);return {body,digest};
    });
  }
  read<T>(key:string, terms:object, evidence?:SealedEvidence):T {
    const row=this.work(db=>db.prepare("SELECT evidence,digest FROM observations WHERE key=?").get(key));
    assert(row,"provider observation missing");
    const supplied=evidence??{body:String(row.evidence),digest:String(row.digest)};
    assert(/^[a-f0-9]{64}$/.test(supplied.digest),"invalid evidence");
    const digest=createHmac("sha256",this.key).update(supplied.body).digest();
    assert(timingSafeEqual(digest,Buffer.from(supplied.digest,"hex")),"evidence signature mismatch");
    assert(supplied.body===row.evidence&&supplied.digest===row.digest,"non-authoritative evidence");
    const value=JSON.parse(supplied.body) as {key:string;terms:object;proof:T};
    assert.equal(value.key,key);assert.deepEqual(value.terms,terms);return value.proof;
  }
  /** Independent operator evidence survives the source DB rollback, including current holds and revocations. */
  recordDecision(key:string, decision:object){
    const body=JSON.stringify(decision),digest=createHmac("sha256",this.key).update("decision:"+key+":").update(body).digest("hex");
    this.work(db=>db.prepare("INSERT INTO operator_decisions VALUES(?,?,?)").run(key,body,digest));
  }
  readDecision<T>(key:string):T {
    const row=this.work(db=>db.prepare("SELECT body,digest FROM operator_decisions WHERE key=?").get(key));
    assert(row,"operator decision missing");
    assert(typeof row.body==="string"&&typeof row.digest==="string"&&/^[a-f0-9]{64}$/.test(row.digest));
    assert(timingSafeEqual(createHmac("sha256",this.key).update("decision:"+key+":").update(row.body).digest(),Buffer.from(row.digest,"hex")),"operator decision corrupt");
    return JSON.parse(row.body) as T;
  }
  reserveNonce(fingerprint:string,nonce:Buffer):boolean {
    return this.work(db=>db.prepare("INSERT OR IGNORE INTO nonces VALUES(?,?)").run(fingerprint,nonce.toString("hex")).changes===1);
  }
  /** Fulfillment is an independent recipient transaction. A changed receipt on
   * a previously fulfilled order is not replay authority, even when its totals match. */
  fulfill(order:string,payload:object) {
    this.work(db=>{
      db.prepare("INSERT OR IGNORE INTO receipts VALUES(?,?)").run(order,JSON.stringify(payload));
      assert.equal(db.prepare("SELECT payload FROM receipts WHERE key=?").get(order)?.payload,JSON.stringify(payload),"receipt identity conflict");
    });
  }
  deliver(key:string,payload:object) {
    this.work(db=>{
      db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)").run(key,JSON.stringify(payload));
      assert.equal(db.prepare("SELECT payload FROM deliveries WHERE key=?").get(key)?.payload,JSON.stringify(payload),"delivery identity conflict");
    });
  }
  /** Compare an already retained independent fulfillment without creating a missing effect. */
  assertFulfilled(order:string,payload:object) {
    this.work(db=>assert(db.prepare("SELECT payload FROM receipts WHERE key=?").get(order)?.payload===JSON.stringify(payload),"receipt identity mismatch"));
  }
  /** Compare an already retained hook without creating a missing effect. */
  assertDelivered(key:string,payload:object) {
    this.work(db=>assert(db.prepare("SELECT payload FROM deliveries WHERE key=?").get(key)?.payload===JSON.stringify(payload),"delivery identity mismatch"));
  }
  counts(){
    return this.work(db=>Object.fromEntries(["admissions","observations","receipts","deliveries","nonces"].map(t=>[t,Number(db.prepare("SELECT count(*) n FROM "+t).get()?.n)])));
  }
}
