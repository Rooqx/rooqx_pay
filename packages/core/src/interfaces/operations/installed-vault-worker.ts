import { createDatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { parseEncryptionKeys } from "../../foundation/config";
import type { VaultAuthority } from "../../infra/vault/cipher";
import { validateOperation,type InstallationTarget } from "./target";
import { createHash,randomUUID } from "node:crypto";
import { observeVaultInventory,type ApprovedVaultBatch,type VaultRotationGrant,type InstalledVaultRotation } from "../../infra/vault/rotation-batch";
import { record } from "../../infra/database/operations-protocol";
import type { OperationsAuthorityStore,OperatorGrant } from "../../infra/database/operations-authority";
import type { SecretContext } from "../../infra/vault/cipher";
import { sameBinding } from "../../infra/vault/eligibility";
import { grantScope } from "./installed-plan-resolver";
import { rotateInstalledVault } from "./vault-rotation";
import { nextVaultPage,supportsCurrentVaultInventory } from "./vault-resume";
import type { Payload } from "../../infra/database/operations-protocol";
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
type WorkerMaterial=Omit<ApprovedVaultBatch,"current"|"journal"|"approvalRef"|"epoch">;
/** Owner-configured dedicated worker, protected keys and exact inventory loader.
 * The independent control record approves its target/rows. The worker itself
 * does not mint grants, nonces or journal completions. */
export interface InstalledWorkerSource {
  checkKeyring?(grant:OperatorGrant,signal:AbortSignal):Promise<"pass"|"fail"|"unavailable">;
  resolve(grant:OperatorGrant,approvalRef:string):Promise<WorkerMaterial|null>;
}
function logicalRowKey(c:SecretContext):string{
  return digest([c.app,c.projectId,c.environment,c.accountId,c.provider,c.merchantRef,c.secretId,c.purpose,c.credentialVersion]);
}
function rowKey(c:SecretContext,targetVersion:number):string{
  return digest([c.app,c.projectId,c.environment,c.accountId,c.provider,c.merchantRef,c.secretId,c.purpose,c.credentialVersion,targetVersion]);
}
export async function rotateWithJournal(store:OperationsAuthorityStore,g:OperatorGrant,request:{approvalRef:string;limit:number},
  source:InstalledWorkerSource|undefined,signal:AbortSignal):Promise<Payload>{
  if(!source)return {status:"unavailable"};
  if(!Number.isInteger(request.limit)||request.limit<1||request.limit>25)return {status:"denied"};
  const result=await store.fence(g,"vault:rotate",async()=>{
    const raw=record(store.approval(g,"vault:rotate","vault.rotate",request.approvalRef));
    if(!raw||signal.aborted||!Array.isArray(raw.inventory)||raw.inventory.length>10000||
      !raw.inventory.every(x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x))||
      new Set(raw.inventory).size!==raw.inventory.length||typeof raw.epoch!=="string"||typeof raw.leaseId!=="string"||
      typeof raw.approvalVersion!=="number"||!Number.isSafeInteger(raw.approvalVersion)||typeof raw.app!=="string"||
      raw.restoreReady!==true||raw.writersFenced!==true||raw.restoreEpoch!==g.restoreEpoch||typeof raw.expiresAtMs!=="number"||raw.expiresAtMs<=Date.now()||
      !Array.isArray(raw.purposes)||raw.purposes.length<1||raw.purposes.length>4||new Set(raw.purposes).size!==raw.purposes.length||
      !raw.purposes.every(x=>["api","signing","cancellation-token","checkout-redirect"].includes(x))||typeof raw.inventoryComplete!=="boolean")return {status:"denied"} as Payload;
    const inventory=raw.inventory as string[],approvedPurposes=raw.purposes as string[];
    // Migration 001 permits at most one current row per approved purpose and
    // this grant binds exactly one account. Larger/staged inventories require a
    // separate approved lane; reject before any row/nonce admission or write.
    if(!supportsCurrentVaultInventory(inventory.length,approvedPurposes.length))return {status:"denied"} as Payload;
    const offered=await source.resolve(g,request.approvalRef);
    if(!offered||!Array.isArray(offered.rows)||offered.rows.length!==inventory.length)return {status:"denied"} as Payload;
    const material={...offered,rows:offered.rows.map(r=>Object.freeze({context:Object.freeze({...r.context}),evidence:Object.freeze({...r.evidence,binding:Object.freeze({...r.evidence.binding})})}))};
    if(!material||signal.aborted||!store.same(g,"vault:rotate")||!sameBinding(material.scope,grantScope(g))||material.targetVersion!==raw.targetVersion||
      material.databaseName!==raw.databaseName||material.schema!==raw.schema||material.roles.credentialWorker!==raw.workerRole)return {status:"denied"} as Payload;
    // Every approved row is inventoried by a stable exact context fingerprint.
    // Completed rows are not blindly counted toward coverage after a restore.
    const keys=material.rows.map(r=>rowKey(r.context,material.targetVersion));
    if(new Set(keys).size!==keys.length||keys.length!==inventory.length||keys.some(k=>!inventory.includes(k))||
      new Set(material.rows.map(r=>r.context.purpose)).size!==keys.length||
      material.rows.some(r=>r.context.app!==raw.app||!approvedPurposes.includes(r.context.purpose)))return {status:"denied"} as Payload;
    const grant:VaultRotationGrant={permission:"vault:rewrap",approvalRef:request.approvalRef,installationId:g.installationId,
      actor:g.actor,app:raw.app,scope:{projectId:g.projectId,environment:g.environment,accountId:g.accountId,provider:g.provider,merchantRef:g.merchantRef},databaseName:material.databaseName,schema:material.schema,
      workerRole:material.roles.credentialWorker,targetVersion:material.targetVersion,authorityVersion:g.authorityVersion,
      approvalVersion:raw.approvalVersion,restoreEpoch:g.restoreEpoch,epoch:raw.epoch,leaseId:raw.leaseId,
      purposes:[...approvedPurposes].sort() as VaultRotationGrant["purposes"],restoreReady:true,writersFenced:true};
    // Pin the complete independently approved identity, not the current cursor
    // or process. A changed approval may not adopt a previous uncertain claim.
    const approvalIdentity=digest([g.peer,g.installationId,g.binding,g.actor,g.projectId,g.environment,g.accountId,g.provider,g.merchantRef,
      request.approvalRef,g.restoreEpoch,g.policyVersion,grant.epoch,grant.leaseId,grant.approvalVersion,grant.app,
      grant.databaseName,grant.schema,grant.workerRole,grant.targetVersion,grant.purposes,[...inventory].sort(),raw.inventoryComplete,raw.expiresAtMs]);
    const original=material.authority;
    const epochCurrent=()=>!signal.aborted&&store.same(g,"vault:rotate")&&typeof raw.expiresAtMs==="number"&&raw.expiresAtMs>Date.now();
    const authority={
      masterStatus:(v:number)=>epochCurrent()?original.masterStatus(v):"unknown" as const,
      allowsSecret:(c:SecretContext)=>epochCurrent()&&sameBinding(c,g)&&original.allowsSecret(c),
      async reserveNonce(fingerprint:string,nonce:Buffer){
        if(!epochCurrent()||!/^[a-f0-9]{64}$/.test(fingerprint)||nonce.length!==12)return false;
        return store.append(g,"vault:rotate","vault.nonce",digest([fingerprint,nonce.toString("hex")]),"burned");
      }
    };
    const journal:ApprovedVaultBatch["journal"]={
      async claim(c){return store.append(g,"vault:rotate","vault.claim",rowKey(c,material.targetVersion),approvalIdentity)?"new":"recovery_required";},
      async prepared(c,_grant,before,after){
        const key=rowKey(c,material.targetVersion);
        return store.value(g,"vault:rotate","vault.claim",key)===approvalIdentity&&store.append(g,"vault:rotate","vault.prepared",key,JSON.stringify({before,after}));
      },
      async checkpoint(c,_grant,outcome,receipt){
        const key=rowKey(c,material.targetVersion);
        if(store.value(g,"vault:rotate","vault.claim",key)!==approvalIdentity)return false;
        if(outcome==="rewrapped"||outcome==="already_current")
          return typeof receipt==="string"&&/^[a-f0-9]{64}$/.test(receipt)&&store.append(g,"vault:rotate","vault.done",key,receipt);
        return store.append(g,"vault:rotate","vault.review",key,outcome);
      }
    };
    const batch:ApprovedVaultBatch={...material,approvalRef:request.approvalRef,epoch:grant.epoch,current:()=>epochCurrent()?grant:null,authority,journal};
    const identity=(c:SecretContext)=>rowKey(c,material.targetVersion);
    const byId=new Map(material.rows.map(row=>[identity(row.context),row]));
    // No mutations on a missing/foreign/ineligible approved row, a mismatched
    // full inventory, or an unqualified worker identity. This also freshly
    // authenticates old-key envelopes before any new admission.
    const before=await observeVaultInventory(batch,grant,identity,raw.inventoryComplete===true);
    if(!before||!epochCurrent())return {status:"denied"} as Payload;
    const value=(kind:string,id:string)=>store.value(g,"vault:rotate",kind,id);
    // Changing the target version is not an escape from an earlier possible
    // CAS. A different target can proceed only from the exact prior durable
    // receipt, authenticated again in this snapshot.
    for(const row of material.rows){
      const lineage=store.vaultLineage(g,logicalRowKey(row.context));
      const id=identity(row.context);
      if(lineage&&lineage.id!==id&&value("vault.done",lineage.id)!==before.get(id)?.receipt)return {status:"review_required"} as Payload;
      if(lineage&&lineage.id===id&&lineage.approval!==approvalIdentity&&!value("vault.claim",id))return {status:"review_required"} as Payload;
    }
    const receiptsMatch=(id:string,observation:ReadonlyMap<string,{version:number;receipt:string}>)=>{
      const observed=observation.get(id);
      return value("vault.claim",id)===approvalIdentity&&observed?.version===material.targetVersion&&
        value("vault.done",id)===observed.receipt;
    };
    // A durable receipt is never used without a fresh exact authenticated
    // observation. A changed grant or restored old tuple stays review-only.
    const pending=keys.filter(id=>!receiptsMatch(id,before));
    const page=nextVaultPage(pending,store.vaultCursor(g,approvalIdentity),request.limit);
    let rewrapped=0,alreadyCurrent=0,unknown=0,processed=0;
    const reviews=new Set<string>();
    for(const id of page){
      if(!epochCurrent())return {status:"outcome_unknown"} as Payload;
      const row=byId.get(id)!;
      const claim=value("vault.claim",id),done=value("vault.done",id);
      if(claim||done){
        // Never invoke rewrap for an existing admission. Recover only the
        // exact prepared target under the same current approval, even after
        // a lost ACK. A mismatch remains review-required, not a retry.
        const prepared=value("vault.prepared",id);
        let after:unknown=null;try{after=prepared?record(JSON.parse(prepared))?.after:null;}catch{/* review */}
        const fresh=await observeVaultInventory({...batch,rows:[row]},grant,identity,false);
        const observed=fresh?.get(id);
        if(!done&&claim===approvalIdentity&&typeof after==="string"&&/^[a-f0-9]{64}$/.test(after)&&
          observed?.version===material.targetVersion&&observed.receipt===after&&
          epochCurrent()&&store.append(g,"vault:rotate","vault.done",id,after))alreadyCurrent++;
        else reviews.add(id);
      }else{
        const logical=logicalRowKey(row.context),lineage=store.vaultLineage(g,logical);
        if(!lineage||lineage.id!==id){
          if(!epochCurrent()||!store.append(g,"vault:rotate","vault.lineage",logical+":"+randomUUID(),JSON.stringify({id,approval:approvalIdentity})))return {status:"outcome_unknown"} as Payload;
        }else if(lineage.approval!==approvalIdentity)return {status:"review_required"} as Payload;
        const installed:InstalledVaultRotation={async withFencedBatch(_request,work){
          if(!epochCurrent())return false;
          await work({...batch,rows:[row]});
          return epochCurrent();
        }};
        const outcome=await rotateInstalledVault({...request,limit:1},installed);
        if(outcome.status!=="partial")return {status:processed||outcome.status==="outcome_unknown"?"outcome_unknown":outcome.status==="denied"?"denied":"unavailable"} as Payload;
        rewrapped+=outcome.rewrapped;alreadyCurrent+=outcome.alreadyCurrent;unknown+=outcome.unknown;
        if(outcome.reviewRequired)reviews.add(id);
      }
      processed++;
      // Advance only after the attempted row. A lost cursor ACK stops the
      // request; the permanent claim still prevents any duplicate encryption.
      if(!epochCurrent()||!store.append(g,"vault:rotate","vault.cursor",approvalIdentity+":"+randomUUID(),id))return {status:"outcome_unknown"} as Payload;
      if(unknown)break;
    }
    // One new repeatable-read snapshot of the ENTIRE approved inventory,
    // not a sum of old receipts/pages. This is bounded by the current-purpose
    // lane above, independent of the number of mutations requested per call.
    const observed=await observeVaultInventory(batch,grant,identity,raw.inventoryComplete===true);
    if(!observed||!epochCurrent())return {status:"outcome_unknown"} as Payload;
    const counts=new Map<number,number>();
    for(const row of observed.values())counts.set(row.version,(counts.get(row.version)??0)+1);
    for(const id of keys){
      if(receiptsMatch(id,observed))continue;
      if(value("vault.claim",id)||value("vault.done",id))reviews.add(id);
    }
    const complete=raw.inventoryComplete===true&&keys.every(id=>receiptsMatch(id,observed))&&reviews.size===0&&unknown===0;
    const unprocessed=pending.length-processed;
    return {status:complete?"ok":"partial",rewrapped,alreadyCurrent,reviewRequired:reviews.size,unknown,
      unprocessed:complete?0:unprocessed,remaining:complete?0:null,complete,
      approvedRows:keys.length,verifiedRows:observed.size,coverage:complete?"complete":"partial",
      versionCounts:[...counts].sort(([a],[b])=>a-b).map(([version,count])=>({version,count}))} as Payload;
  }).catch(()=>null);
  return result??{status:"outcome_unknown"};
}

