import crypto from "node:crypto";
import {array,exact,integer,micros,oneOf,same,sweepScope as scope,token,uuidv7,SWEEP_JOB,
  type SweepScope as Scope,type SweepRequest as Request} from "../../infra/database/sweep-evidence";
import type { SweepReadSurface } from "../../infra/database/sweep-read";

/** One server-only local observation, NOT scheduler or installation health. */
export const SWEEP_PERMISSION="diagnostics:read-sweep" as const;
const OBSERVATION_AGE_US=60_000_000n;
const BUDGET_US=15_000_000n;
// The independently installed clock declares qualification; tolerate at most 1ms wall/monotonic delta divergence.
const CLOCK_DELTA_US=1000n;
type Authority=Readonly<{scope:Scope;actor:string;permission:typeof SWEEP_PERMISSION;authorityVersion:number;policyVersion:number;
  restoreEpoch:number;readinessNonce:string;lineageFloorUs:string;expiresUs:string;expectedIntervalMs:number}>;
type Clock=Readonly<{utc:bigint;monotonic:bigint}>;
export interface InstalledSweepAuthority {
  /** Both snapshots are trusted server seams, independent of response rows and caller data. */
  current():unknown;
  lineage():unknown;
  clock():unknown;
}
type Reason="recent_committed_success"|"previous_error"|"no_success"|"stale_success"|"stale_observation"|"lineage_unverified"|"unverified"|"conflict"|"clock_unavailable"|"timeout"|"read_failed"|"cleanup_failed";
type Check=Readonly<{check:"last_successful_run";status:"pass"|"fail"|"unavailable";reason:Reason}>;
const denied=Object.freeze({status:"denied"} as const);
export type SweepDiagnosticResult=Check|typeof denied;
type Result=SweepDiagnosticResult;
const result=(status:Check["status"],reason:Reason):Check=>Object.freeze({check:"last_successful_run",status,reason});
const unavailable=(reason:Reason)=>result("unavailable",reason);
const authorityKeys=["scope","actor","permission","authorityVersion","policyVersion","restoreEpoch","readinessNonce","lineageFloorUs","expiresUs","expectedIntervalMs"] as const;
function authority(raw:unknown):Authority|null{
  const r=exact(raw,authorityKeys);
  if(!r)return null;const s=scope(r.scope);
  if(!s||!token(r.actor)||r.permission!==SWEEP_PERMISSION||!integer(r.authorityVersion,1)||!integer(r.policyVersion,1)||!integer(r.restoreEpoch,1)||
    !uuidv7(r.readinessNonce)||typeof r.lineageFloorUs!=="string"||micros(r.lineageFloorUs)===null||typeof r.expiresUs!=="string"||micros(r.expiresUs)===null||!integer(r.expectedIntervalMs,1,86400000))return null;
  return Object.freeze({scope:s,actor:r.actor,permission:r.permission,authorityVersion:r.authorityVersion,policyVersion:r.policyVersion,restoreEpoch:r.restoreEpoch,
    readinessNonce:r.readinessNonce,lineageFloorUs:r.lineageFloorUs,expiresUs:r.expiresUs,expectedIntervalMs:r.expectedIntervalMs});
}
type Observation=Readonly<{sample:bigint;start:bigint|null;success:bigint|null;error:boolean;present:boolean}>;
type Decode=Observation|Check;
function decode(raw:unknown,request:Request):Decode{
  const r=exact(raw,["nonce","identity","sampleUs","rows"]);
  if(!r||r.nonce!==request.nonce)return unavailable("unverified");
  const i=exact(r.identity,["databaseName","sessionRole","currentRole","readOnly","isolation","elevated","membership","schema","databaseBinding"]);
  const s=request.scope;
  if(!i||i.databaseName!==s.databaseName||i.sessionRole!==s.runtimeRole||i.currentRole!==s.runtimeRole||i.schema!==s.schema||i.databaseBinding!==s.databaseBinding||
    i.readOnly!==true||i.isolation!=="repeatable read"||i.elevated!==false||i.membership!==false)return unavailable("unverified");
  const sample=micros(r.sampleUs),rows=array(r.rows,2);
  if(sample===null||!rows)return unavailable("unverified");
  if(rows.length>1)return unavailable("conflict");
  if(!rows.length)return Object.freeze({sample,start:null,success:null,error:false,present:false});
  const row=exact(rows[0],["projectId","environment","job","startedUs","successUs","lastError"]);
  if(!row||row.projectId!==s.projectId||row.environment!==s.environment||row.job!==SWEEP_JOB)return unavailable("unverified");
  const start=micros(row.startedUs),success=micros(row.successUs);
  if((row.startedUs!==null&&start===null)||(row.successUs!==null&&success===null)||
    (start!==null&&start>sample)||(success!==null&&success>sample)||
    !(row.lastError===null||oneOf(row.lastError,["partial_failure","deadline","unavailable","rate_limited","review"] as const)))return unavailable("unverified");
  // A newer start after a previous success is legitimate. Neither a start nor a caller-supplied success flag proves a finish.
  return Object.freeze({sample,start,success,error:row.lastError!==null,present:true});
}
function projection(o:Observation,readStart:Clock,readEnd:Clock,now:Clock,a:Authority):Check{
  if(o.sample>readEnd.utc||o.sample>now.utc)return unavailable("unverified");
  if(now.utc-o.sample>OBSERVATION_AGE_US)return unavailable("stale_observation");
  if(o.sample<readStart.utc)return unavailable("unverified"); // Reject cached sample or unqualified clock relationship.
  if(o.sample<=micros(a.lineageFloorUs)!)return unavailable("lineage_unverified");
  if(!o.present)return unavailable("no_success");
  // A restored job row has no epoch on it. A fresh sample alone cannot qualify an old success.
  if(o.success!==null&&o.success<=micros(a.lineageFloorUs)!)return unavailable("lineage_unverified");
  if(o.error)return result("fail","previous_error");
  if(o.success===null)return unavailable("no_success");
  if(now.utc-o.success>BigInt(a.expectedIntervalMs)*1000n)return result("fail","stale_success");
  return result("pass","recent_committed_success");
}
type Gate=Readonly<{a:Authority;clock:Clock}>;

