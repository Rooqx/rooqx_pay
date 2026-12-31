import assert from "node:assert/strict";
import { test } from "node:test";
import { readlinkSync } from "node:fs";
import { requireIsolation,bridgeLoopbackResponse } from "./fixtures/stripe-offline-authority.mjs";
test("same or missing network namespace fails before independent authority creates a socket",()=>{
  assert.throws(()=>requireIsolation(),/parent network namespace required/);
  assert.throws(()=>requireIsolation(readlinkSync("/proc/self/ns/net")),/independent network namespace required/);
});

test("synthetic response bridge checks exact local URL and rejects redirected or unexpected origin",async()=>{
  const expected="http://127.0.0.1:34567/v1/checkout/sessions";
  const response=(url,redirected=false,status=200)=>{
    const r=new Response("{}",{status,headers:{"content-type":"application/json"}});
    Object.defineProperties(r,{url:{value:url},redirected:{value:redirected}});
    return r;
  };
  const copy=await bridgeLoopbackResponse(response(expected),expected);
  assert.equal(copy.url,"");assert.equal(copy.redirected,false);assert.equal(copy.status,200);assert.equal(await copy.text(),"{}");
  for(const bad of [response("http://127.0.0.1:34568/v1/checkout/sessions"),response(expected+"/different"),response(expected,true),response(expected,false,302),response("https://api.stripe.com/v1/checkout/sessions")])
    await assert.rejects(bridgeLoopbackResponse(bad,expected));
});