/** This factory runs in responsible server/worker composition, never in the
 * CLI. A distinct worker login is validated and subsequently proved on each
 * pinned transaction. The independent installed store owns nonce admission. */
export function createInstalledCredentialWorker(opts:{
  target:InstallationTarget;workerConnectionUrl:string;
  keyring:{ENCRYPTION_KEYS?:string;ENCRYPTION_KEY?:string};
  salt:Buffer;
  authority:Pick<VaultAuthority,"allowsSecret"|"masterStatus">;
  resolveInventory(grant:OperatorGrant,approvalRef:string):Promise<WorkerMaterial["rows"]|null>;
}):InstalledWorkerSource&{close():Promise<void>}{
  const target=validateOperation({target:opts.target,workerConnectionUrl:opts.workerConnectionUrl},"workerConnectionUrl");
  const config=parseEncryptionKeys(opts.keyring);
  if(!config.enabled||!Buffer.isBuffer(opts.salt)||opts.salt.length<16)throw Error("worker configuration unavailable");
  const salt=Buffer.from(opts.salt),database=createDatabaseClient<DatabaseSchema>({database:target.database,schema:target.target.schema,
    poolOptions:{maxConnections:1,connectionTimeoutMillis:5000,idleTimeoutMillis:5000,statementTimeoutMillis:5000,queryTimeoutMillis:7000}});
  return {
    async checkKeyring(_g,signal){
      if(signal.aborted)return "unavailable";
      // Narrow installed master eligibility only; never read or print key bytes.
      const statuses=config.keys.map(k=>({version:k.version,status:opts.authority.masterStatus(k.version)}));
      return statuses.some(k=>k.status==="unknown"||k.status==="compromised")?"fail":
        statuses.some(k=>k.version===config.activeVersion&&k.status==="active")?"pass":"fail";
    },
    async resolve(g,approvalRef){
      const rows=await opts.resolveInventory(g,approvalRef);if(!rows)return null;
      return {database,databaseName:target.target.databaseName,schema:target.target.schema,roles:target.target.roles,config,salt,
        scope:{projectId:g.projectId,environment:g.environment,accountId:g.accountId,provider:g.provider,merchantRef:g.merchantRef},
        targetVersion:config.activeVersion,rows,authority:{
          masterStatus:v=>opts.authority.masterStatus(v),allowsSecret:c=>opts.authority.allowsSecret(c),
          // Never reserve directly; rotateWithJournal supplies the independent durable nonce service.
          reserveNonce:async()=>false
        }};
    },
    async close(){try{await database.close();}finally{salt.fill(0);}}
  };
}