/** Authority is pinned by trusted construction; no request-selected target, role, DB, clock, permission or provider. */
export class SweepDiagnostics {
  readonly #host:InstalledSweepAuthority;
  readonly #surface:SweepReadSurface;
  readonly #fixed:Scope|null;
  #versions=[0,0,0];
  #lastClock:Clock|null=null;
  #clockFault=false;
  constructor(host:InstalledSweepAuthority,surface:SweepReadSurface){
    this.#host=host;this.#surface=surface;
    try{
      const a=authority(host.current());
      this.#fixed=a?.scope??null;
      if(a)this.#versions=[a.authorityVersion,a.policyVersion,a.restoreEpoch];
    }catch{this.#fixed=null;}
  }
  #current():Authority|null{
    try{
      const raw=exact(this.#host.current(),authorityKeys),s=scope(raw?.scope);
      if(!raw||!s||!this.#fixed||!same(s,this.#fixed))return null;
      const versions=[raw.authorityVersion,raw.policyVersion,raw.restoreEpoch];
      if(!versions.every((v):v is number=>integer(v,1)))return null;
      // Pin each observed scoped version even if another version rewinds or the grant is revoked.
      const rollback=versions.some((v,i)=>v<this.#versions[i]!);
      this.#versions=versions.map((v,i)=>Math.max(v,this.#versions[i]!));
      if(rollback)return null;
      const a=authority(raw);
      if(!a)return null;
      const l=exact(this.#host.lineage(),["installationId","projectId","environment","restoreEpoch","readinessNonce","lineageFloorUs","databaseBinding","writersFenced","ready"]);
      return l&&l.installationId===a.scope.installationId&&l.projectId===a.scope.projectId&&l.environment===a.scope.environment&&l.restoreEpoch===a.restoreEpoch&&
        l.readinessNonce===a.readinessNonce&&l.lineageFloorUs===a.lineageFloorUs&&l.databaseBinding===a.scope.databaseBinding&&l.writersFenced===true&&l.ready===true?a:null;
    }catch{return null;}
  }
  #clock():Clock|null{
    if(this.#clockFault)return null;
    try{
      const c=exact(this.#host.clock(),["qualified","utcUs","monotonicUs"]);
      const utc=micros(c?.utcUs),monotonic=micros(c?.monotonicUs);
      if(!c||c.qualified!==true||utc===null||monotonic===null){this.#clockFault=true;return null;}
      if(this.#lastClock){
        const du=utc-this.#lastClock.utc,dm=monotonic-this.#lastClock.monotonic,d=du-dm;
        if(du<0n||dm<0n||d>CLOCK_DELTA_US||d< -CLOCK_DELTA_US){this.#clockFault=true;return null;}
      }
      return this.#lastClock=Object.freeze({utc,monotonic});
    }catch{this.#clockFault=true;return null;}
  }
  #gate(initial?:Gate):Gate|Result{
    const a=this.#current();
    if(!a||(initial&&!same(a,initial.a)))return denied;
    const clock=this.#clock();
    if(!clock)return unavailable("clock_unavailable");
    if(clock.utc>=micros(a.expiresUs)!)return denied;
    if(clock.utc<=micros(a.lineageFloorUs)!)return unavailable("lineage_unverified");
    if(initial&&clock.monotonic-initial.clock.monotonic>=BUDGET_US)return unavailable("timeout");
    return Object.freeze({a,clock});
  }
  async inspect(input?:unknown):Promise<Result>{
    if(input!==undefined)return denied;
    const first=this.#gate();if(!("a" in first))return first;
    // Fresh CSPRNG correlation across calls and instances; not authentication of the adapter.
    let nonce:string;
    try{
      nonce=crypto.randomUUID({disableEntropyCache:true});
      if(typeof nonce!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(nonce))return unavailable("unverified");
    }catch{return unavailable("unverified");}
    const a=first.a;
    const request:Request=Object.freeze({scope:a.scope,job:SWEEP_JOB,nonce,authorityVersion:a.authorityVersion,
      policyVersion:a.policyVersion,restoreEpoch:a.restoreEpoch,readinessNonce:a.readinessNonce,lineageFloorUs:a.lineageFloorUs,mode:"repeatable-read-read-only",budgetUs:BUDGET_US.toString(),deadlineMonotonicUs:(first.clock.monotonic+BUDGET_US).toString()});
    let connection:object|null=null, observed:Decode|null=null, readStart:Clock|null=null,readEnd:Clock|null=null;
    let failure:Result|null=null,clean=false;
    const admit=():boolean=>{
      const current=this.#gate(first);
      if(!("a" in current)){
        if(!failure||current.status==="denied")failure=current;
        return false;
      }
      return failure===null;
    };
    try{
      connection=await this.#surface.checkout(request,admit);
      const beforeRead=this.#gate(first);
      if(!("a" in beforeRead)){if(!failure||beforeRead.status==="denied")failure=beforeRead;}
      else if(failure){ /* A lost gate cannot become valid again. */ }
      else if(!connection||typeof connection!=="object")failure=unavailable("read_failed");
      else{
        readStart=beforeRead.clock;
        const raw=await this.#surface.read(connection,request,admit);
        const afterRead=this.#gate(first);
        if(!("a" in afterRead)){if(!failure||afterRead.status==="denied")failure=afterRead;}
        else{
          readEnd=afterRead.clock;
          // Detach exact primitive snapshots before yielding for cleanup.
          observed=decode(raw,request);
        }
      }
    }catch{
      // Rejection is an await boundary too. Observe current authority before cleanup can restore it.
      const rejected=this.#gate(first);
      if(!failure||!("a" in rejected)&&rejected.status==="denied")failure="a" in rejected?unavailable("read_failed"):rejected;
    }
    finally{
      if(connection&&typeof connection==="object"){
        try{clean=(await this.#surface.close(connection,admit))===true;}catch{clean=false;}
      }
    }
    // Even failure and cleanup branches recheck authority. No row existence is revealed on denial.
    const final=this.#gate(first);
    const sticky=failure as Result|null;
    if(sticky?.status==="denied"||("status" in final&&final.status==="denied"))return denied;
    if(!("a" in final))return final;
    if(connection&&!clean)return unavailable("cleanup_failed");
    if(sticky)return sticky;
    if(!observed||!readStart||!readEnd)return unavailable("read_failed");
    if("check" in observed)return observed;
    return projection(observed,readStart,readEnd,final.clock,a);
  }
}
