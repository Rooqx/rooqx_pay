import type { IncomingMessage,ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { HttpHandler } from "../../../types";
import { httpResponse } from "../router";

/** Mount before body parsers. Never trust Host, forwarded scheme or parsed webhook JSON. */
export function nodeAdapter(handle:HttpHandler,origin:string) {
  return (request:unknown,response:unknown)=>{
    const req=request as IncomingMessage,res=response as ServerResponse;
    void (async()=>{
      let result:Response;
      try {
        const method=req.method??"";
        const raw=req.url??"";
        if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || raw.includes("#") || /(?:^|\/)(?:\.|\.\.)(?:\/|\?|$)|%(?:2e|2f|5c)/i.test(raw)) throw Error();
        const path=raw.startsWith("/api/pay/")?raw:"/api/pay"+raw;
        const headers=new Headers();
        for(let i=0;i<req.rawHeaders.length;i+=2) headers.append(req.rawHeaders[i]!,req.rawHeaders[i+1]!);
        const body=method!=="GET"&&method!=="HEAD";
        if(body && (req.readableEnded || req.destroyed || Object.hasOwn(req,"body"))) result=httpResponse(400);
        else {
          const abort=new AbortController();
          req.once("aborted",()=>abort.abort());
          const init:RequestInit & {duplex?:"half"}={method,headers,signal:abort.signal};
          if(body) {init.body=Readable.toWeb(req) as ReadableStream<Uint8Array>;init.duplex="half";}
          result=await handle(new Request(origin+path,init));
        }
      } catch { result=httpResponse(400); }
      res.statusCode=result.status;
      result.headers.forEach((value,name)=>res.setHeader(name,value));
      res.end(Buffer.from(await result.arrayBuffer()));
    })().catch(()=>{if(!res.headersSent) res.statusCode=503;res.end();});
  };
}
