import { isIP } from "node:net";
import type { AdminNetwork } from "../../types";
const direct=new WeakMap<Request,AdminNetwork>();
/** Only the native adapter may stamp a real direct socket; any forwarding
 * metadata disables the direct path. Never infer transport from user headers. */
export function recordAdminSocket(request:Request,ip:string|undefined,host:string|undefined,secure:boolean){
  if(ip&&host&&isIP(ip)&&!["forwarded","x-forwarded-for","x-forwarded-host","x-forwarded-proto","x-real-ip"].some(h=>request.headers.has(h)))
    direct.set(request,{clientIp:ip,host,secure});
}
export const socketFor=(request:Request)=>direct.get(request);
export function normalizedIp(ip:string){
  if(typeof ip!=="string"||ip.includes("%")||!isIP(ip))return null;
  const canonical=isIP(ip)===6?new URL("http://["+ip+"]/").hostname.slice(1,-1):ip;
  // Canonicalize IPv4-mapped IPv6 to the same admission identity.
  const m=/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(canonical);
  if(!m)return canonical;
  const a=parseInt(m[1]!,16),b=parseInt(m[2]!,16);
  return [a>>8,a&255,b>>8,b&255].join(".");
}
export function loopback(ip:string){return ip==="::1"||ip.startsWith("127.");}
