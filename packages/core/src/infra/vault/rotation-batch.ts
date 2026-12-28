import { types } from "node:util";
import { createHash } from "node:crypto";
import { sql } from "kysely";
import type { ValidatedVaultConfig } from "../../foundation/config";
import type { DatabaseClient } from "../database/client";
import { validateDatabaseName } from "../database/migrations/lock";
import { validateInstallationRoles, type InstallationRoles } from "../database/migrations/grants";
import type { DatabaseSchema } from "../database/schema";
import { runTransaction,type DatabaseTransaction } from "../database/transaction";
import { assertUuidV7 } from "../database/uuid";
import { prepareRewrap,useSecret,type EncryptedValue,type SecretContext,type VaultAuthority } from "./cipher";
import { sameBinding,type CredentialEvidence,type MerchantBinding } from "./eligibility";
import { commitRewrap,readRewrapCandidate } from "./storage";

type Tx=DatabaseTransaction<DatabaseSchema>;
type RowOutcome="rewrapped"|"already_current"|"review_required"|"outcome_unknown";
type WorkRow=Readonly<{context:SecretContext;evidence:CredentialEvidence}>;
const purposes=["api","signing","cancellation-token","checkout-redirect"] as const;
export interface VaultRotationRequest{readonly approvalRef:string;readonly limit:number}
export type VaultRotationResult=
  | {readonly status:"unavailable";readonly reason:"invalid_request"|"installed_worker_unavailable"|"authority_unavailable"}
  | {readonly status:"denied"}
  | {readonly status:"partial";readonly rewrapped:number;readonly alreadyCurrent:number;readonly reviewRequired:number;
      readonly unknown:number;readonly unprocessed:number;readonly remaining:null;readonly complete:false}
  | {readonly status:"outcome_unknown";readonly complete:false};

/**
 * Trusted independent journal, not the payment database or in-process state.
 * Claim durably reserves this exact row/target/epoch before cryptography. An
 * existing uncertain admission must yield recovery_required, never "new".
 * Checkpoint true means independent durable acknowledgement, not a local ACK.
 */
export interface VaultRotationGrant{
  readonly permission:"vault:rewrap";
  readonly approvalRef:string;
  readonly installationId:string;
  readonly actor:string;
  readonly app:string;
  readonly scope:MerchantBinding;
  readonly databaseName:string;
  readonly schema:string;
  readonly workerRole:string;
  readonly targetVersion:number;
  readonly authorityVersion:number;
  readonly approvalVersion:number;
  readonly restoreEpoch:number;
  readonly epoch:string;
  readonly leaseId:string;
  readonly purposes:readonly SecretContext["purpose"][];
  readonly restoreReady:true;
  readonly writersFenced:true;
}
export interface VaultRotationJournal {
  claim(context:SecretContext,grant:VaultRotationGrant):Promise<"new"|"recovery_required">;
  checkpoint(context:SecretContext,grant:VaultRotationGrant,outcome:RowOutcome,receipt?:string):Promise<boolean>;
  /** Installed durable worker records exact redacted before/after envelope
   * fingerprints before the possible CAS, never plaintext or key material. */
  prepared?(context:SecretContext,grant:VaultRotationGrant,before:string,after:string):Promise<boolean>;
}
export interface ApprovedVaultBatch {
  readonly approvalRef:string;
  readonly epoch:string;
  readonly scope:MerchantBinding;
  readonly databaseName:string;
  readonly schema:string;
  readonly roles:InstallationRoles;
  readonly database:DatabaseClient<DatabaseSchema>;
  readonly config:ValidatedVaultConfig;
  readonly salt:Buffer;
  readonly targetVersion:number;
  // Independently authorized exact row inventory, never selected by CLI.
  readonly rows:readonly WorkRow[];
  readonly authority:VaultAuthority;
  readonly journal:VaultRotationJournal;
  /** Independent current, nonexpired lease/approval/master/restore grant. The
   * installed service must return null after expiry or revocation and reject
   * non-restorable version rewind; a caller-supplied Boolean is not authority.
   */
  readonly current:()=>unknown;
}
/**
 * Server installation owns the non-restorable nonce journal, admission,
 * inventory, worker login and exclusive epoch/lease fence. The fence must
 * serialize independent revocation/restore/master changes through actual
 * database COMMIT and post-read; it is not an ordinary "last read" callback.
 * A false/unknown/rejected fence is never a successful batch.
 */
