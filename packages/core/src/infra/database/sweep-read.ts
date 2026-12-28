import { types } from "node:util";
import { array, exact, expectedScope, mapSweepRows, querySweep, type SweepRequest, type SweepScope } from "./sweep-evidence";

/**
 * Approved installed transport, not a caller-supplied URL or a pool handle.
 * The owner must bind the actual dedicated connection to an independent
 * database identity, honor cancellation (discard on uncertainty), and
 * confirm physical shutdown. No default or unqualified adapter is shipped.
 * A rejected open owns disposal of any partially opened connection.
 */
export interface QualifiedSweepTransport {
  attestTarget(scope:SweepScope):unknown;
  open(scope:SweepScope,signal:AbortSignal):Promise<QualifiedSweepConnection|null>;
}
export interface QualifiedSweepConnection {
  attest():unknown;
  /** Return only the projected command, rowCount and rows; do not echo SQL or errors. */
  query(text:string,values:readonly string[],signal:AbortSignal):Promise<unknown>;
  close(discard:boolean,signal:AbortSignal):Promise<boolean>;
}
type Guard=()=>boolean;
export interface SweepReadSurface {
  checkout(request:SweepRequest,guard:Guard):Promise<object|null>;
  read(connection:object,request:SweepRequest,guard:Guard):Promise<unknown>;
  close(connection:object,guard:Guard):Promise<boolean>;
}
type Entry={conn:QualifiedSweepConnection;request:SweepRequest;deadline:number;read:boolean;began:boolean;tainted:boolean};
const budgetMs=15_000,cleanupMs=3000;
const boundaryDenied=new Error("sweep admission changed");

function knownStatementError(error:unknown):boolean{
  if(typeof error!=="object"||error===null||types.isProxy(error))return false;
  const value=Object.getOwnPropertyDescriptor(error,"code");
  if(!value||!("value" in value)||typeof value.value!=="string")return false;
  const code=value.value;
  return /^[0-9A-Z]{5}$/.test(code)&&!code.startsWith("08")&&!code.startsWith("57P")&&code!=="40003";
}
function remaining(entry:Entry,cap:number):number{
  const ms=Math.floor(entry.deadline-performance.now()-cleanupMs);
  if(ms<1)throw new Error("sweep deadline");
  return Math.min(ms,cap);
}
function response(raw:unknown,tag:string):unknown[]{
  const r=exact(raw,["command","rowCount","rows"]);
  if(!r||r.command!==tag)throw new Error("unconfirmed query");
  const rows=array(r.rows,2);
  if(!rows|| (tag==="SELECT"?r.rowCount!==rows.length:rows.length!==0))throw new Error("unconfirmed rows");
  return rows;
}

/**
 * Actual application's bounded fixed SQL surface. It has no write or generic
 * caller-query method. The transport contract is server-owned; abort signals
 * alone cannot qualify a driver that abandons a pending operation. No runtime
 * credential or fixture nonce is accepted as independent transport authority.
 */
export function createSweepReadSurface(transport:QualifiedSweepTransport):SweepReadSurface{
  const active=new Map<object,Entry>();
  const currentWitness=(entry:Entry):unknown=>{
    const target=transport.attestTarget(entry.request.scope),witness=entry.conn.attest();
    if(!expectedScope(entry.request,target)||!expectedScope(entry.request,witness))throw new Error("sweep identity");
    return witness;
  };
  const query=async(entry:Entry,text:string,tag:string,values:readonly string[],guard:Guard)=>{
    if(!guard())throw boundaryDenied;
    const signal=AbortSignal.timeout(remaining(entry,tag==="SELECT"?7000:5000));
    try{
      const raw=await entry.conn.query(text,values,signal);
      if(signal.aborted){entry.tainted=true;throw new Error("query deadline");}
      let rows:unknown[];
      try{rows=response(raw,tag);}catch(error){entry.tainted=true;throw error;}
      if(tag==="BEGIN")entry.began=true;
      if(!guard())throw boundaryDenied;
      return rows;
    }catch(error){
      // Observe authority immediately on rejection, before rollback/close can
      // hide a newer authority version or transient loss of permission.
      guard();
      if(error!==boundaryDenied&&!knownStatementError(error))entry.tainted=true;
      throw error;
    }
  };
  return Object.freeze({
    async checkout(request,guard){
      if(!guard()||!expectedScope(request,transport.attestTarget(request.scope)))return null;
      const deadline=performance.now()+budgetMs,signal=AbortSignal.timeout(5000);
      let conn:QualifiedSweepConnection|null;
      try{conn=await transport.open(request.scope,signal);}catch(error){guard();throw error;}
      if(!conn){guard();return null;}
      const handle=Object.freeze({});
      // Register before observing the post-checkout gate: the caller always
      // gets a handle to dispose even if authorization was lost during checkout.
      active.set(handle,{conn,request,deadline,read:false,began:false,tainted:signal.aborted});
      guard();
      return handle;
    },
    async read(handle,request,guard){
      const entry=active.get(handle);
      if(!entry||entry.request!==request||entry.read||entry.tainted)throw new Error("invalid sweep read");
      entry.read=true;
      currentWitness(entry);
      await query(entry,"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY","BEGIN",[],guard);
      await query(entry,"SET LOCAL search_path = pg_catalog","SET",[],guard);
      await query(entry,"SET LOCAL statement_timeout = '5000ms'","SET",[],guard);
      await query(entry,"SET LOCAL lock_timeout = '3000ms'","SET",[],guard);
      const statement=querySweep(request,currentWitness(entry));
      const rows=await query(entry,statement.text,"SELECT",statement.values,guard);
      return mapSweepRows(rows,request,currentWitness(entry));
    },
    async close(handle,guard){
      const entry=active.get(handle);
      if(!entry) return false;
      active.delete(handle);
      let rolled=!entry.began&&!entry.tainted,closed=false;
      try{
        if(entry.began&&!entry.tainted){
          const signal=AbortSignal.timeout(cleanupMs);
          try{
            response(await entry.conn.query("ROLLBACK",[],signal),"ROLLBACK");
            rolled=!signal.aborted;
          }finally{guard();}
        }
      }catch{entry.tainted=true;}
      finally{
        try{
          const signal=AbortSignal.timeout(cleanupMs);
          closed=await entry.conn.close(!rolled||entry.tainted,signal)===true&&!signal.aborted;
        }catch{closed=false;}
        finally{guard();}
      }
      return rolled&&closed&&!entry.tainted;
    }
  } satisfies SweepReadSurface);
}
