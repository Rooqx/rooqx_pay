// Independent synthetic Stripe authority. The journal is not the merchant or engine.
import { DatabaseSync } from "node:sqlite";
import { chmodSync } from "node:fs";
import { randomUUID, createHmac } from "node:crypto";
import assert from "node:assert/strict";
import type { SyntheticCheckoutSend } from "../../../src/types";

export const version="2025-03-31.basil";
export type StartIdentity={attempt:string;customer:string;remoteCustomer:string;session:string};
type Start=StartIdentity & {reference:string;amount:number;currency:string;remoteSession:string;intent:string;charge:string;created:number;captured:number|null};
type Refund={reference:string;operation:string;charge:string;amount:number;currency:string;remote:string;created:number;state:string;returnId?:string|null};
type Variant={reference:string;amount:number;customer:string;charge:string;captured:number};
const opaque=(p:string)=>p+randomUUID().replaceAll("-","");
export class Authority {
  private readHold:{reference:string;entered:()=>void}|undefined;
  holdRead(reference:string){assert(!this.readHold);let entered!:()=>void;const reached=new Promise<void>(r=>{entered=r;});this.readHold={reference,entered};return reached;}
  constructor(readonly file:string,readonly projectId:string,readonly accountId:string,readonly merchantRef:string,readonly key:string,readonly signing:string) {
    this.tx(db=>db.exec(`
      CREATE TABLE IF NOT EXISTS starts(reference TEXT PRIMARY KEY,attempt TEXT UNIQUE,customer TEXT,remoteCustomer TEXT,session TEXT UNIQUE,amount INTEGER,currency TEXT,remoteSession TEXT UNIQUE,intent TEXT UNIQUE,charge TEXT UNIQUE,created INTEGER,captured INTEGER);
      CREATE TABLE IF NOT EXISTS capture_permits(reference TEXT PRIMARY KEY,amount INTEGER,currency TEXT);
      CREATE TABLE IF NOT EXISTS variant_permits(reference TEXT PRIMARY KEY,amount INTEGER,customer TEXT);
      CREATE TABLE IF NOT EXISTS variants(reference TEXT PRIMARY KEY,amount INTEGER,customer TEXT,charge TEXT UNIQUE,captured INTEGER);
      CREATE TABLE IF NOT EXISTS refund_permits(operation TEXT PRIMARY KEY,reference TEXT UNIQUE,charge TEXT,amount INTEGER,currency TEXT,lost INTEGER);
      CREATE TABLE IF NOT EXISTS refunds(reference TEXT PRIMARY KEY,operation TEXT UNIQUE,charge TEXT,amount INTEGER,currency TEXT,remote TEXT UNIQUE,created INTEGER,state TEXT,returnId TEXT);
      CREATE TABLE IF NOT EXISTS nonce(fingerprint TEXT,nonce TEXT,PRIMARY KEY(fingerprint,nonce));
      CREATE TABLE IF NOT EXISTS reads(resource TEXT,kind TEXT);
      CREATE TABLE IF NOT EXISTS event_budget(minute INTEGER PRIMARY KEY,n INTEGER);
    `)); chmodSync(file,0o600);
  }
  tx<T>(fn:(db:DatabaseSync)=>T):T {
    const db=new DatabaseSync(this.file);
    try{db.exec("BEGIN IMMEDIATE");const v=fn(db);db.exec("COMMIT");return v;}
    catch(e){if(db.isTransaction)db.exec("ROLLBACK");throw e;}finally{db.close();}
  }
  start(r:Readonly<SyntheticCheckoutSend>,i:StartIdentity,signal:AbortSignal,lost:boolean) {
    signal.throwIfAborted();
    assert(r.deadline.getTime()>Date.now()&&r.projectId===this.projectId&&r.environment==="test"&&r.account.accountId===this.accountId&&r.account.merchantRef===this.merchantRef&&r.account.provider==="stripe"&&r.credentialVersion===1&&r.apiVersion===version&&r.method==="card"&&r.region==="US"&&r.currency==="USD");
    const amount=Number(r.amountMinor);assert(Number.isSafeInteger(amount)&&amount>0);
    const remoteSession=opaque("cs_"),intent=opaque("pi_"),charge=opaque("ch_");
    this.tx(db=>db.prepare("INSERT INTO starts VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)").run(r.reference,i.attempt,i.customer,i.remoteCustomer,i.session,amount,r.currency,remoteSession,intent,charge,Math.floor(Date.now()/1000)));
    if(lost)throw Error("synthetic start acknowledgement lost after commit");
    return {remoteSessionId:remoteSession,remoteIntentId:intent,url:"https://checkout.synthetic.test/pay/"+r.reference,expiresAt:new Date(Date.now()+300000)};
  }
  byReference(reference:string):Start {
    const r=this.tx(db=>db.prepare("SELECT * FROM starts WHERE reference=?").get(reference)) as Start|undefined;assert(r,"unknown synthetic start");return r;
  }
  /** Explicit provider-side admission is not derived from a signed event or read. */
  permitCapture(reference:string,amount:number,currency:string) {
    const r=this.byReference(reference);assert.equal(r.amount,amount);assert.equal(r.currency,currency);
    this.tx(db=>db.prepare("INSERT INTO capture_permits VALUES(?,?,?)").run(reference,amount,currency));
  }
  capture(reference:string) {
    this.tx(db=>{
      const permit=db.prepare("SELECT * FROM capture_permits WHERE reference=?").get(reference);
      assert(permit,"capture not independently approved");
      assert.equal(db.prepare("UPDATE starts SET captured=? WHERE reference=? AND captured IS NULL AND amount=? AND currency=?").run(Math.floor(Date.now()/1000),reference,permit.amount!,permit.currency!).changes,1);
      assert.equal(db.prepare("DELETE FROM capture_permits WHERE reference=?").run(reference).changes,1);
    });
  }
  /** A separately admitted genuine unexpected capture or second charge. No read can create it. */
  permitVariant(reference:string,amount:number,customer:string){
    this.byReference(reference);assert(Number.isSafeInteger(amount)&&amount>0&&customer.startsWith("cus_"));
    this.tx(db=>db.prepare("INSERT INTO variant_permits VALUES(?,?,?)").run(reference,amount,customer));
  }
  captureVariant(reference:string){this.tx(db=>{const p=db.prepare("SELECT * FROM variant_permits WHERE reference=?").get(reference);assert(p);db.prepare("INSERT INTO variants VALUES(?,?,?,?,?)").run(reference,p.amount!,p.customer!,opaque("ch_"),Math.floor(Date.now()/1000));db.prepare("DELETE FROM variant_permits WHERE reference=?").run(reference);});}
  private variant(reference:string){return this.tx(db=>db.prepare("SELECT * FROM variants WHERE reference=?").get(reference)) as Variant|undefined;}
  nonce(f:string,n:Uint8Array){return this.tx(db=>db.prepare("INSERT OR IGNORE INTO nonce VALUES(?,?)").run(f,Buffer.from(n).toString("hex")).changes===1);}
  admit(){return this.tx(db=>{const min=Math.floor(Date.now()/60000);db.prepare("INSERT INTO event_budget VALUES(?,1) ON CONFLICT(minute) DO UPDATE SET n=n+1").run(min);return Number(db.prepare("SELECT n FROM event_budget WHERE minute=?").get(min)?.n)<=100;});}
  counts(){return this.tx(db=>({starts:Number(db.prepare("SELECT count(*) n FROM starts").get()?.n),captures:Number(db.prepare("SELECT (SELECT count(*) FROM starts WHERE captured IS NOT NULL)+(SELECT count(*) FROM variants) n").get()?.n),refunds:Number(db.prepare("SELECT count(*) n FROM refunds").get()?.n),reads:Number(db.prepare("SELECT count(*) n FROM reads").get()?.n)}));}
  private intent(s:Start,forcePaid=false){
    const v=this.variant(s.reference),paid=s.captured!==null||!!v||forcePaid,created=v?.captured??s.captured??s.created,metadata={reference:s.reference,operation_id:s.attempt};
    const amount=v?.amount??s.amount,customer=v?.customer??s.remoteCustomer,charge=v?.charge??s.charge;
    return {id:s.intent,object:"payment_intent",created,livemode:false,metadata,currency:s.currency.toLowerCase(),amount,amount_received:paid?amount:0,status:paid?"succeeded":"requires_payment_method",customer,
      latest_charge:paid?{id:charge,object:"charge",created,livemode:false,metadata,currency:s.currency.toLowerCase(),amount,amount_captured:amount,paid:true,captured:true,status:"succeeded",payment_intent:s.intent,customer}:null};
  }
  private session(s:Start,forcePaid=false){
    const v=this.variant(s.reference),paid=s.captured!==null||!!v||forcePaid;
    return {id:s.remoteSession,object:"checkout.session",created:s.created,livemode:false,mode:"payment",currency:s.currency.toLowerCase(),amount_total:v?.amount??s.amount,client_reference_id:s.reference,metadata:{reference:s.reference,operation_id:s.attempt},status:paid?"complete":"open",payment_status:paid?"paid":"unpaid",payment_intent:this.intent(s,forcePaid),subscription:null,invoice:null,customer:v?.customer??s.remoteCustomer,url:null};
  }
  private refundObject(r:Refund){
    const s=this.tx(db=>db.prepare("SELECT * FROM starts WHERE charge=?").get(r.charge)) as Start;
    assert(s&&s.captured!==null);
    return {id:r.remote,object:"refund",created:r.created,livemode:false,metadata:{reference:r.reference,operation_id:r.operation},currency:r.currency.toLowerCase(),amount:r.amount,status:r.state,charge:r.charge,payment_intent:s.intent,...(r.returnId?{failure_balance_transaction:r.returnId}:{})};
  }
  permitRefund(permit:{operation:string;reference:string;charge:string;amount:number;currency:string;lost:boolean}){
    this.tx(db=>{
      const s=db.prepare("SELECT * FROM starts WHERE charge=? AND captured IS NOT NULL").get(permit.charge) as Start|undefined;
      assert(s&&s.currency===permit.currency&&permit.amount>0&&permit.amount<=s.amount);
      db.prepare("INSERT INTO refund_permits VALUES(?,?,?,?,?,?)").run(permit.operation,permit.reference,permit.charge,permit.amount,permit.currency,Number(permit.lost));
    });
  }
  /** Separate authoritative completion after the accepted send; no API read mutates this state. */
  completeRefund(operation:string,outcome:"succeeded"|"failed"){this.tx(db=>assert.equal(db.prepare("UPDATE refunds SET state=? WHERE operation=? AND state='pending'").run(outcome,operation).changes,1));}
  reverseRefund(operation:string){this.tx(db=>assert.equal(db.prepare("UPDATE refunds SET state='failed',returnId=? WHERE operation=? AND state='succeeded'").run(opaque("txn_"),operation).changes,1));}
  refundFor(operation:string){const r=this.tx(db=>db.prepare("SELECT * FROM refunds WHERE operation=?").get(operation)) as Refund|undefined;assert(r);return r;}
  readCount(reference:string,kind:"payment"|"refund"){return this.tx(db=>Number(db.prepare("SELECT count(*) n FROM reads WHERE resource=? AND kind=?").get(reference,kind)?.n));}
  private event(type:string,object:object,eventId:string,account=this.merchantRef,live=false){
    const t=Math.floor(Date.now()/1000);
    const raw=JSON.stringify({id:eventId,object:"event",created:t,livemode:live,account,api_version:version,type,data:{object}});
    return {raw,signature:"t="+t+",v1="+createHmac("sha256",this.signing).update(t+"."+raw).digest("hex")};
  }
  paymentEvent(reference:string,id:string,forcePaid=false,account=this.merchantRef,live=false){
    return this.event("checkout.session.completed",this.session(this.byReference(reference),forcePaid),id,account,live);
  }
  refundEvent(operation:string,id:string){return this.event("refund.updated",this.refundObject(this.refundFor(operation)),id);}
  /** Actual Stripe adapter fetch seam. Never fall back to network, including unknown URLs. */
  async fetch(input:RequestInfo|URL,init?:RequestInit):Promise<Response>{
    const req=new Request(input,init),u=new URL(req.url);
    req.signal.throwIfAborted();
    assert(u.origin==="https://api.stripe.com"&&req.headers.get("authorization")==="Bearer "+this.key&&req.headers.get("stripe-version")===version);
    if(req.method==="GET"){
      const session=u.pathname.match(/^\/v1\/checkout\/sessions\/(cs_[a-zA-Z0-9_]+)$/),intent=u.pathname.match(/^\/v1\/payment_intents\/(pi_[a-zA-Z0-9_]+)$/),refund=u.pathname.match(/^\/v1\/refunds\/(re_[a-zA-Z0-9_]+)$/);
      if(session||intent){
        assert.equal([...u.searchParams].length,1);assert.equal(u.searchParams.get("expand[]"),session?"payment_intent.latest_charge.balance_transaction":"latest_charge.balance_transaction");
        const s=this.tx(db=>db.prepare(session?"SELECT * FROM starts WHERE remoteSession=?":"SELECT * FROM starts WHERE intent=?").get((session??intent)![1]!)) as Start|undefined;
        assert(s,"unqualified payment lookup");
        const hold=this.readHold;
        if(hold&&hold.reference===s.reference){
          this.readHold=undefined;hold.entered();
          await new Promise<void>(resolve=>{if(req.signal.aborted)resolve();else req.signal.addEventListener("abort",()=>resolve(),{once:true});});
          req.signal.throwIfAborted();throw Error("expected cancellation");
        }
        req.signal.throwIfAborted();this.tx(db=>db.prepare("INSERT INTO reads VALUES(?,?)").run(s.reference,"payment"));
        return Response.json(session?this.session(s):this.intent(s));
      }
      if(refund){
        assert.equal(u.search,"");
        const r=this.tx(db=>{const row=db.prepare("SELECT * FROM refunds WHERE remote=?").get(refund[1]!);if(row)db.prepare("INSERT INTO reads VALUES(?,?)").run(String(row.reference),"refund");return row;}) as Refund|undefined;
        assert(r,"unqualified refund lookup");return Response.json(this.refundObject(r));
      }
    }
    if(req.method==="POST"&&u.pathname==="/v1/refunds"&&!u.search){
      const body=new URLSearchParams(await req.text()),reference=body.get("metadata[reference]"),operation=body.get("metadata[operation_id]"),charge=body.get("charge"),amount=Number(body.get("amount"));
      assert(reference&&operation&&charge&&/^[1-9]\d*$/.test(body.get("amount")??"")&&Number.isSafeInteger(amount)&&req.headers.get("idempotency-key")===reference&&[...body.keys()].length===4);
      const result=this.tx(db=>{
        const p=db.prepare("SELECT * FROM refund_permits WHERE operation=? AND reference=? AND charge=? AND amount=?").get(operation,reference,charge,amount);
        assert(p,"no independent refund authorization");
        const s=db.prepare("SELECT * FROM starts WHERE charge=? AND captured IS NOT NULL").get(charge) as Start|undefined;assert(s&&s.currency===p.currency);
        const used=Number(db.prepare("SELECT coalesce(sum(amount),0) n FROM refunds WHERE charge=? AND state!='failed'").get(charge)?.n);
        assert(used+amount<=s.amount);
        const row:Refund={operation,reference,charge,amount,currency:s.currency,remote:opaque("re_"),created:Math.floor(Date.now()/1000),state:"pending"};
        db.prepare("INSERT INTO refunds VALUES(?,?,?,?,?,?,?,?,NULL)").run(row.reference,row.operation,row.charge,row.amount,row.currency,row.remote,row.created,row.state);
        db.prepare("DELETE FROM refund_permits WHERE operation=?").run(operation);
        return {row,lost:p.lost===1};
      });
      if(result.lost)throw Error("synthetic refund acknowledgement lost after commit");
      return Response.json(this.refundObject(result.row));
    }
    throw Error("Synthetic provider request denied");
  }
}