export interface InstalledVaultRotation {
  withFencedBatch(request:VaultRotationRequest,work:(batch:ApprovedVaultBatch)=>Promise<void>):Promise<boolean>;
}

type BoundBatch=Omit<ApprovedVaultBatch,"current">&{readonly current:()=>boolean};
const key=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9_.:-]{1,128}$/.test(v);
export function rotationRequest(input:unknown):VaultRotationRequest{
  if(typeof input!=="object"||input===null||types.isProxy(input)||
    ![Object.prototype,null].includes(Object.getPrototypeOf(input))||Reflect.ownKeys(input).length!==2)throw Error("invalid rotation request");
  const a=Object.getOwnPropertyDescriptor(input,"approvalRef"),l=Object.getOwnPropertyDescriptor(input,"limit");
  if(!a||!l||!("value" in a)||!("value" in l)||!a.enumerable||!l.enumerable||!key(a.value)||
    typeof l.value!=="number"||!Number.isInteger(l.value)||l.value<1||l.value>25)throw Error("invalid rotation request");
  return Object.freeze({approvalRef:a.value,limit:l.value});
}
function checkCurrent(batch:BoundBatch):void{
  if(batch.current()!==true||batch.authority.masterStatus(batch.targetVersion)!=="active")throw Error("rotation authority unavailable");
}
function equalEnvelope(a:EncryptedValue,b:EncryptedValue):boolean{
  return a.keyVersion===b.keyVersion&&a.nonce.equals(b.nonce)&&a.tag.equals(b.tag)&&a.ciphertext.equals(b.ciphertext);
}
function exactRecord(raw:unknown,keys:readonly string[]):Record<string,unknown>|null{
  if(typeof raw!=="object"||raw===null||types.isProxy(raw)||![Object.prototype,null].includes(Object.getPrototypeOf(raw))||
    Reflect.ownKeys(raw).length!==keys.length)return null;
  const result:Record<string,unknown>=Object.create(null);
  for(const k of keys){
    const d=Object.getOwnPropertyDescriptor(raw,k);
    if(!d||!("value" in d)||!d.enumerable)return null;
    result[k]=d.value;
  }
  return result;
}
const version=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0;
function grantSnapshot(raw:unknown,batch:ApprovedVaultBatch,roles:InstallationRoles):VaultRotationGrant{
  const r=exactRecord(raw,["permission","approvalRef","installationId","actor","app","scope","databaseName","schema","workerRole",
    "targetVersion","authorityVersion","approvalVersion","restoreEpoch","epoch","leaseId","purposes","restoreReady","writersFenced"]);
  const binding=exactRecord(r?.scope,["projectId","environment","accountId","provider","merchantRef"]);
  if(!r||!binding||r.permission!=="vault:rewrap"||!key(r.approvalRef)||r.approvalRef!==batch.approvalRef||
    !key(r.installationId)||!key(r.actor)||!key(r.app)||!key(r.epoch)||r.epoch!==batch.epoch||!key(r.leaseId)||
    r.databaseName!==batch.databaseName||r.schema!==batch.schema||r.workerRole!==roles.credentialWorker||
    r.targetVersion!==batch.targetVersion||!version(r.targetVersion)||!version(r.authorityVersion)||!version(r.approvalVersion)||!version(r.restoreEpoch)||
    r.restoreReady!==true||r.writersFenced!==true||!Array.isArray(r.purposes)||types.isProxy(r.purposes)||
    Object.getPrototypeOf(r.purposes)!==Array.prototype||r.purposes.length<1||r.purposes.length>purposes.length||
    Reflect.ownKeys(r.purposes).length!==r.purposes.length+1||
    binding.projectId!==batch.scope.projectId||binding.accountId!==batch.scope.accountId||binding.environment!=="test"||
    binding.environment!==batch.scope.environment||binding.provider!==batch.scope.provider||binding.merchantRef!==batch.scope.merchantRef)
    throw Error("invalid grant");
  const approved:SecretContext["purpose"][]=[];
  for(let i=0;i<r.purposes.length;i++){
    const d=Object.getOwnPropertyDescriptor(r.purposes,String(i));
    if(!d||!("value" in d)||!d.enumerable||!purposes.includes(d.value)||approved.includes(d.value))throw Error("invalid purpose");
    approved.push(d.value);
  }
  return Object.freeze({permission:"vault:rewrap",approvalRef:r.approvalRef,installationId:r.installationId,actor:r.actor,app:r.app,
    scope:Object.freeze({projectId:batch.scope.projectId,accountId:batch.scope.accountId,environment:batch.scope.environment,provider:batch.scope.provider,merchantRef:batch.scope.merchantRef}),databaseName:batch.databaseName,schema:batch.schema,workerRole:roles.credentialWorker,
    targetVersion:r.targetVersion,authorityVersion:r.authorityVersion,approvalVersion:r.approvalVersion,restoreEpoch:r.restoreEpoch,
    epoch:r.epoch,leaseId:r.leaseId,purposes:Object.freeze(approved.sort()),restoreReady:true,writersFenced:true});
}
function snapshotRows(batch:ApprovedVaultBatch,request:VaultRotationRequest,grant:VaultRotationGrant,allowEmpty=false):readonly WorkRow[]{
  if(batch.approvalRef!==request.approvalRef||!key(batch.epoch)||batch.scope.environment!=="test"||
    !batch.config.enabled||batch.config.activeVersion!==batch.targetVersion||!Buffer.isBuffer(batch.salt)||batch.salt.length<16||
    !Array.isArray(batch.rows)||types.isProxy(batch.rows)||(!allowEmpty&&batch.rows.length<1)||batch.rows.length>request.limit)throw Error("invalid batch");
  assertUuidV7(batch.scope.projectId);assertUuidV7(batch.scope.accountId);
  const seen=new Set<string>(),rows:WorkRow[]=[];
  for(const item of batch.rows){
    const c=item.context,e=item.evidence;
    if(!sameBinding(c,batch.scope)||!sameBinding(e.binding,batch.scope)||
      !["stripe","paystack","flutterwave"].includes(c.provider)||c.app!==grant.app||
      !grant.purposes.includes(c.purpose)||
      !Number.isInteger(c.credentialVersion)||c.credentialVersion<1||c.credentialVersion>2147483647||
      e.purpose!==c.purpose||e.version!==c.credentialVersion||e.source!=="vault"||e.status!=="verified")throw Error("invalid row");
    const secretId=assertUuidV7(c.secretId),identity=JSON.stringify([c.purpose,c.credentialVersion]);
    if(seen.has(identity))throw Error("duplicate row");seen.add(identity);
    const context:SecretContext=Object.freeze({app:c.app,projectId:c.projectId,accountId:c.accountId,environment:c.environment,
      provider:c.provider,merchantRef:c.merchantRef,secretId,purpose:c.purpose,credentialVersion:c.credentialVersion});
    const evidence:CredentialEvidence=Object.freeze({binding:Object.freeze({projectId:c.projectId,accountId:c.accountId,
      environment:c.environment,provider:c.provider,merchantRef:c.merchantRef}),purpose:e.purpose,version:e.version,source:"vault",status:"verified"});
    rows.push(Object.freeze({context,evidence}));
  }
  return Object.freeze(rows);
}

