import type { HttpHandler } from "../../types";

/** Only registered routes reach handlers; no ambient administrative or hosted-start authority. */
export function httpResponse(status:number,allow?:string) {
  return new Response(null,{status,headers:{"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer",
    "X-Content-Type-Options":"nosniff",...(allow?{Allow:allow}:{})}});
}
export interface HttpRoutes {
  admin?:HttpHandler;
  checkout?:{show:(request:Request,token:string)=>Promise<Response>;start:(request:Request,token:string)=>Promise<Response>};
  status:(request:Request,token:string)=>Promise<Response>;
  cron:HttpHandler;
  scheduled:HttpHandler;
  webhooks:ReadonlyMap<string,HttpHandler>;
}
export function createHttpRouter(routes:HttpRoutes):HttpHandler {
  return async request=>{
    try {
      const path=new URL(request.url).pathname;
      if(path.startsWith("/api/pay/admin/")&&routes.admin)return await routes.admin(request);
      if(path==="/api/pay/cron/reconcile") return request.method==="POST"?await routes.cron(request):httpResponse(405,"POST");
      // The scheduled GET is intentionally not mounted in the general catch-all.
      const status=/^\/api\/pay\/sessions\/([A-Za-z0-9_-]{43})\/status$/.exec(path);
      if(status) return request.method==="GET"?await routes.status(request,status[1]!):httpResponse(405,"GET");
      const checkout=/^\/api\/pay\/checkout\/([A-Za-z0-9_-]{43})(\/start)?$/.exec(path);
      if(checkout) {
        const method=checkout[2]?"POST":"GET";
        if(request.method!==method) return httpResponse(405,method);
        if(!routes.checkout) return httpResponse(503);
        return await (checkout[2]?routes.checkout.start:routes.checkout.show)(request,checkout[1]!);
      }
      const provider=/^\/api\/pay\/webhooks\/(stripe|paystack|flutterwave)$/.exec(path);
      if(provider) {
        if(request.method!=="POST") return httpResponse(405,"POST");
        const handler=routes.webhooks.get(provider[1]!);
        return handler?await handler(request):httpResponse(503);
      }
      return httpResponse(404);
    } catch { return httpResponse(503); }
  };
}
