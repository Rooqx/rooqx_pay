import { types } from "node:util";

/** Copy only exact own enumerable data fields. Never invoke input getters, proxies or iterators. */
export function exact(raw: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || types.isProxy(raw)) return null;
  try {
    if (![Object.prototype, null].includes(Object.getPrototypeOf(raw))) return null;
    const descriptors = Object.getOwnPropertyDescriptors(raw);
    const actual = Reflect.ownKeys(descriptors);
    if (actual.length !== keys.length || actual.some(k => typeof k !== "string" || !keys.includes(k))) return null;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const d = descriptors[key];
      if (!d || !("value" in d) || !d.enumerable) return null;
      out[key] = d.value;
    }
    return out;
  } catch { return null; }
}

/** Safe, bounded dense array snapshot. No inherited/accessor elements or extra properties. */
export function array(raw: unknown, max: number): unknown[] | null {
  if (!raw || typeof raw !== "object" || types.isProxy(raw) || !Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) return null;
  if (raw.length > max || Reflect.ownKeys(raw).length !== raw.length + 1) return null;
  const out: unknown[] = [];
  for (let i = 0; i < raw.length; i++) {
    const d = Object.getOwnPropertyDescriptor(raw, String(i));
    if (!d || !("value" in d) || !d.enumerable) return null;
    out.push(d.value);
  }
  return out;
}
export const token = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);
export const uuidv7 = (v:unknown):v is string => typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
export const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v,-0) && v >= min && v <= max;
export const oneOf = <T extends string>(v: unknown, values: readonly T[]): v is T =>
  typeof v === "string" && values.includes(v as T);
export const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Only the PostgreSQL 16 private local transport lane was fixture-qualified.
 * A real installed independent transport witness is still required.
 */
export const SWEEP_JOB="repair:sweep" as const;
export type SweepScope=Readonly<{installationId:string;projectId:string;environment:"test";databaseName:string;schema:string;runtimeRole:string;databaseBinding:string}>;
export type SweepRequest=Readonly<{scope:SweepScope;job:typeof SWEEP_JOB;nonce:string;authorityVersion:number;policyVersion:number;restoreEpoch:number;readinessNonce:string;lineageFloorUs:string;
  mode:"repeatable-read-read-only";budgetUs:string;deadlineMonotonicUs:string}>;
const maxUs=8640000000000000000n;
export function micros(v:unknown):bigint|null{
  if(typeof v!=="string"||!/^(0|[1-9][0-9]{0,18})$/.test(v))return null;
  const n=BigInt(v);return n<=maxUs?n:null;
}
const ident=(v:unknown):v is string=>typeof v==="string"&&/^[a-z][a-z0-9_]{0,62}$/.test(v);
const scopeKeys=["installationId","projectId","environment","databaseName","schema","runtimeRole","databaseBinding"] as const;
export function sweepScope(raw:unknown):SweepScope|null{
  const r=exact(raw,scopeKeys);
  if(!r||!token(r.installationId)||!uuidv7(r.projectId)||r.environment!=="test"||
    !ident(r.databaseName)||!ident(r.schema)||["public","information_schema"].includes(r.schema)||r.schema.startsWith("pg_")||!ident(r.runtimeRole)||!token(r.databaseBinding))return null;
  return Object.freeze({installationId:r.installationId,projectId:r.projectId,environment:r.environment,databaseName:r.databaseName,schema:r.schema,runtimeRole:r.runtimeRole,databaseBinding:r.databaseBinding});
}
const requestKeys=["scope","job","nonce","authorityVersion","policyVersion","restoreEpoch","readinessNonce","lineageFloorUs","mode","budgetUs","deadlineMonotonicUs"] as const;
export function expectedScope(request:unknown,witness:unknown):SweepScope|null{
  const r=exact(request,requestKeys),s=sweepScope(r?.scope);
  const w=exact(witness,["databaseBinding","databaseName","schema","runtimeRole"]);
  if(!r||!s||!w||s.databaseBinding!==w.databaseBinding||s.databaseName!==w.databaseName||s.schema!==w.schema||s.runtimeRole!==w.runtimeRole||
    r.job!==SWEEP_JOB||r.mode!=="repeatable-read-read-only"||typeof r.nonce!=="string"||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(r.nonce)||
    !integer(r.authorityVersion,1)||!integer(r.policyVersion,1)||!integer(r.restoreEpoch,1)||!uuidv7(r.readinessNonce)||
    micros(r.lineageFloorUs)===null||r.budgetUs!=="15000000"||micros(r.deadlineMonotonicUs)===null)return null;
  return s;
}
const sql=`-- The first data statement captures the read-only repeatable-read snapshot.
-- Scope and the qualified local transport are verified within the same snapshot.
WITH identity AS MATERIALIZED (
 SELECT pg_catalog.current_database()::text AS database_name,
        SESSION_USER::text AS session_role, CURRENT_USER::text AS current_role,
        pg_catalog.current_setting('transaction_read_only')='on' AS read_only,
        pg_catalog.current_setting('transaction_isolation') AS isolation,
        (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls) AS elevated,
        EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid) AS membership,
        n.nspname::text AS schema_name,
        CASE WHEN n.oid IS NULL THEN false ELSE pg_catalog.has_schema_privilege(n.oid,'USAGE') END AS schema_usage,
        (pg_catalog.inet_server_addr() IS NULL AND pg_catalog.inet_server_port() IS NULL) AS local_transport,
        pg_catalog.current_setting('server_version_num') AS version_num,
        pg_catalog.statement_timestamp() AS sampled,
        $6::text AS request_nonce
 FROM pg_catalog.pg_roles r
 LEFT JOIN pg_catalog.pg_namespace n ON n.nspname=$5::text
 WHERE r.rolname=CURRENT_USER
), admitted AS MATERIALIZED (
 SELECT i.* FROM identity i
 WHERE i.database_name=$3::text AND i.session_role=$4::text AND i.current_role=$4::text
   AND i.read_only AND i.isolation='repeatable read' AND NOT i.elevated AND NOT i.membership
   AND i.schema_name=$5::text AND i.schema_usage AND i.local_transport
   AND i.version_num::integer >=160000 AND i.version_num::integer <170000
), sweep AS MATERIALIZED (
 SELECT j.project_id::text AS project_id, j.environment AS environment, j.job_key AS job_key,
        CASE WHEN j.started_at IS NULL THEN NULL WHEN pg_catalog.isfinite(j.started_at)
          THEN pg_catalog.trunc(EXTRACT(EPOCH FROM j.started_at)*1000000)::text ELSE 'invalid' END AS started_us,
        CASE WHEN j.last_success_at IS NULL THEN NULL WHEN pg_catalog.isfinite(j.last_success_at)
          THEN pg_catalog.trunc(EXTRACT(EPOCH FROM j.last_success_at)*1000000)::text ELSE 'invalid' END AS success_us,
        CASE WHEN j.last_error_code IS NULL THEN NULL WHEN j.last_error_code IN
          ('partial_failure','deadline','unavailable','rate_limited','review') THEN j.last_error_code ELSE 'invalid' END AS last_error
 FROM admitted a
 JOIN __SCHEMA__.job_leases j ON j.project_id=$1::uuid AND j.environment=$2::text AND j.job_key='repair:sweep'
 ORDER BY j.id LIMIT 2
)
SELECT i.database_name,i.session_role,i.current_role,i.read_only,i.isolation,i.elevated,i.membership,i.schema_name,i.schema_usage,
       i.local_transport,i.version_num,
       pg_catalog.trunc(EXTRACT(EPOCH FROM i.sampled)*1000000)::text AS sample_us,i.request_nonce,
       EXISTS (SELECT 1 FROM admitted) AS identity_admitted,
       (s.project_id IS NOT NULL) AS present,s.project_id,s.environment,s.job_key,s.started_us,s.success_us,s.last_error
FROM identity i LEFT JOIN sweep s ON true;
`;
/** No caller SQL, dynamic sort, generic table or unquoted identifier. */
export function querySweep(request:SweepRequest,witness:unknown){
  const s=expectedScope(request,witness);
  if(!s)throw new Error("invalid sweep target");
  return Object.freeze({text:sql.replace("__SCHEMA__",'"'+s.schema+'"'),
    values:Object.freeze([s.projectId,s.environment,s.databaseName,s.runtimeRole,s.schema,request.nonce])});
}
const rawKeys=["database_name","session_role","current_role","read_only","isolation","elevated","membership","schema_name","schema_usage","local_transport",
  "version_num","sample_us","request_nonce","identity_admitted","present","project_id","environment","job_key","started_us","success_us","last_error"] as const;