/** Actual worker identity and negative financial grants, on the pinned transaction. */
async function roleGate(tx:Tx,batch:BoundBatch,roles:InstallationRoles):Promise<void>{
  const checked=await sql<{db:string;session_role:string;current_role:string;elevated:boolean;membership:boolean;owner_name:string;
    usage:boolean;create_schema:boolean;financial:boolean;credential_objects:boolean}>`
    SELECT current_database() AS db,SESSION_USER::text AS session_role,CURRENT_USER::text AS current_role,
      (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls) AS elevated,
      EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid) AS membership,
      o.rolname AS owner_name,pg_catalog.has_schema_privilege(n.oid,'USAGE') AS usage,
      pg_catalog.has_schema_privilege(n.oid,'CREATE') AS create_schema,
      EXISTS(SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace=n.oid AND c.relname IN
        ('payments','provider_plans','subscriptions','orders','credit_ledger_entries','entitlement_grants','purchase_receipts','refunds','billing_occurrences')
        AND (pg_catalog.has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR pg_catalog.has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))) AS financial,
      (SELECT count(*)=3 AND pg_catalog.bool_and(c.relowner=n.nspowner AND c.relkind='r' AND NOT c.relrowsecurity)
        FROM pg_catalog.pg_class c WHERE c.relnamespace=n.oid AND
          c.relname IN ('merchant_provider_accounts','credential_versions','encrypted_secrets')) AS credential_objects
    FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_namespace n ON n.nspname=${batch.schema}
    JOIN pg_catalog.pg_roles o ON o.oid=n.nspowner WHERE r.rolname=CURRENT_USER`.execute(tx.db);
  const i=checked.rows[0];
  if(checked.rows.length!==1||!i||i.db!==batch.databaseName||i.session_role!==roles.credentialWorker||
    i.current_role!==roles.credentialWorker||i.elevated!==false||i.membership!==false||i.owner_name!==roles.owner||
    i.usage!==true||i.create_schema!==false||i.financial!==false||i.credential_objects!==true)throw Error("worker role denied");
  checkCurrent(batch);
}

