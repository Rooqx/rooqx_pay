import { runtime as getRuntime, tokenOf, hostAllowed } from "../../../store/runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Preserve the original Request/bytes. No JSON parser or caller-selected
 * credentials. Expose only checkout, presentation status and signed intake. */
async function handle(request: Request) {
  try {
    const rt = await getRuntime();
    const u = new URL(request.url);
    if (!hostAllowed(request,rt.origin) || !rt.pay ||
      !/^\/api\/pay\/(checkout\/[A-Za-z0-9_-]{43}(\/start)?|sessions\/[A-Za-z0-9_-]{43}\/status|webhooks\/(stripe|paystack|flutterwave))$/.test(u.pathname)) {
      return new Response("Unavailable", {status:404,headers:{"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}});
    }
    const capability = u.pathname.match(/^\/api\/pay\/(?:checkout|sessions)\/([A-Za-z0-9_-]{43})/)?.[1];
    if (capability && !rt.store.ownsLink(tokenOf(request),capability)) return new Response("Unavailable",{status:404,headers:{"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}});
    const h = rt.pay.nextHandler();
    // Next normalizes the URL host internally. Construct the request from
    // the pinned origin and original stream; never parse or reserialize raw bytes.
    const scoped = new Request(rt.origin+u.pathname+u.search,request);
    return request.method === "GET" ? h.GET(scoped) : h.POST(scoped);
  } catch { return new Response("Unavailable",{status:503,headers:{"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}}); }
}
export const GET = handle;
export const POST = handle;
