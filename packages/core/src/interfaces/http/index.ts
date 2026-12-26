import type { HonoMount } from "../../types";
import { createHttpRouter,httpResponse,type HttpRoutes } from "./router";
import { nodeAdapter } from "./adapters/node";

/** Framework-neutral mounting. The supplied Hono instance owns its runtime dependency. */
export function adapters(routes:HttpRoutes,origin:string) {
  const handle=createHttpRouter(routes);
  return {
    nextHandler:()=>({GET:handle,POST:handle,PATCH:handle,DELETE:handle}),
    honoHandler:<T extends HonoMount>(app:T):T=>{
      app.on(["GET","POST","PATCH","DELETE","PUT","OPTIONS","HEAD"],"*",context=>handle(context.req.raw));
      return app;
    },
    nodeHandler:()=>nodeAdapter(handle,origin),
    scheduledHandler:()=>async (request:Request)=>new URL(request.url).pathname==="/api/pay/scheduled/reconcile"?
      routes.scheduled(request):httpResponse(404)
  };
}