/** Conservative current credential lane; staged/expired/archival rewrap needs a distinct policy. */
async function currentRow(tx:Tx,batch:BoundBatch,row:WorkRow):Promise<string>{
  const c=row.context;
  const account=await tx.db.selectFrom("merchant_provider_accounts").select(sql<string>`verified_at::text`.as("exact"))
    .where("project_id","=",c.projectId).where("environment","=",c.environment).where("id","=",c.accountId)
    .where("provider","=",c.provider).where("merchant_ref","=",c.merchantRef).where("disabled_at","is",null)
    .where("verified_at","<=",sql<Date>`clock_timestamp()`).where(sql<boolean>`pg_catalog.isfinite(verified_at)`).executeTakeFirst();
  checkCurrent(batch);
  const version=await tx.db.selectFrom("credential_versions").select("version")
    .where("project_id","=",c.projectId).where("environment","=",c.environment).where("account_id","=",c.accountId)
    .where("purpose","=",c.purpose).where("version","=",c.credentialVersion).where("source","=","vault")
    .where("activated_at","<=",sql<Date>`clock_timestamp()`).where("valid_until","is",null).where("revoked_at","is",null).executeTakeFirst();
  checkCurrent(batch);
  if(!account||typeof account.exact!=="string"||!version||batch.authority.allowsSecret(c)!==true)throw Error("credential denied");
  return account.exact;
}
async function read(batch:BoundBatch,roles:InstallationRoles,row:WorkRow){
  const result=await runTransaction(batch.database,{maxRetries:0},async tx=>{
    await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.execute(tx.db);
    await sql`SET LOCAL statement_timeout = '5s'`.execute(tx.db);
    await sql`SET LOCAL lock_timeout = '3s'`.execute(tx.db);
    await roleGate(tx,batch,roles);
    const verified=await currentRow(tx,batch,row);
    const value=await readRewrapCandidate(tx,row.context,[row.evidence]);
    checkCurrent(batch);
    return {verified,value};
  });
  if(result.status!=="committed"||result.cleanupFailed)throw Error("read unconfirmed");
  checkCurrent(batch);
  return result.value;
}
/** A redacted journal fingerprint of the exact authenticated encrypted tuple. */
function envelopeFingerprint(v:EncryptedValue):string{
  return createHash("sha256").update(JSON.stringify([v.keyVersion,v.nonce.toString("hex"),v.tag.toString("hex"),v.ciphertext.toString("hex")])).digest("hex");
}
async function rewrapRow(batch:BoundBatch,roles:InstallationRoles,row:WorkRow,salt:Buffer,grant:VaultRotationGrant):Promise<{outcome:RowOutcome;receipt?:string}>{
  let mayHaveWritten=false;
  try{
    checkCurrent(batch);
    const old=await read(batch,roles,row);
    // Only the independently admitted worker uses crypto, outside database locks.
    const replacement=await prepareRewrap(batch.config,salt,row.context,old.value,batch.authority);
    checkCurrent(batch);
    if(replacement){
      if(batch.journal.prepared&&await batch.journal.prepared(row.context,grant,envelopeFingerprint(old.value),envelopeFingerprint(replacement))!==true)return {outcome:"review_required"};
      checkCurrent(batch);
      mayHaveWritten=true;
      const committed=await runTransaction(batch.database,{maxRetries:0},async tx=>{
        await sql`SET LOCAL statement_timeout = '5s'`.execute(tx.db);
        await sql`SET LOCAL lock_timeout = '3s'`.execute(tx.db);
        await roleGate(tx,batch,roles);
        if(await currentRow(tx,batch,row)!==old.verified)throw Error("changed binding");
        const changed=await commitRewrap(tx,row.context,old.value,replacement,[row.evidence],batch.authority,batch.config,salt);
        if(await currentRow(tx,batch,row)!==old.verified)throw Error("changed binding");
        checkCurrent(batch);
        return changed;
      });
      if(committed.status==="outcome_unknown"||committed.status==="committed"&&committed.cleanupFailed)return {outcome:"outcome_unknown"};
      if(committed.status!=="committed"||!committed.value)return {outcome:"review_required"};
    }
    // Journal even a verified no-op before the final read: a lost checkpoint
    // must be recoverable without invoking encryption again.
    if(!replacement&&batch.journal.prepared&&await batch.journal.prepared(row.context,grant,envelopeFingerprint(old.value),envelopeFingerprint(old.value))!==true)return {outcome:"review_required"};
    const after=await read(batch,roles,row);
    if(after.verified!==old.verified||!equalEnvelope(after.value,replacement??old.value)||
      after.value.keyVersion!==batch.targetVersion)return {outcome:"review_required"};
    useSecret(batch.config,salt,row.context,after.value,batch.authority,()=>{});
    checkCurrent(batch);
    return {outcome:replacement?"rewrapped":"already_current",receipt:envelopeFingerprint(after.value)};
  }catch{return {outcome:mayHaveWritten?"outcome_unknown":"review_required"};}
}

