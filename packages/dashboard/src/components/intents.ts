
import type { WriteAction, Failure, WriteResult } from "./api";

/** Generate canonical RFC 9562 UUIDv7 from browser CSPRNG; no server/runtime import. */
export function uuidV7(now=Date.now()):string {
  if(!Number.isSafeInteger(now)||now<0||now>0xffffffffffff)throw new Error("Invalid clock");
  const bytes=crypto.getRandomValues(new Uint8Array(16));
  let t=BigInt(now);
  for(let i=5;i>=0;i--){bytes[i]=Number(t&255n);t>>=8n;}
  bytes[6]=(bytes[6]!&15)|112;bytes[8]=(bytes[8]!&63)|128;
  const h=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
  return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20);
}
export type IntentStatus="prepared"|"sending"|"recorded"|"unknown"|"rejected";
export interface IntentEntry {readonly commandId:string;state:IntentStatus}
export type Prepared = {key:string;entry:IntentEntry};
const canonical=(action:WriteAction,values:Record<string,unknown>)=>JSON.stringify([action,Object.entries(values).sort(([a],[b])=>a.localeCompare(b))]);
/** One bounded in-memory book per host actor revision. Only hashed intent keys and
 * non-bearer command IDs survive navigation; never persist inputs, proof or result.
 * Identical intent reuses its ID, including after an ambiguous abort. */
export class IntentBook {
  readonly #entries=new Map<string,IntentEntry>();
  async prepare(action:WriteAction,values:Record<string,unknown>):Promise<Prepared> {
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(canonical(action,values)));
    const key=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,"0")).join("");
    let entry=this.#entries.get(key);
    if(!entry){
      // Never evict unresolved commands and silently generate new money identities.
      if(this.#entries.size>=200)throw new Error("Intent limit reached");
      entry={commandId:uuidV7(),state:"prepared"};this.#entries.set(key,entry);
    }
    return {key,entry};
  }
  begin(p:Prepared):boolean {
    if(this.#entries.get(p.key)!==p.entry||p.entry.state==="sending")return false;
    p.entry.state="sending";return true;
  }
  finish(p:Prepared,result:WriteResult|Failure):void {
    if(this.#entries.get(p.key)!==p.entry)return;
    p.entry.state=typeof result!=="string"?"recorded":
      ["unknown","network","malformed","denied"].includes(result)?"unknown":"rejected";
  }
  /** A deliberate re-review of a changed intent is the only new command.
   * On unmount/host actor change, drop memory rather than leaking another actor's state. */
  clear():void {this.#entries.clear();}
}