const common=rawKeys.slice(0,rawKeys.indexOf("present"));
const errorCode=(v:unknown)=>v===null||oneOf(v,["partial_failure","deadline","unavailable","rate_limited","review"] as const);

/** Detach exact raw fields. A missing/mismatching identity isn't genuine absence. */
export function mapSweepRows(raw:unknown,request:SweepRequest,witness:unknown):unknown{
  try {
    const s=expectedScope(request,witness),rows=array(raw,2);
    if(!s||!rows?.length)return null;
    const first=exact(rows[0],rawKeys);
    if(!first||first.identity_admitted!==true||first.request_nonce!==request.nonce||first.database_name!==s.databaseName||
      first.session_role!==s.runtimeRole||first.current_role!==s.runtimeRole||first.schema_name!==s.schema||
      first.read_only!==true||first.isolation!=="repeatable read"||first.elevated!==false||first.membership!==false||
      first.schema_usage!==true||first.local_transport!==true||typeof first.version_num!=="string"||!/^16[0-9]{4}$/.test(first.version_num)||
      micros(first.sample_us)===null)return null;
    const projected=[];
    for(const value of rows){
      const r=exact(value,rawKeys);
      if(!r||common.some(k=>r[k]!==first[k]))return null;
      if(r.present===false){
        if(rows.length!==1||[r.project_id,r.environment,r.job_key,r.started_us,r.success_us,r.last_error].some(v=>v!==null))return null;
        continue;
      }
      if(r.present!==true||r.project_id!==s.projectId||r.environment!==s.environment||r.job_key!==SWEEP_JOB||
        (r.started_us!==null&&micros(r.started_us)===null)||(r.success_us!==null&&micros(r.success_us)===null)||!errorCode(r.last_error))return null;
      projected.push(Object.freeze({projectId:r.project_id,environment:r.environment,job:r.job_key,startedUs:r.started_us,successUs:r.success_us,lastError:r.last_error}));
    }
    return Object.freeze({nonce:first.request_nonce,sampleUs:first.sample_us,
      identity:Object.freeze({databaseName:first.database_name,sessionRole:first.session_role,currentRole:first.current_role,
        readOnly:first.read_only,isolation:first.isolation,elevated:first.elevated,membership:first.membership,schema:first.schema_name,
        databaseBinding:s.databaseBinding}),
      rows:Object.freeze(projected)});
  }catch{return null;}
}