/**
 * Bounded execution of an explicit approved inventory; no coverage or master
 * retirement claim. Each row requires a new durable journal admission and a
 * confirmed checkpoint. Prior ambiguous admissions are left for independent
 * reconciliation rather than re-encrypted. No default worker service exists.
 */
export async function rotateVaultBatch(request:VaultRotationRequest,installed:InstalledVaultRotation):Promise<VaultRotationResult>{
  let invocations=0,mayHaveAdmitted=false,result:VaultRotationResult|undefined;
  try{
    const acknowledged=await installed.withFencedBatch(request,async offered=>{
      if(++invocations!==1)throw Error("duplicate fence invocation");
      const roles=validateInstallationRoles(offered.roles);
      const grant=grantSnapshot(offered.current(),offered,roles);
      if(validateDatabaseName(offered.databaseName)!==offered.databaseName||offered.database.schema!==offered.schema)throw Error("worker target");
      const rows=snapshotRows(offered,request,grant),salt=Buffer.from(offered.salt);
      const deadline=performance.now()+30_000;
      const initial=Object.freeze({approvalRef:offered.approvalRef,epoch:offered.epoch,
        scope:Object.freeze({projectId:offered.scope.projectId,accountId:offered.scope.accountId,environment:offered.scope.environment,
          provider:offered.scope.provider,merchantRef:offered.scope.merchantRef}),
        databaseName:offered.databaseName,schema:offered.schema,roles,database:offered.database,config:offered.config,
        targetVersion:offered.targetVersion,authority:offered.authority,journal:offered.journal});
      const originalCurrent=offered.current,claim=offered.journal.claim,checkpoint=offered.journal.checkpoint,prepared=offered.journal.prepared,
        status=offered.authority.masterStatus,allow=offered.authority.allowsSecret,nonce=offered.authority.reserveNonce;
      const batch:BoundBatch=Object.freeze({...initial,rows,salt,current:()=>{
        // Observe changes even if a mutable host object is accidentally reused.
        return performance.now()<deadline&&offered.approvalRef===initial.approvalRef&&offered.epoch===initial.epoch&&sameBinding(offered.scope,initial.scope)&&
          offered.databaseName===initial.databaseName&&offered.schema===initial.schema&&offered.database===initial.database&&
          offered.config===initial.config&&offered.targetVersion===initial.targetVersion&&offered.authority===initial.authority&&
          offered.journal===initial.journal&&offered.journal.claim===claim&&offered.journal.checkpoint===checkpoint&&offered.journal.prepared===prepared&&
          offered.authority.masterStatus===status&&offered.authority.allowsSecret===allow&&offered.authority.reserveNonce===nonce&&
          offered.current===originalCurrent&&JSON.stringify(grantSnapshot(offered.current(),offered,roles))===JSON.stringify(grant);
      }});
      let rewrapped=0,alreadyCurrent=0,reviewRequired=0,unknown=0,processed=0;
      try{
        // Prove the actual credential-worker login before any journal admission.
        try{
          const preflight=await runTransaction(batch.database,{maxRetries:0},async tx=>{
            await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.execute(tx.db);
            await sql`SET LOCAL statement_timeout = '5s'`.execute(tx.db);
            await roleGate(tx,batch,roles);
            return true;
          });
          if(preflight.status!=="committed"||preflight.cleanupFailed||preflight.value!==true){result={status:"denied"};return;}
        }catch{result={status:"denied"};return;}
        for(const row of rows){
          checkCurrent(batch);
          // The independent reservation may commit even if its ACK is lost.
          mayHaveAdmitted=true;
          const admission=await batch.journal.claim(row.context,grant);
          checkCurrent(batch);
          if(admission!=="new"){reviewRequired++;processed++;break;}
          const {outcome,receipt:envelopeReceipt}=await rewrapRow(batch,roles,row,salt,grant);
          let receipt=false;
          try{
            checkCurrent(batch);
            receipt=await batch.journal.checkpoint(row.context,grant,outcome,envelopeReceipt)===true;
            checkCurrent(batch);
          }catch{receipt=false;}
          processed++;
          if(!receipt||outcome==="outcome_unknown"){unknown++;break;}
          if(outcome==="rewrapped")rewrapped++;
          else if(outcome==="already_current")alreadyCurrent++;
          else{reviewRequired++;break;}
        }
        result={status:"partial",rewrapped,alreadyCurrent,reviewRequired,unknown,unprocessed:rows.length-processed,remaining:null,complete:false};
      }finally{salt.fill(0);}
    });
    if(acknowledged!==true||invocations!==1||!result)return mayHaveAdmitted||invocations>1?{status:"outcome_unknown",complete:false}:{status:"unavailable",reason:"authority_unavailable"};
    return result;
  }catch{return mayHaveAdmitted||invocations>1?{status:"outcome_unknown",complete:false}:{status:"denied"};}
}


