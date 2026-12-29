import { randomBytes } from "node:crypto";
import { runtime as getRuntime, tokenOf, hostAllowed } from "../../store/runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const escape = (s: string) => s.replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
const money = (s: string) => { const n = BigInt(s); return "$"+(n/100n)+"."+(n%100n).toString().padStart(2,"0"); };
/** A custom no-JS summary uses the very same core protected form, not a
 * separate card form or a merchant-computed provider redirect. */
export async function GET(request: Request, context: {params:Promise<{token:string}>}) {
  const nonce = randomBytes(16).toString("base64");
  const headers = { "Content-Type":"text/html; charset=utf-8","Cache-Control":"private, no-store","Referrer-Policy":"no-referrer",
    "X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; style-src 'nonce-"+nonce+"'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" };
  try {
    const rt = await getRuntime(), {token} = await context.params;
    if (!rt.pay || !hostAllowed(request,rt.origin) || !rt.store.ownsLink(tokenOf(request),token)) return new Response("Unavailable",{status:404,headers});
    // The installed qualification is already validated by core. Include
    // only exact HTTPS origins for the form's provider redirect.
    if (rt.checkoutOrigins.some(o=>!/^https:\/\/[a-zA-Z0-9.-]+$/.test(o))) throw Error("Invalid checkout origin");
    headers["Content-Security-Policy"] = headers["Content-Security-Policy"].replace("form-action 'self'","form-action 'self' "+rt.checkoutOrigins.join(" "));
    const dto = await rt.pay.checkout.presentation(token);
    if (dto.currency !== "USD") throw Error("Unexpected currency");
    const rows = (dto.items??[]).map(i=>"<li>"+escape(i.label)+" × "+i.quantity+" · "+money(i.unitAmountMinor)+" each; discount "+money(i.discountMinor)+"; tax "+money(i.taxMinor)+"</li>").join("");
    const form = dto.form && dto.form.action === "/api/pay/checkout/"+token+"/start" && dto.state==="ready" ?
      '<form method="post" action="'+escape(dto.form.action)+'"><input type="hidden" name="proof" value="'+escape(dto.form.proof)+'"><button>Continue to synthetic provider</button></form>' : "";
    return new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">' + (form ? '<meta name="referrer" content="strict-origin">' : '') + '<title>Review checkout</title><style nonce="'+nonce+'">body{font:16px system-ui;background:#f5f3ed;color:#182b29;padding:2rem}main{max-width:34rem;margin:5vh auto;background:white;padding:2rem;border-radius:1rem}button{font:inherit;padding:1rem;background:#163f35;color:white;border:0;border-radius:.5rem}a{color:#163f35}</style></head><body><main><p>TEST MODE · Custom checkout</p><h1>'+escape(dto.brand)+'</h1><p>Approved total: '+money(dto.amountMinor)+'</p><p>Status: '+escape(dto.state)+'</p><ul>'+rows+'</ul><p>Shipping: '+money(dto.shippingMinor??'0')+' · tax '+money(dto.shippingTaxMinor??'0')+'</p>'+form+'<p>A redirect or pending state is not a payment receipt.</p><a href="/">Return to store</a></main></body></html>',{headers});
  } catch { return new Response("Checkout unavailable",{status:503,headers}); }
}
