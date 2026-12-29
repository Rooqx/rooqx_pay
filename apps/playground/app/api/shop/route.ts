import { catalog } from "../../store/store";
import { checkout, COOKIE, hostAllowed, originAllowed, runtime as getRuntime, safeOrder, tokenOf, withGuest } from "../../store/runtime";
import { requestReturn } from "../../store/return-request";
import type { Presentation } from "../../store/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Vary": "Cookie" };
const json = (body: unknown, status = 200, extra: Record<string,string> = {}) => Response.json(body, { status, headers: { ...headers, ...extra } });
const messages: Record<string,string> = {
  invalid_cart: "Choose valid products and quantities.", stock_unavailable: "That stock is no longer available.", revision_locked: "This order is already approved or requires resolution. No replacement checkout can start.",
  invalid_return: "Choose a valid item return.", return_unresolved: "An earlier return is still unresolved.", refund_cap: "The return exceeds the original purchase.", return_conflict: "This return command has different terms. Reload the recorded request.", return_stale: "Another return was recorded. Reload before starting a new request.", return_review: "This return requires independent merchant review."
};
export async function GET(request: Request) {
  try {
    const rt = await getRuntime();
    if (!hostAllowed(request,rt.origin)) return json({error:"Not found."},404);
    const token = tokenOf(request), principal = rt.store.principal(token);
    // Inventory expiry is merchant-side and never settles or sends payments.
    const inventory = rt.store.inventory();
    const orders = principal ? rt.store.orders(token).map(o => safeOrder(rt,o)) : [];
    let features: readonly string[] = [];
    let access = "unavailable";
    if (rt.pay && principal?.customer) {
      try { features = (await withGuest(principal, () => rt.pay!.entitlements.list(principal.customer!))).features; access = "verified"; }
      catch { access = "unavailable"; }
    }
    return json({ catalog, inventory, orders, guest: !!principal, enabled: !!rt.pay, presentations: rt.presentations, features, access });
  } catch { return json({error:"Store temporarily unavailable. Retry safely."},503); }
}
export async function POST(request: Request) {
  try {
    const rt = await getRuntime();
    if (!originAllowed(request, rt.origin)) return json({error:"Request denied."},403);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return json({error:"Invalid request."},415);
    // Stream a bounded request, not an unbounded body read.
    const reader = request.body?.getReader(); if (!reader) return json({error:"Invalid request."},400);
    let text = "", bytes = 0; const decoder = new TextDecoder("utf-8",{fatal:true});
    for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.length;
      if (bytes > 8192) { await reader.cancel(); return json({error:"Request too large."},413); } text += decoder.decode(part.value,{stream:true}); }
    const body = JSON.parse(text+decoder.decode()) as Record<string,unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({error:"Invalid request."},400);
    const exact = (...keys:string[]) => Object.keys(body).sort().join(",") === keys.sort().join(",");
    const token = tokenOf(request), principal = rt.store.principal(token);
    if (body.action === "guest" && exact("action")) {
      if (principal) return json({guest:true});
      const g = rt.store.createGuest();
      if (rt.installation) rt.store.bindGuest(g.token, await rt.installation.provisionGuest(g.id));
      return json({guest:true},201,{"Set-Cookie": COOKIE+"="+g.token+"; HttpOnly; SameSite=Strict; Path=/; Max-Age=1800"});
    }
    if (!principal) return json({error:"Not found or guest session expired."},404);
    if (body.action === "approve" && exact("action","basket","presentation","command") && typeof body.command === "string") {
      const o = rt.store.approve(token, body.basket, body.presentation as Presentation,Date.now(),body.command);
      return json({order:safeOrder(rt,o)});
    }
    if (typeof body.orderId !== "string") return json({error:"Invalid request."},400);
    const o = rt.store.owned(token,body.orderId);
    if (!o) return json({error:"Not found or guest session expired."},404);
    if (body.action === "checkout" && exact("action","orderId")) return json(await checkout(rt,principal,o));
    if (body.action === "refresh" && exact("action","orderId")) {
      if (rt.pay && o.session && o.customer) {
        const status = await withGuest(principal, () => rt.pay!.checkout.getSession({ customerId:o.customer!,sessionId:o.session!,orderReference:o.id,orderRevision:o.revision }),o);
        if (status.receipt) rt.store.recordReceipt(status.receipt);
        return json({order:safeOrder(rt,rt.store.owned(token,o.id)!),engineStatus:status.state});
      }
      return json({order:safeOrder(rt,o),engineStatus:"unavailable"});
    }
    if (body.action === "return" && exact("action","orderId","returnId","previousId","items","shippingMinor") && rt.pay &&
        typeof body.returnId === "string" && (body.previousId===null||typeof body.previousId==="string")) {
      const outcome=await requestReturn(rt.store,o,{orderId:o.id,id:body.returnId,previousId:body.previousId,
        items:body.items as {lineId:string;quantity:number}[],shippingMinor:body.shippingMinor as number},
        async input=>!!rt.installation?.approveReturn && await rt.installation.approveReturn(input,o),
        input=>withGuest(principal,()=>rt.pay!.refunds.create(input),o,input));
      return json({order:safeOrder(rt,rt.store.owned(token,o.id)!),...outcome},outcome.awaitingApproval?202:200);
    }
    if (body.action === "returnStatus" && exact("action","orderId","returnId") && rt.pay && o.customer && o.payment) {
      const row = rt.store.returns(o.id).find(r=>r.id===body.returnId);
      if (!row || typeof row.refund_id !== "string") return json({error:"Return requires review."},409);
      const result = await withGuest(principal,()=>rt.pay!.refunds.get({ customerId:o.customer!,paymentId:o.payment!,refundId:row.refund_id as string }),o);
      if (rt.store.observeRefund(row.id as string,result)==="review") return json({error:messages.return_review},409);
      return json({order:safeOrder(rt,rt.store.owned(token,o.id)!)});
    }
    return json({error:"Action unavailable or invalid."},400);
  } catch (e) {
    const code = e instanceof Error ? e.message : "";
    const sdkCode = (e as {code?: unknown})?.code;
    if (typeof sdkCode === "string" && /^[A-Z_0-9]{1,50}$/.test(sdkCode)) console.error("rqxp042 operation",sdkCode);
    return messages[code] ? json({error:messages[code]},409) : json({error:"Action unavailable or outcome uncertain. Check the same order or return before retrying."},503);
  }
}