/** Fresh authenticated observation of the exact approved current-purpose scope.
 * The immutable schema permits only one current secret per account/purpose.
 * Never expand that lane to staged, retiring, or other accounts to fit a page.
 * Returned fingerprints are internal journal material, not wire output. */
export async function observeVaultInventory(offered:ApprovedVaultBatch,grant:VaultRotationGrant,
  identity:(c:SecretContext)=>string,requireFull:boolean):Promise<ReadonlyMap<string,{version:number;receipt:string}>|null>{
  try{
    const roles=validateInstallationRoles(offered.roles);
    const canonical=grantSnapshot(grant,offered,roles);
    const same=()=>JSON.stringify(grantSnapshot(offered.current(),offered,roles))===JSON.stringify(canonical);
    if(!same()||validateDatabaseName(offered.databaseName)!==offered.databaseName||offered.database.schema!==offered.schema)return null;
    const rows=snapshotRows(offered,{approvalRef:grant.approvalRef,limit:25},canonical,true);
    if(rows.length>canonical.purposes.length||new Set(rows.map(r=>r.context.purpose)).size!==rows.length)return null;
    const batch:BoundBatch={...offered,rows,current:same};
    const checked=await runTransaction(batch.database,{maxRetries:0},async tx=>{
      await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.execute(tx.db);
      await sql`SET LOCAL statement_timeout = '5s'`.execute(tx.db);
      await sql`SET LOCAL lock_timeout = '3s'`.execute(tx.db);
      await roleGate(tx,batch,roles);
      const account=await tx.db.selectFrom("merchant_provider_accounts").select("id")
        .where("project_id","=",canonical.scope.projectId).where("environment","=",canonical.scope.environment)
        .where("id","=",canonical.scope.accountId).where("provider","=",canonical.scope.provider)
        .where("merchant_ref","=",canonical.scope.merchantRef).where("disabled_at","is",null)
        .where("verified_at","<=",sql<Date>`clock_timestamp()`).where(sql<boolean>`pg_catalog.isfinite(verified_at)`).executeTakeFirst();
      checkCurrent(batch);
      if(!account)return null;
      if(requireFull){
        const actual=await tx.db.selectFrom("encrypted_secrets").select(["secret_ref","purpose","version"])
          .where("project_id","=",canonical.scope.projectId).where("environment","=",canonical.scope.environment)
          .where("account_id","=",canonical.scope.accountId).where("purpose","in",[...canonical.purposes])
          .where("state","=","current").where("revoked_at","is",null).where("valid_until","is",null).limit(26).execute();
        if(actual.length!==rows.length||actual.some(a=>!rows.some(r=>r.context.secretId===a.secret_ref&&r.context.purpose===a.purpose&&r.context.credentialVersion===a.version)))return null;
      }
      const values=new Map<string,{version:number;receipt:string}>();
      for(const row of rows){
        await currentRow(tx,batch,row);
        const current=await readRewrapCandidate(tx,row.context,[row.evidence]);
        useSecret(batch.config,batch.salt,row.context,current,batch.authority,()=>{});
        checkCurrent(batch);
        const id=identity(row.context);
        if(values.has(id))return null;
        values.set(id,{version:current.keyVersion,receipt:envelopeFingerprint(current)});
      }
      return values;
    });
    checkCurrent(batch);
    return checked.status==="committed"&&!checked.cleanupFailed?checked.value:null;
  }catch{return null;}
}
