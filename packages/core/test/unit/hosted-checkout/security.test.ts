import { createHash,randomBytes } from "node:crypto";
import { expect,test } from "vitest";
import { checkProof,formProof,providerOrigin,providerUrl,FORM_LIFETIME_MS } from "../../../src/interfaces/hosted-checkout/security";
import { readStartProof,renderCheckout } from "../../../src/interfaces/http/checkout";
import { createPay } from "../../../src";
import type { PayConfig } from "../../../src/types";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";

const origin="https://shop.example",provider="https://checkout.synthetic.test";
const key=Buffer.from(createHash("sha256").update("proof-marker").digest());
test("proof is canonical, half-open, digest/session/epoch/purpose-bound and cannot outlive checkout",()=>{
  const d=randomBytes(32),now=1_000_000,expiry=now+FORM_LIFETIME_MS;
  const proof=formProof(key,d,"session","epoch",expiry);
  expect(checkProof(key,d,"session","epoch",proof,now,expiry)).toBe(true);
  for(const [digest,session,epoch,time,cutoff] of [
    [randomBytes(32),"session","epoch",now,expiry],[d,"other","epoch",now,expiry],[d,"session","restore",now,expiry],
    [d,"session","epoch",expiry,expiry],[d,"session","epoch",now,expiry-1]
  ] as const) expect(checkProof(key,digest,session,epoch,proof,time,cutoff)).toBe(false);
  expect(checkProof(key,d,"session","epoch",formProof(key,d,"session","epoch",expiry+1),now,expiry+1)).toBe(false);
  expect(checkProof(key,d,"session","epoch",proof+"=",now,expiry)).toBe(false);
});
test("exact provider HTTPS origins reject credentials, suffix, port, fragments and malformed URLs",()=>{
  expect(providerOrigin(provider)).toBe(provider);
  expect(providerUrl(provider+"/pay/a?session=opaque",[provider])).toBe(provider+"/pay/a?session=opaque");
  for(const candidate of ["http://checkout.synthetic.test",provider+":443",provider+"/","https://user@checkout.synthetic.test","https://checkout.synthetic.test;script-src",
    "https://checkout.synthetic.test.evil.test"]) {
    if(candidate==="https://checkout.synthetic.test.evil.test") expect(()=>providerUrl(candidate+"/pay",[provider])).toThrow();
    else expect(()=>providerOrigin(candidate)).toThrow();
  }
  for(const candidate of ["http://checkout.synthetic.test/a","https://checkout.synthetic.test:444/a","https://user:pass@checkout.synthetic.test/a",
    "https://checkout.synthetic.test.evil.test/a",provider+"/a#fragment",provider+"/a\n",provider+"/x/../a","//checkout.synthetic.test/a"])
    expect(()=>providerUrl(candidate,[provider])).toThrow();
});
test("form accepts exactly one bounded proof; streaming overflow and header ambiguity fail closed",async()=>{
  const token="1."+"a".repeat(43);
  const base={method:"POST",headers:{origin,"content-type":"application/x-www-form-urlencoded"}};
  const make=(body:string,headers:Record<string,string>={})=>new Request(origin+"/api/pay/checkout/test/start",{...base,headers:{...base.headers,...headers},body});
  expect(await readStartProof(make("proof="+token),origin)).toBe(token);
  for(const body of ["","proof="+token+"&proof="+token,"proof="+token+"&pan=4111111111111111","proof=%31."+token.split(".")[1],"proof="+"x".repeat(300)])
    expect(await readStartProof(make(body),origin)).toBeNull();
  for(const headers of [{origin:origin+", "+origin},{"sec-fetch-site":"same-site"},{"content-length":"1"},{"content-encoding":"gzip"},{"content-type":"text/plain"}])
    expect(await readStartProof(make("proof="+token,headers),origin)).toBeNull();
  const stream=new ReadableStream({start(controller){controller.enqueue(new Uint8Array(300));controller.close();}});
  const streamed=new Request(origin+"/start",{...base,body:stream,duplex:"half"} as RequestInit);
  expect(await readStartProof(streamed,origin)).toBeNull();
});
test("HTML escapes hostile text and attributes, exact integer money, nonce CSP, only ready form",async()=>{
  const view={state:"ready" as const,amountMinor:"9007199254740991",currency:"KWD" as const,brand:'<script>marker</script> & "quote"',
    form:{action:'/checkout/" onmouseover="evil',proof:'"><img src=x>'}};
  const response=renderCheckout(view,[provider]),html=await response.text(),csp=response.headers.get("content-security-policy")!;
  expect(html).toContain("KWD 9007199254740.991");
  expect(html).toContain('<meta name="referrer" content="strict-origin">');
  expect(html).toContain("&lt;script&gt;marker&lt;/script&gt;");expect(html).not.toContain("<script>");expect(html).not.toContain("<img");
  expect(html).toContain("action=\"/checkout/&quot; onmouseover=&quot;evil\"");
  const nonce=/nonce="([^"]+)"/.exec(html)![1];
  expect(csp).toContain("style-src 'nonce-"+nonce+"'");expect(csp).toContain("frame-ancestors 'none'");expect(csp).toContain("form-action 'self' "+provider);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  for(const state of ["pending","cancelled","expired","completed"] as const)
    expect(await renderCheckout({...view,state},[provider]).text()).not.toContain("<form");
  expect(await renderCheckout({...view,currency:"JPY",amountMinor:"123"},[provider]).text()).toContain("JPY 123");
});
test("malformed or mismatched installation rejected before invoking an accessor or provider",()=>{
  const scope={projectId:id(),environment:"test" as const},privacy={installationId:"test-install",readinessNonce:id()};
  const config:PayConfig={...scope,privacy,deployment:"local",database:"postgres://localhost:5432/synthetic",appOrigin:origin,
    authorize:()=>null,allowedDestinations:["/ok","/cancel"]};
  let invoked=0;
  const getter=Object.defineProperty({},"send",{enumerable:true,get(){invoked++;throw Error("sensitive-marker");}});
  for(const checkoutStart of [null,false,[],getter,new Proxy({},{get(){invoked++;return undefined;}})])
    expect(()=>createPay({...config,checkoutStart} as PayConfig)).toThrow(expect.objectContaining({code:"VALIDATION_ERROR"}));
  expect(invoked).toBe(0);
});
