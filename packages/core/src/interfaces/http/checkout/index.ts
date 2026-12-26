import { randomBytes } from "node:crypto";
import { formatMinorUnitsToMajor } from "../../../foundation/money";
import type { CheckoutPresentation } from "../../../types";
import type { createCheckoutStart } from "../../hosted-checkout/start";

const escape=(value:string)=>value.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
const MAX_BODY=256;
function headers(origins:readonly string[],nonce:string) {
  return {"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff",
    "X-Frame-Options":"DENY","Content-Security-Policy":`default-src 'none'; script-src 'none'; style-src 'nonce-${nonce}'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${origins.join(" ")}`,
    "Content-Type":"text/html; charset=utf-8","Permissions-Policy":"payment=(), camera=(), microphone=(), geolocation=()"};
}
function html(status:number,origins:readonly string[],content:(nonce:string)=>string) {
  const nonce=randomBytes(16).toString("base64");
  return new Response(content(nonce),{status,headers:headers(origins,nonce)});
}
function page(title:string,body:string,nonce:string,hasForm=false) {
  // Chromium (and Fetch's navigation algorithm) sends Origin: null for a
  // no-referrer document's form POST. A form document uses origin-only
  // referrer policy, never the capability path, while the POST's 303 keeps
  // no-referrer. Do not relax the exact Origin check to make forms work.
  const formPolicy=hasForm?'<meta name="referrer" content="strict-origin">':"";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${formPolicy}<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style nonce="${nonce}">body{font:1rem system-ui,sans-serif;margin:0;background:#f6f7f9;color:#17212e}main{max-width:32rem;margin:4rem auto;padding:2rem;background:white;border:1px solid #e2e8ef;border-radius:1rem}h1{font-size:1.5rem}button{font:inherit;background:#154d96;color:white;border:0;border-radius:.4rem;padding:1rem;cursor:pointer}p{line-height:1.5}</style></head><body><main><h1>${escape(title)}</h1>${body}</main></body></html>`;
}
const messages={ready:"Review your total, then continue to the payment provider.",pending:"Payment status is pending. Refresh this page later; do not make another payment.",
  completed:"Payment has been recorded. Return to the merchant to check your order.",
  expired:"This checkout has expired. Contact the merchant before trying again.",cancelled:"This checkout has been cancelled."};
/** Render only the scoped summary. No script, card fields, external media, or receipt authority. */
export function renderCheckout(view:CheckoutPresentation,origins:readonly string[]) {
  const money=(minor:string)=>escape(formatMinorUnitsToMajor(BigInt(minor),view.currency));
  const items=view.items?.length?`<ul>${view.items.map(i=>`<li>${escape(i.label)} × ${escape(String(i.quantity))} · ${money(i.unitAmountMinor)} each; discount ${money(i.discountMinor)}; tax ${money(i.taxMinor)}</li>`).join("")}</ul><p>Shipping: ${money(view.shippingMinor!)}; shipping tax: ${money(view.shippingTaxMinor!)}</p>`:"";
  const credits=view.creditUnits?`<p>Credits: ${escape(view.creditUnits)}</p>`:"";
  const body=items+credits+`<p>Total: <strong>${escape(view.currency)} ${escape(formatMinorUnitsToMajor(BigInt(view.amountMinor),view.currency))}</strong></p><p>${messages[view.state]}</p>`+
    (view.state==="ready"&&view.form?`<form method="post" action="${escape(view.form.action)}"><input type="hidden" name="proof" value="${escape(view.form.proof)}"><button type="submit">Continue to payment</button></form>`:"");
  return html(200,origins,nonce=>page(view.brand,body,nonce,view.state==="ready"&&!!view.form));
}
function message(status:number,origins:readonly string[],text:string) {
  return html(status,origins,nonce=>page("Checkout",`<p>${escape(text)}</p>`,nonce));
}

/** Admit only one canonical, bounded form field. No price, customer or URL can
 * be supplied in the browser body, and duplicate proof fields are rejected. */
export async function readStartProof(request:Request,origin:string):Promise<string|null> {
  if(request.method!=="POST"||request.headers.get("origin")!==origin||
      (request.headers.has("sec-fetch-site")&&request.headers.get("sec-fetch-site")!=="same-origin")||
      !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(request.headers.get("content-type")??"")||
      request.headers.has("content-encoding")||!request.body) return null;
  const len=request.headers.get("content-length");
  if(len!==null&&(!/^[0-9]{1,3}$/.test(len)||Number(len)>MAX_BODY)) return null;
  const reader=request.body.getReader();
  const stop=AbortSignal.any([request.signal,AbortSignal.timeout(5000)]);
  const cancel=()=>{void reader.cancel().catch(()=>undefined);};
  stop.addEventListener("abort",cancel,{once:true});if(stop.aborted) cancel();
  let size=0;const parts:Uint8Array[]=[];
  try {
    while(true) {
      const next=await reader.read();
      if(next.done) break;
      size+=next.value.byteLength;if(size>MAX_BODY) {void reader.cancel().catch(()=>undefined);return null;}
      parts.push(next.value);
    }
    if(stop.aborted||len!==null&&size!==Number(len)) return null;
    const data=Buffer.concat(parts).toString("utf8");
    return /^proof=([0-9]{1,16}\.[A-Za-z0-9_-]{43})$/.exec(data)?.[1]??null;
  } catch {return null;} finally {stop.removeEventListener("abort",cancel);reader.releaseLock();}
}

/** Exact mounted checkout routes. GET never calls start or returns a provider URL. */
export function checkoutHandlers(service:ReturnType<typeof createCheckoutStart>) {
  const {origin,origins}=service;
  const valid=(r:Request)=>{const u=new URL(r.url);return u.origin===origin&&!u.search&&!u.hash;};
  return {
    show:async(request:Request,token:string)=>{
      if(!valid(request)) return message(400,origins,"Checkout unavailable.");
      try {return renderCheckout(await service.presentation(token),origins);}
      catch {return message(404,origins,"Checkout unavailable or expired.");}
    },
    start:async(request:Request,token:string)=>{
      if(!valid(request)) return message(400,origins,"Checkout unavailable.");
      const proof=await readStartProof(request,origin);
      if(!proof) return message(403,origins,"Checkout request denied.");
      try {
        const result=await service.start(token,"browser",proof,request.signal);
        if(result.state==="redirect") return new Response(null,{status:303,headers:{...headers(origins,randomBytes(16).toString("base64")),Location:result.url}});
        return message(200,origins,"Payment status is pending. Return to your checkout page later; do not make another payment.");
      } catch {return message(403,origins,"Checkout request denied or expired.");}
    }
  };
}
