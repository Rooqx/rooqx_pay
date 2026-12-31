// Independent synthetic remote authority, excluded from package output. Never
// start outside the separately checked loopback-only namespace.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { readFileSync,readlinkSync } from "node:fs";
import { networkInterfaces } from "node:os";

export function requireIsolation(parentNamespace) {
  assert(typeof parentNamespace==="string"&&/^net:\[\d+\]$/.test(parentNamespace),"parent network namespace required");
  const current=readlinkSync("/proc/self/ns/net");
  assert.notEqual(current,parentNamespace,"independent network namespace required");
  const names=Object.keys(networkInterfaces());
  assert(names.length===1&&names[0]==="lo","only loopback interface permitted");
  assert.equal(readFileSync("/proc/net/route","utf8").trim().split("\n").length,1,"IPv4 route present");
  assert(readFileSync("/proc/net/ipv6_route","utf8").trim().split("\n").every(x=>!x.trim()||x.trim().endsWith("lo")),"IPv6 non-loopback route present");
  return {independentNamespace:true,interfaces:names,ipv4ExternalRoutes:0,ipv6NonLoopbackRoutes:0};
}

/** Explicit synthetic bridge: validate the real local response before rebuilding
 * it for the pinned logical provider request. No actual TLS/origin proof. */
export async function bridgeLoopbackResponse(response, expected){
  try {
    const target=new URL(expected);
    assert(target.protocol==="http:"&&target.hostname==="127.0.0.1"&&target.port&&!target.username&&!target.password,"expected isolated loopback authority");
    assert.equal(response.url,target.href,"unexpected authority response URL");
    assert.equal(response.redirected,false,"authority redirected");
    assert(!(response.status>=300&&response.status<400),"authority redirect status");
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers:response.headers});
  }catch(error){await response.body?.cancel().catch(()=>undefined);throw error;}
}

const reference="rqx-pay-"+"e".repeat(32),operationId="op_offline_fixture",key="key_offline_fixture";
export const fixture={reference,operationId,key,customer:"cus_offline_fixture",session:"cs_test_offline_fixture",intent:"pi_offline_fixture",charge:"ch_offline_fixture",version:"2025-03-31.basil"};
const meta={reference,operation_id:operationId};
export async function authority(file,parentNamespace){
  requireIsolation(parentNamespace);
  const db=new DatabaseSync(file);
  db.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS remote_session (reference TEXT PRIMARY KEY, created INTEGER NOT NULL, expires INTEGER NOT NULL, requests INTEGER NOT NULL, reads INTEGER NOT NULL, captured INTEGER NOT NULL CHECK(captured IN (0,1)), capture_id TEXT)");
  let dropAck=false;
  const server=createServer(async(req,res)=>{
    try{
      const u=new URL(req.url,"http://127.0.0.1");
      assert.equal(req.headers.authorization,"Bearer sk_test_offline_fixture");
      assert.equal(req.headers["stripe-version"],fixture.version);
      if(req.method==="POST"&&u.pathname==="/v1/checkout/sessions"&&!u.search){
        assert.equal(req.headers["idempotency-key"],key);
        let body="";for await(const chunk of req){body+=chunk;assert(body.length<8192);}
        const form=new URLSearchParams(body);
        const expected={
          mode:"payment",success_url:"https://merchant.invalid/ok",cancel_url:"https://merchant.invalid/cancel",
          client_reference_id:reference,"payment_method_types[0]":"card","line_items[0][quantity]":"1",customer:fixture.customer,
          "line_items[0][price_data][currency]":"usd","line_items[0][price_data][unit_amount]":"100",
          "line_items[0][price_data][product_data][name]":"Synthetic order","metadata[reference]":reference,
          "metadata[operation_id]":operationId,"payment_intent_data[metadata][reference]":reference,"payment_intent_data[metadata][operation_id]":operationId
        };
        assert.equal([...form].length,Object.keys(expected).length);
        assert.deepEqual(Object.fromEntries(form),expected);
        const now=Math.floor(Date.now()/1000);
        db.prepare("INSERT INTO remote_session VALUES(?,?,?,1,0,0,NULL) ON CONFLICT(reference) DO UPDATE SET requests=requests+1").run(reference,now,now+1800);
        const row=db.prepare("SELECT * FROM remote_session WHERE reference=?").get(reference);
        if(dropAck){dropAck=false;req.socket.destroy();return;}
        res.setHeader("content-type","application/json");res.end(JSON.stringify(session(row)));return;
      }
      if(req.method==="GET"&&u.pathname==="/v1/checkout/sessions/"+fixture.session&&u.searchParams.get("expand[]")==="payment_intent.latest_charge.balance_transaction"){
        assert.equal(req.headers["idempotency-key"],undefined);
        db.prepare("UPDATE remote_session SET reads=reads+1 WHERE reference=?").run(reference);
        const row=db.prepare("SELECT * FROM remote_session WHERE reference=?").get(reference);
        assert(row,"no remote session");
        res.setHeader("content-type","application/json");res.end(JSON.stringify(session(row)));return;
      }
      res.statusCode=404;res.end();
    }catch{res.statusCode=400;res.end();}
  });
  function session(r){
    const paid=r.captured===1;
    assert.equal(r.capture_id,paid?fixture.charge:null);
    const common={created:r.created,livemode:false,metadata:meta,currency:"usd",customer:fixture.customer};
    const charge={...common,id:fixture.charge,object:"charge",amount:100,amount_captured:100,paid:true,captured:true,status:"succeeded",payment_intent:fixture.intent,balance_transaction:null};
    const intent={...common,id:fixture.intent,object:"payment_intent",amount:100,amount_received:100,status:"succeeded",latest_charge:charge};
    return {...common,id:fixture.session,object:"checkout.session",mode:"payment",client_reference_id:reference,amount_total:100,expires_at:r.expires,
      status:paid?"complete":"open",payment_status:paid?"paid":"unpaid",payment_intent:paid?intent:null,subscription:null,invoice:null,
      url:paid?null:"https://checkout.stripe.com/c/pay/fixture"};
  }
  server.listen(0,"127.0.0.1");await once(server,"listening");
  return {origin:"http://127.0.0.1:"+server.address().port,dropNextAck:()=>{dropAck=true;},
    // The fixture owner, not GET or the adapter, independently records a synthetic capture.
    capture:()=>{assert.equal(db.prepare("UPDATE remote_session SET captured=1,capture_id=? WHERE reference=? AND captured=0").run(fixture.charge,reference).changes,1);},
    counts:()=>db.prepare("SELECT requests,reads,captured,capture_id FROM remote_session WHERE reference=?").get(reference),
    close:async()=>{server.closeAllConnections();await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));db.close();}};
}

// The fixture authority is a separate child, owning its journal and socket.
// The probe may request a lost acknowledgement or read aggregate counters only.
if(process.env.RQXP043_AUTHORITY_CHILD==="1"){
  const service=await authority(process.argv[2],process.argv[3]);
  process.send({type:"ready",origin:service.origin});
  process.on("message",async message=>{
    try{
      if(message.command==="drop")service.dropNextAck();
      else if(message.command==="capture")service.capture();
      else if(message.command==="counts"){process.send({id:message.id,counts:service.counts()??null});return;}
      else if(message.command==="close"){await service.close();process.send({id:message.id});process.disconnect();return;}
      else throw Error("forbidden control");
      process.send({id:message.id});
    }catch{process.send({id:message.id,error:true});}
  });
}
