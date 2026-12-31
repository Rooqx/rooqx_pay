import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
/** Independent disposable provider authority. GET cannot create a capture. */
export async function deployedRemote(file,key,customer,origin,merchantRef){
  const db=new DatabaseSync(file);
  db.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS sessions(reference TEXT PRIMARY KEY, operationId TEXT UNIQUE, session TEXT UNIQUE, intent TEXT UNIQUE, charge TEXT UNIQUE, created INTEGER, expires INTEGER, mutations INTEGER, reads INTEGER, captured INTEGER, wireDigest TEXT); CREATE TABLE IF NOT EXISTS competing_capture(reference TEXT PRIMARY KEY,charge TEXT UNIQUE NOT NULL,amount INTEGER NOT NULL)");
  let drop=false,expiryFault=null,rateFault=false,rateHits=0,wrongCustomer=false;
  const lookup=ref=>db.prepare("SELECT * FROM sessions WHERE reference=?").get(ref);
  const server=createServer(async(req,res)=>{
    try{
      const u=new URL(req.url,"http://127.0.0.1");assert.equal(req.headers.authorization,"Bearer "+key);assert.equal(req.headers["stripe-version"],"2025-03-31.basil");
      let row;
      if(req.method==="POST"&&u.pathname==="/v1/checkout/sessions"&&!u.search){
        let raw="";for await(const part of req){raw+=part;assert(raw.length<=8192);}
        const form=new URLSearchParams(raw),ref=form.get("client_reference_id"),op=form.get("metadata[operation_id]");
        assert.match(ref,/^rqx-pay-[a-f0-9]{32}$/);assert.match(op,/^[a-f0-9-]{36}$/);assert.equal(req.headers["idempotency-key"],ref);
        const expected={mode:"payment",success_url:origin+"/ok",cancel_url:origin+"/cancel",client_reference_id:ref,"payment_method_types[0]":"card",
          "line_items[0][quantity]":"1",customer,"line_items[0][price_data][currency]":"usd","line_items[0][price_data][unit_amount]":"100",
          "line_items[0][price_data][product_data][name]":"Synthetic order","metadata[reference]":ref,"metadata[operation_id]":op,
          "payment_intent_data[metadata][reference]":ref,"payment_intent_data[metadata][operation_id]":op};
        assert.equal([...form].length,Object.keys(expected).length);assert.deepEqual(Object.fromEntries(form),expected);
        const suffix=ref.slice(-32),now=Math.floor(Date.now()/1000);
        const wireDigest=createHash("sha256").update(JSON.stringify(["stripe",merchantRef,"test","2025-03-31.basil",ref,op,"initializeCheckout","US","card","USD","100",req.headers["idempotency-key"],req.method,u.pathname,raw])).digest("hex");
        db.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,1,0,0,?) ON CONFLICT(reference) DO UPDATE SET mutations=mutations+1").run(ref,op,"cs_test_"+suffix,"pi_"+suffix,"ch_"+suffix,now,now+1800,wireDigest);
        row=lookup(ref);assert.equal(row.operationId,op);
        if(drop){drop=false;req.socket.destroy();return;}
        if(expiryFault){
          const response=session(row);
          if(expiryFault==="missing")delete response.expires_at;else response.expires_at=now-1;
          expiryFault=null;res.setHeader("content-type","application/json");res.end(JSON.stringify(response));return;
        }
      }else if(req.method==="GET"&&u.pathname.startsWith("/v1/checkout/sessions/")&&u.searchParams.get("expand[]")==="payment_intent.latest_charge.balance_transaction"){
        assert.equal(req.headers["idempotency-key"],undefined);
        const id=u.pathname.split("/").at(-1);row=db.prepare("SELECT * FROM sessions WHERE session=?").get(id);assert(row);
        db.prepare("UPDATE sessions SET reads=reads+1 WHERE reference=?").run(row.reference);
        if(rateFault){rateFault=false;rateHits++;res.statusCode=429;res.setHeader("retry-after","60");res.setHeader("content-type","application/json");res.end(JSON.stringify({error:{type:"rate_limit_error"}}));return;}
      }else if(req.method==="GET"&&u.pathname.startsWith("/v1/payment_intents/")&&u.searchParams.get("expand[]")==="latest_charge.balance_transaction"){
        row=db.prepare("SELECT * FROM sessions WHERE intent=?").get(u.pathname.split("/").at(-1));assert(row);
        db.prepare("UPDATE sessions SET reads=reads+1 WHERE reference=?").run(row.reference);
        if(rateFault){rateFault=false;rateHits++;res.statusCode=429;res.setHeader("retry-after","60");res.setHeader("content-type","application/json");res.end(JSON.stringify({error:{type:"rate_limit_error"}}));return;}
        res.setHeader("content-type","application/json");res.end(JSON.stringify(intent(row,true)));return;
      }else{res.statusCode=404;res.end();return;}
      res.setHeader("content-type","application/json");res.end(JSON.stringify(session(row,req.method==="GET")));
    }catch{res.statusCode=400;res.end();}
  });
  const common=row=>({created:row.created,livemode:false,metadata:{reference:row.reference,operation_id:row.operationId},currency:"usd",customer});
  const competing=row=>db.prepare("SELECT charge,amount FROM competing_capture WHERE reference=?").get(row.reference);
  const intent=(row,isRead=false)=>({...common(row),...(isRead&&wrongCustomer?{customer:"cus_wrong_fixture"}:{}),id:row.intent,object:"payment_intent",amount:100,amount_received:row.captured?100:0,status:row.captured?"succeeded":"requires_payment_method",
    latest_charge:row.captured?{...common(row),...(isRead&&wrongCustomer?{customer:"cus_wrong_fixture"}:{}),id:competing(row)?.charge??row.charge,object:"charge",amount:100,amount_captured:100,paid:true,captured:true,status:"succeeded",payment_intent:row.intent,balance_transaction:null}:null});
  const session=(row,isRead=false)=>({...common(row),...(isRead&&wrongCustomer?{customer:"cus_wrong_fixture"}:{}),id:row.session,object:"checkout.session",mode:"payment",client_reference_id:row.reference,amount_total:100,expires_at:row.expires,
    status:row.captured?"complete":"open",payment_status:row.captured?"paid":"unpaid",payment_intent:row.captured?intent(row,isRead):null,subscription:null,invoice:null,url:row.captured?null:"https://checkout.stripe.com/c/pay/"+row.session});
  server.listen(0,"127.0.0.1");await once(server,"listening");
  return {origin:"http://127.0.0.1:"+server.address().port,lookup,totals:()=>db.prepare("SELECT count(*) AS sessions,coalesce(sum(mutations),0) AS mutations,coalesce(sum(captured),0) AS captured FROM sessions").get(),dropAck:()=>{drop=true;},rateLimitRead:()=>{rateFault=true;},rateHits:()=>rateHits,invalidateExpiry:mode=>{assert(["missing","expired"].includes(mode));expiryFault=mode;},
    wrongIdentity(value){wrongCustomer=value;},
    competingCapture(ref){const row=lookup(ref);assert(row?.captured);const charge="ch_competing_"+row.reference.slice(-32);assert.equal(db.prepare("INSERT INTO competing_capture VALUES(?,?,100)").run(ref,charge).changes,1);return charge;},
    capture(ref){assert.equal(db.prepare("UPDATE sessions SET captured=1 WHERE reference=? AND captured=0").run(ref).changes,1);},
    event(ref,eventId){const row=lookup(ref);assert(row);return {id:eventId,object:"event",created:Math.floor(Date.now()/1000),livemode:false,api_version:"2025-03-31.basil",type:"checkout.session.completed",data:{object:session(row)}};},
    close:async()=>{server.closeAllConnections();await new Promise((res,rej)=>server.close(e=>e?rej(e):res()));db.close();}};
}
