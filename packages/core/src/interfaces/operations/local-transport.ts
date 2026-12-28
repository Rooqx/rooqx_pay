import { createServer,connect,type TLSSocket } from "node:tls";
import { lstatSync,realpathSync,chmodSync } from "node:fs";
import { dirname,isAbsolute,resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { protocol,parseRequest,parseIntent,parsePayload,parseResponse,MAX_FRAME,type Intent,type Request,type Payload } from "../../infra/database/operations-protocol";

export interface LocalTlsIdentity {readonly ca:Buffer;readonly cert:Buffer;readonly key:Buffer}
export interface OperationsEndpoint extends LocalTlsIdentity {readonly socket:string;readonly version:string}
export interface OperationsClientEndpoint extends OperationsEndpoint {readonly serverPin:string}
export type TransportHandler=(peerFingerprint:string,request:Request,signal:AbortSignal)=>Promise<Payload>;
const name="rqxp-operations.local";
const fingerprint=(s:string)=>/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(s);
function directory(path:string):void{
  if(!isAbsolute(path)||resolve(path)!==path||Buffer.byteLength(path)>100)throw Error("invalid local socket");
  const dir=dirname(path),s=lstatSync(dir);
  if(!s.isDirectory()||realpathSync(dir)!==dir||(s.mode&0o077)!==0)throw Error("unsafe local socket directory");
}
function socketIdentity(path:string):void{
  directory(path);const s=lstatSync(path),d=lstatSync(dirname(path));
  if(!s.isSocket()||s.uid!==d.uid||(s.mode&0o077)!==0||realpathSync(path)!==path)throw Error("unsafe endpoint");
}
function decode(bytes:Buffer):unknown{
  const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  const parsed:unknown=JSON.parse(text);
  // Canonical framing rejects duplicate property names, trailing values and alternate encodings.
  if(JSON.stringify(parsed)!==text)throw Error("noncanonical frame");
  return parsed;
}
function frame(value:unknown):Buffer{
  const bytes=Buffer.from(JSON.stringify(value)+"\n");
  if(bytes.length>MAX_FRAME)throw Error("frame too large");return bytes;
}
const mutating=(i:Intent)=>i.action==="plan.apply"||i.action==="plan.recover"||i.action==="vault.rotate"||i.action==="webhook.test";
const uncertain=(i:Intent):Payload=>({status:mutating(i)?"outcome_unknown":"unavailable"});

/** One mTLS connection per request; private Unix endpoint only. No HTTP/URL fallback. */
export async function callInstalledOperations(endpoint:OperationsClientEndpoint,intent:Intent,signal:AbortSignal):Promise<Payload>{
  const valid=parseIntent(intent);
  if(!valid||!fingerprint(endpoint.serverPin)||signal.aborted)return {status:"unavailable"};
  try{socketIdentity(endpoint.socket);}catch{return {status:"unavailable"};}
  const request:Request={protocol,version:endpoint.version,id:randomUUID(),intent:valid};
  return new Promise(resolve=>{
    let socket:TLSSocket|undefined,sent=false,done=false,closing=false,aborted=false;
    let result:Payload|undefined,buffer=Buffer.alloc(0);
    const finish=(value:Payload)=>{if(done)return;done=true;clearTimeout(timer);signal.removeEventListener("abort",abort);resolve(value);};
    const abort=()=>{aborted=true;socket?.destroy();if(!socket)finish(sent?uncertain(valid):{status:"unavailable"});};
    const timer=setTimeout(abort,35_000);
    signal.addEventListener("abort",abort,{once:true});
    try{
      socket=connect({path:endpoint.socket,servername:name,ca:endpoint.ca,cert:endpoint.cert,key:endpoint.key,minVersion:"TLSv1.3",rejectUnauthorized:true});
      socket.once("secureConnect",()=>{
        try{
          socketIdentity(endpoint.socket);
          if(!socket!.authorized||socket!.getPeerCertificate().fingerprint256!==endpoint.serverPin||signal.aborted)throw Error();
          sent=true;socket!.write(frame(request));
        }catch{socket!.destroy();}
      });
      socket.on("data",chunk=>{
        try{
          if(closing||buffer.length+chunk.length>MAX_FRAME)throw Error();
          buffer=Buffer.concat([buffer,chunk]);
          const end=buffer.indexOf(10);if(end<0)return;
          if(end!==buffer.length-1)throw Error();
          const observed=parseResponse(decode(buffer.subarray(0,end)),request);
          if(!observed)throw Error();
          result=observed;closing=true;
          // Do not report a response until the authenticated connection terminates.
          socket!.end();
        }catch{result=undefined;socket!.destroy();}
      });
      socket.once("error",()=>{result=undefined;socket!.destroy();});
      socket.once("close",hadError=>finish(!hadError&&result&&!signal.aborted&&!aborted?result:sent?uncertain(valid):{status:"unavailable"}));
      if(signal.aborted)abort();
    }catch{socket?.destroy();if(!socket)finish({status:"unavailable"});}
  });
}

/** Host startup on a pre-existing private directory. No unlink/overwrite of existing paths. */
export async function startOperationsTransport(endpoint:OperationsEndpoint,handler:TransportHandler):Promise<{close():Promise<void>}>{
  directory(endpoint.socket);
  if(lstatSync(dirname(endpoint.socket)).uid!==process.getuid?.())throw Error("host does not own socket directory");
  try{lstatSync(endpoint.socket);throw Error("endpoint already exists");}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
  const clients=new Set<TLSSocket>(),work=new Set<Promise<void>>();
  const server=createServer({ca:endpoint.ca,cert:endpoint.cert,key:endpoint.key,requestCert:true,rejectUnauthorized:true,minVersion:"TLSv1.3",handshakeTimeout:5000},socket=>{
    if(!socket.authorized||clients.size>=16){socket.destroy();return;}
    const peer=socket.getPeerCertificate().fingerprint256;
    if(!peer||!fingerprint(peer)){socket.destroy();return;}
    clients.add(socket);const controller=new AbortController();
    const timer=setTimeout(()=>{controller.abort();socket.destroy();},30_000);
    let buffer=Buffer.alloc(0),launched=false;
    socket.once("error",()=>socket.destroy());
    socket.once("close",()=>{clients.delete(socket);clearTimeout(timer);controller.abort();});
    socket.on("data",chunk=>{
      try{
        if(launched||buffer.length+chunk.length>MAX_FRAME)throw Error();
        buffer=Buffer.concat([buffer,chunk]);
        const end=buffer.indexOf(10);if(end<0)return;
        if(end!==buffer.length-1)throw Error();
        const request=parseRequest(decode(buffer.subarray(0,end)),endpoint.version);
        if(!request)throw Error();
        launched=true;
        const task=(async()=>{
          let result:Payload;
          try{result=parsePayload(await handler(peer,request,controller.signal),request.intent.action)??uncertain(request.intent);}
          catch{result=uncertain(request.intent);}
          if(!controller.signal.aborted&&!socket.destroyed)socket.end(frame({protocol,version:endpoint.version,id:request.id,result}));
        })();
        work.add(task);void task.then(()=>work.delete(task),()=>{work.delete(task);socket.destroy();});
      }catch{controller.abort();socket.destroy();}
    });
  });
  server.on("tlsClientError",()=>{});server.on("error",()=>{});
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(endpoint.socket,()=>{server.off("error",reject);resolve();});});
  try{chmodSync(endpoint.socket,0o600);socketIdentity(endpoint.socket);}
  catch(e){await new Promise<void>(r=>server.close(()=>r()));throw e;}
  let stopped:Promise<void>|undefined;
  return {async close(){
    // Stop admission and abort client requests. A bounded failed shutdown is
    // not confirmation of physical close or permission to release the authority.
    stopped??=(async()=>{
      const closed=new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
      for(const c of clients)c.destroy();
      await closed;await Promise.allSettled([...work]);
    })();
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{await Promise.race([stopped,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("operations shutdown unconfirmed")),35_000);})]);}
    finally{clearTimeout(timer);}
  }};
}
