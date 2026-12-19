import { Pool } from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig, parseEncryptionKeys } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import { resolveCustomer, bindProviderCustomer, historicalPaymentBinding, type CustomerScope } from "../../src/domain/customers";
import { registerMerchant, stageEnvironmentCredential, activateCredential, revokeCredential, resolveCredential, stageVaultCredential, type CredentialChange } from "../../src/infra/vault/credentials";
import type { MerchantBinding, CredentialEvidence } from "../../src/infra/vault/eligibility";
import { sealSecret, prepareRewrap, type SecretContext, type VaultAuthority } from "../../src/infra/vault/cipher";
import { readRewrapCandidate, commitRewrap, useStoredCredential } from "../../src/infra/vault/storage";
import { startPostgres, type PostgresHarness } from "./postgres";
import { provision, install, roles, asRole, financialGraph, insertGraph } from "./initial-schema-fixtures";

const schema = "rqxp_customer_vault";
let h: PostgresHarness | undefined;
const pools: Pool[] = [];
const clients: DatabaseClient<DatabaseSchema>[] = [];
let runtime: DatabaseClient<DatabaseSchema>, worker: DatabaseClient<DatabaseSchema>;
let scope: CustomerScope;
type Tx = DatabaseTransaction<DatabaseSchema>;
async function roleClient(role: string) {
  const pool = new Pool({connectionString:h!.databaseUrl,options:`-c role=${role}`,max:4});
  pools.push(pool);
  const db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({
    environment:"test",deployment:"local",database:pool,schema
  }));
  clients.push(db);
  const result = await runTransaction(db,async tx=>(await sql<{role:string}>`SELECT current_user AS role`.execute(tx.db)).rows[0]!.role);
  expect(result).toMatchObject({status:"committed",value:role});
  return db;
}
async function committed<T>(db: DatabaseClient<DatabaseSchema>,work:(tx:Tx)=>Promise<T>):Promise<T> {
  const result=await runTransaction(db,work);
  if(result.status!=="committed") throw new Error("Fixture transaction did not commit");
  return result.value;
}
const binding = (environment: "test"|"live" = "test"): MerchantBinding=>({...scope,environment,accountId:generateUuidV7(),provider:"stripe",merchantRef:generateUuidV7()});
const evidence = (b:MerchantBinding, version:number, source:"environment"|"vault"="environment"):CredentialEvidence=>({binding:b,version,source,purpose:"api",status:"verified"});
const change = (e:CredentialEvidence,action:CredentialChange["action"]):CredentialChange=>({evidence:e,action,auditRef:"synthetic-record"});
async function merchant(b:MerchantBinding) {await committed(worker,tx=>registerMerchant(tx,b,evidence(b,1)));}
async function mirror(s:CustomerScope,externalId:string) {
  const identity={externalId};
  return committed(runtime,tx=>resolveCustomer(tx,s,identity,{scope:s,identity}));
}
beforeAll(async()=>{
  h=await startPostgres();
  await provision(h);
  await install(h,schema);
  const result=await h.client.query<{id:string}>(`SELECT id FROM "${schema}".projects`);
  scope={projectId:result.rows[0]!.id,environment:"test"};
  runtime=await roleClient(roles.runtime);
  worker=await roleClient(roles.credentialWorker);
});
afterAll(async()=>{
  try {await Promise.all(clients.map(c=>c.close()));}
  finally {try {await Promise.all(pools.map(p=>p.end()));} finally {await h?.stop();}}
});
test("F05: two independent concurrent mirror creates converge; modes remain distinct",async()=>{
  const identity={externalId:generateUuidV7()};
  let arrived=0, release!:()=>void;
  const barrier=new Promise<void>(resolve=>{release=resolve;});
  async function race(tx:Tx) {
    if (++arrived===2) release();
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {await Promise.race([barrier,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("barrier timeout")),5000);})]);}
    finally {clearTimeout(timer);}
    return resolveCustomer(tx,scope,identity,{scope,identity});
  }
  const [a,b]=await Promise.all([committed(runtime,race),committed(runtime,race)]);
  expect(a).toEqual(b);
  expect((await mirror({...scope,environment:"live"},identity.externalId)).customerId).not.toBe(a.customerId);
  await expect(committed(runtime,tx=>resolveCustomer(tx,scope,{customerId:a.customerId},{scope,identity:{customerId:generateUuidV7()}}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(committed(runtime,tx=>resolveCustomer(tx,{...scope,environment:"live"},{customerId:a.customerId},{scope,identity:{customerId:a.customerId}}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
});
test("F05: immutable provider link identity rejects owner, account, mode and remote conflicts",async()=>{
  const a=await mirror(scope,generateUuidV7()), b=await mirror(scope,generateUuidV7());
  const m=binding(), other=binding(); await merchant(m); await merchant(other);
  const proof={customer:a,binding:m,remoteId:"9007199254740993"};
  const id=await committed(runtime,tx=>bindProviderCustomer(tx,a,m,proof.remoteId,proof));
  expect(await committed(runtime,tx=>bindProviderCustomer(tx,a,m,proof.remoteId,proof))).toBe(id);
  for (const [customer,account,remote] of [[b,m,proof.remoteId],[a,other,proof.remoteId],[a,{...m,environment:"live" as const},proof.remoteId],[a,m,"another"]] as const) {
    await expect(committed(runtime,tx=>bindProviderCustomer(tx,customer,account,remote,proof))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  }
  await expect(committed(runtime,tx=>bindProviderCustomer(tx,b,m,proof.remoteId,{...proof,customer:b}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(committed(runtime,tx=>bindProviderCustomer(tx,a,m,"another",{...proof,remoteId:"another"}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
});
test("F20: activate, rotate with overlap, switch merchant, and fail closed after compromise",async()=>{
  const m=binding(), other=binding(); await merchant(m); await merchant(other);
  const first=evidence(m,1), second=evidence(m,2);
  for (const e of [first,second]) {
    await committed(worker,tx=>stageEnvironmentCredential(tx,m,"api",change(e,"stage")));
    await committed(worker,tx=>activateCredential(tx,m,"api",change(e,"activate"),new Date("2100-01-01")));
  }
  expect((await committed(runtime,tx=>resolveCredential(tx,m,"api",[first,second]))).version).toBe(2);
  expect((await committed(runtime,tx=>resolveCredential(tx,m,"api",[first,second],1))).version).toBe(1);
  const alternative=evidence(other,1);
  await committed(worker,tx=>stageEnvironmentCredential(tx,other,"api",change(alternative,"stage")));
  await committed(worker,tx=>activateCredential(tx,other,"api",change(alternative,"activate")));
  await expect(committed(runtime,tx=>resolveCredential(tx,m,"api",[alternative]))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  await committed(worker,tx=>revokeCredential(tx,m,"api",change({...second,status:"revoked"},"revoke")));
  await expect(committed(runtime,tx=>resolveCredential(tx,m,"api",[first,second]))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
});
test("F20/F23: authenticated rewrap resumes with stale CAS rejected and restricted role denied",async()=>{
  const m=binding(); await merchant(m);
  const e=evidence(m,1,"vault");
  const c:SecretContext={...m,app:"synthetic-app",purpose:"api",secretId:generateUuidV7(),credentialVersion:1};
  const key=(n:number)=>Buffer.alloc(32,n).toString("base64");
  const old=parseEncryptionKeys({ENCRYPTION_KEY:key(1)});
  const rotated=parseEncryptionKeys({ENCRYPTION_KEYS:`2:${key(2)},1:${key(1)}`});
  const salt=Buffer.alloc(32,3);
  const burned=new Set<string>();
  const a:VaultAuthority={masterStatus:()=> "active",allowsSecret:()=>true,reserveNonce:async(f,n)=>{
    const k=f+n.toString("hex"); if(burned.has(k)) return false; burned.add(k); return true;
  }};
  const value=await sealSecret(old,salt,c,Buffer.from("synthetic"),a);
  await committed(worker,tx=>stageVaultCredential(tx,c,change(e,"stage"),value,old,salt,a));
  await committed(worker,tx=>activateCredential(tx,m,"api",change(e,"activate")));
  const snapshot=await committed(worker,tx=>readRewrapCandidate(tx,c,[e]));
  const interrupted=await prepareRewrap(rotated,salt,c,snapshot,a);
  expect(interrupted).not.toBeNull();
  // No write occurred before interruption; two workers prepare independently from the old snapshot.
  const replacement=await prepareRewrap(rotated,salt,c,snapshot,a);
  expect(replacement).not.toBeNull();
  const races=await Promise.all([committed(worker,tx=>commitRewrap(tx,c,snapshot,interrupted!,[e],a,rotated,salt)),
    committed(worker,tx=>commitRewrap(tx,c,snapshot,replacement!,[e],a,rotated,salt))]);
  expect(races.sort()).toEqual([false,true]);
  const latest=await committed(worker,tx=>readRewrapCandidate(tx,c,[e]));
  expect(latest.keyVersion).toBe(2);
  expect(await prepareRewrap(rotated,salt,c,latest,a)).toBeNull();
  await committed(worker,tx=>useStoredCredential(tx,rotated,salt,c,[e],a,b=>expect(b.toString()).toBe("synthetic")));
  await expect(committed(runtime,tx=>readRewrapCandidate(tx,c,[e]))).rejects.toMatchObject({code:"INTERNAL_ERROR"});
  await asRole(h!,roles.credentialWorker,async conn=>{
    await expect(conn.query(`SELECT id FROM "${schema}".payments`)).rejects.toMatchObject({code:"42501"});
  });
  await asRole(h!,roles.runtime,async conn=>{
    await expect(conn.query(`SELECT ciphertext FROM "${schema}".encrypted_secrets`)).rejects.toMatchObject({code:"42501"});
  });
});

test("T07: historical payment reads its original account, never forged owner or environment",async()=>{
  const graph=financialGraph(scope.projectId,scope.environment);
  await asRole(h!,roles.owner,async c=>insertGraph(c,schema,graph));
  const owner={...scope,customerId:graph.customer};
  const original=await committed(runtime,tx=>historicalPaymentBinding(tx,owner,graph.payment));
  expect(original.accountId).toBe(graph.account);
  await expect(committed(runtime,tx=>historicalPaymentBinding(tx,{...owner,customerId:graph.otherCustomer},graph.payment))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(committed(runtime,tx=>historicalPaymentBinding(tx,{...owner,environment:"live"},graph.payment))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
});
