import { createServer,connect,type TLSSocket } from "node:tls";
import { lstatSync,realpathSync,chmodSync,chownSync } from "node:fs";
import { dirname,isAbsolute,resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { protocol,parseRequest,parseIntent,parsePayload,parseResponse,MAX_FRAME,MAX_CHECKOUT_FRAME,type Intent,type Request,type Payload,type LegacyIntent,type LegacyPayload } from "../../infra/database/operations-protocol";

export interface LocalTlsIdentity {readonly ca:Buffer;readonly cert:Buffer;readonly key:Buffer}
export interface OperationsEndpoint extends LocalTlsIdentity {readonly socket:string;readonly version:string}
export interface OperationsClientEndpoint extends OperationsEndpoint {readonly serverPin:string}
export type TransportHandler=(peerFingerprint:string,request:Request,signal:AbortSignal)=>Promise<Payload>;
const name="rqxp-operations.local";
const fingerprint=(s:string)=>/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(s);
/** Separate checkout-only endpoint, owned by an installation principal and
 * accessible through one provisioned runtime group. Other operations retain
 * the original 0700/0600 boundary. */
export type CheckoutSocketAccess=Readonly<{ownerUid:number;runtimeUid:number;groupId:number}>;
function directory(path:string,access?:CheckoutSocketAccess):void{
  if(!isAbsolute(path)||resolve(path)!==path||Buffer.byteLength(path)>100)throw Error("invalid local socket");
  const dir=dirname(path),s=lstatSync(dir);
  if(!s.isDirectory()||realpathSync(dir)!==dir)throw Error("unsafe local socket directory");
  if(access){
    if(!Number.isSafeInteger(access.ownerUid)||!Number.isSafeInteger(access.runtimeUid)||!Number.isSafeInteger(access.groupId)||access.ownerUid<=0||access.runtimeUid<=0||access.groupId<0||access.ownerUid===access.runtimeUid||s.uid!==access.ownerUid||s.gid!==access.groupId||(s.mode&0o777)!==0o750)throw Error("unsafe checkout owner directory");
  }else if((s.mode&0o077)!==0)throw Error("unsafe local socket directory");
}
function socketIdentity(path:string,access?:CheckoutSocketAccess):void{
  directory(path,access);const s=lstatSync(path),d=lstatSync(dirname(path));
  if(!s.isSocket()||s.uid!==d.uid||realpathSync(path)!==path)throw Error("unsafe endpoint");
  if(access){
    if(s.gid!==access.groupId||(s.mode&0o777)!==0o660)throw Error("unsafe checkout endpoint");
  }else if((s.mode&0o077)!==0)throw Error("unsafe endpoint");
}
function decode(bytes:Buffer):unknown{
  const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  const parsed:unknown=JSON.parse(text);
  // Canonical framing rejects duplicate property names, trailing values and alternate encodings.
  if(JSON.stringify(parsed)!==text)throw Error("noncanonical frame");
  return parsed;
}
function frame(value:unknown,limit=MAX_FRAME):Buffer{
  const bytes=Buffer.from(JSON.stringify(value)+"\n");
  if(bytes.length>limit)throw Error("frame too large");return bytes;
}
const mutating=(i:Intent)=>i.action==="plan.apply"||i.action==="plan.recover"||i.action==="vault.rotate"||i.action==="webhook.test"||i.action==="checkout.start"||i.action==="checkout.reconcile"||i.action==="checkout.webhook";
const uncertain=(i:Intent):Payload=>({status:mutating(i)?"outcome_unknown":"unavailable"});

/** One mTLS connection per request; private Unix endpoint only. No HTTP/URL fallback. */
async function callTransport(endpoint:OperationsClientEndpoint,intent:Intent,signal:AbortSignal,access?:CheckoutSocketAccess):Promise<Payload>{
  const trace=(phase:string)=>{if(access)process.stderr.write("installed checkout transport phase="+phase+"\n");};
  const valid=parseIntent(intent);
  if(!valid||!fingerprint(endpoint.serverPin)||signal.aborted||!!access!==valid.action.startsWith("checkout.")||access&&process.getuid?.()!==access.runtimeUid){trace("admission");return {status:"unavailable"};}
  try{socketIdentity(endpoint.socket,access);}catch{trace("socket-identity");return {status:"unavailable"};}
  const limit=access?MAX_CHECKOUT_FRAME:MAX_FRAME;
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
          socketIdentity(endpoint.socket,access);
          if(!socket!.authorized||socket!.getPeerCertificate().fingerprint256!==endpoint.serverPin||signal.aborted)throw Error();
          sent=true;socket!.write(frame(request,limit));
        }catch{trace("peer-verification");socket!.destroy();}
      });
      socket.on("data",chunk=>{
        try{
          if(closing||buffer.length+chunk.length>limit)throw Error();
          buffer=Buffer.concat([buffer,chunk]);
          const end=buffer.indexOf(10);if(end<0)return;
          if(end!==buffer.length-1)throw Error();
          const observed=parseResponse(decode(buffer.subarray(0,end)),request);
          if(!observed)throw Error();
          result=observed;closing=true;
          // Do not report a response until the authenticated connection terminates.
          socket!.end();
        }catch{trace("response-validation");result=undefined;socket!.destroy();}
      });
      socket.once("error",()=>{trace("tls-error");result=undefined;socket!.destroy();});
      socket.once("close",hadError=>{if(hadError||!result||signal.aborted||aborted)trace(sent?"closed-after-send":"closed-before-send");finish(!hadError&&result&&!signal.aborted&&!aborted?result:sent?uncertain(valid):{status:"unavailable"});});
      if(signal.aborted)abort();
    }catch{socket?.destroy();if(!socket)finish({status:"unavailable"});}
  });
}

