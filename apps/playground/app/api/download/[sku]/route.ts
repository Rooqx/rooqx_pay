import { runtime as getRuntime, tokenOf, withGuest, hostAllowed } from "../../../store/runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = {"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"};
/** No access token or browser feature flag authorizes a download. Check both
 * product-specific and shared entitlement directly on every request. */
export async function GET(request: Request, {params}:{params:Promise<{sku:string}>}) {
  try {
    const {sku}=await params, rt=await getRuntime(), guest=rt.store.principal(tokenOf(request));
    if(!hostAllowed(request,rt.origin)||!rt.pay||!guest?.customer||!["field-notes","studio-atlas"].includes(sku)) return new Response("Not found",{status:404,headers});
    const allowed=await withGuest(guest, async()=>await rt.pay!.entitlements.check(guest.customer!,"studio-library")&&await rt.pay!.entitlements.check(guest.customer!,sku));
    if(!allowed)return new Response("Not found",{status:404,headers});
    return new Response("Rooqx Studio · "+sku+"\nSynthetic example download.\n",{headers:{...headers,"Content-Type":"text/plain; charset=utf-8","Content-Disposition":'attachment; filename="'+sku+'.txt"'}});
  }catch{return new Response("Not found",{status:404,headers});}
}
