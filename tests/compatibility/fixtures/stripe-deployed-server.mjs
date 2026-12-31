import { createServer } from "node:http";
import { Readable } from "node:stream";
import { getPay,closePay } from "./stripe-deployed-client.mjs";
const [kind,port,origin]=process.argv.slice(2);
const pay=getPay();
let handler;
if(kind==="node")handler=pay.nodeHandler();
else {
  const {Hono}=await import("hono");const app=new Hono();app.route("/api/pay",pay.honoHandler(new Hono()));
  handler=(req,res)=>{
    const headers=new Headers();for(let i=0;i<req.rawHeaders.length;i+=2)headers.append(req.rawHeaders[i],req.rawHeaders[i+1]);
    const init={method:req.method,headers};if(req.method!=="GET"&&req.method!=="HEAD"){init.body=Readable.toWeb(req);init.duplex="half";}
    app.fetch(new Request(origin+req.url,init)).then(async result=>{
      res.statusCode=result.status;result.headers.forEach((v,k)=>res.setHeader(k,v));res.end(Buffer.from(await result.arrayBuffer()));
    },()=>{res.statusCode=503;res.end();});
  };
}
const server=createServer(handler);server.listen(Number(port),"127.0.0.1");
const stop=()=>{server.closeAllConnections();server.close(()=>void closePay().then(()=>process.exit(0),()=>process.exit(1)));};
process.once("SIGTERM",stop);process.once("SIGINT",stop);