/** Existing public operations client never accepts checkout transport policy. */
export function callInstalledOperations(endpoint:OperationsClientEndpoint,intent:LegacyIntent,signal:AbortSignal):Promise<LegacyPayload>{
  return callTransport(endpoint,intent,signal);
}
/** Internal SDK-only connector. The caller must be the fixed manifest loader;
 * not re-exported through the public operations package. */
export function callInstalledCheckout(endpoint:OperationsClientEndpoint,intent:Intent,signal:AbortSignal,access:CheckoutSocketAccess):Promise<Payload>{
  return callTransport(endpoint,intent,signal,access);
}

/** Host startup on a pre-existing private directory. No unlink/overwrite of existing paths. */
export async function startOperationsTransport(endpoint:OperationsEndpoint,handler:TransportHandler,access?:CheckoutSocketAccess):Promise<{close():Promise<void>}>{
  directory(endpoint.socket,access);
  if(lstatSync(dirname(endpoint.socket)).uid!==process.getuid?.())throw Error("host does not own socket directory");
  try{lstatSync(endpoint.socket);throw Error("endpoint already exists");}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
  const limit=access?MAX_CHECKOUT_FRAME:MAX_FRAME;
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
        if(launched||buffer.length+chunk.length>limit)throw Error();
        buffer=Buffer.concat([buffer,chunk]);
        const end=buffer.indexOf(10);if(end<0)return;
        if(end!==buffer.length-1)throw Error();
        const request=parseRequest(decode(buffer.subarray(0,end)),endpoint.version);
        if(!request||!!access!==request.intent.action.startsWith("checkout."))throw Error();
        launched=true;
        const task=(async()=>{
          let result:Payload;
          try{result=parsePayload(await handler(peer,request,controller.signal),request.intent.action)??uncertain(request.intent);}
          catch{result=uncertain(request.intent);}
          if(!controller.signal.aborted&&!socket.destroyed)socket.end(frame({protocol,version:endpoint.version,id:request.id,result},limit));
        })();
        work.add(task);void task.then(()=>work.delete(task),()=>{work.delete(task);socket.destroy();});
      }catch{controller.abort();socket.destroy();}
    });
  });
  server.on("tlsClientError",()=>{});server.on("error",()=>{});
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(endpoint.socket,()=>{server.off("error",reject);resolve();});});
  try{if(access)chownSync(endpoint.socket,access.ownerUid,access.groupId);chmodSync(endpoint.socket,access?0o660:0o600);socketIdentity(endpoint.socket,access);}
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
