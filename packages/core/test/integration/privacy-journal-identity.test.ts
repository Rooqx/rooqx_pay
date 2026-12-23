import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import type { RepairDb } from "../../src/orchestration/reconciliation/leases";
import { createRightsService } from "../../src/orchestration/privacy/service";
import { postgresSuppressionJournal, restoreContactSuppressions } from "../../src/orchestration/privacy/suppression";
import { approvalOf, type ApprovedErasure } from "../../src/orchestration/privacy/requests";
import { startPostgres, type PostgresHarness } from "./postgres";
import { financialGraph, insertGraph, install, provision, roles } from "./initial-schema-fixtures";

const schema="privacy_test",journalSchema="privacy_journal",installationId="synthetic-installation";
let h:PostgresHarness,db:RepairDb,journalDb:RepairDb;
const pools:Pool[]=[];
let projectId:string;
let graph:ReturnType<typeof financialGraph>;
const subject=()=>({installationId,projectId,environment:"test" as const,customerId:graph.customer});
const metadata=()=>({id:id(),jurisdiction:"NG",dueAt:new Date(Date.now()+86400000),reviewerId:id(),
  copyRefs:[id()],recipientRefs:[id()],exceptionRefs:[id()]});
beforeAll(async()=>{
  h=await startPostgres();await provision(h);await install(h,schema);
  projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  graph=financialGraph(projectId);await insertGraph(h.client,schema,graph);
  await h.client.query(`SET search_path TO ${schema}`);
  await h.client.query(readFileSync(new URL("./privacy-storage.sql",import.meta.url),"utf8"));
  await h.client.query(`INSERT INTO privacy_scopes(project_id,environment,installation_id) VALUES($1,'test',$2),($1,'live',$2)`,[projectId,installationId]);
  await h.client.query(`CREATE SCHEMA ${journalSchema}; SET search_path TO ${journalSchema}`);
  await h.client.query(readFileSync(new URL("./privacy-journal.sql",import.meta.url),"utf8"));
  await h.client.query(`INSERT INTO privacy_journal_scopes VALUES($1,$2,'test'),($1,$2,'live')`,[installationId,projectId]);
  await h.client.query(`CREATE ROLE privacy_journal_writer NOLOGIN;
    GRANT USAGE ON SCHEMA ${journalSchema} TO privacy_journal_writer;
    GRANT SELECT ON privacy_journal_scopes TO privacy_journal_writer;
    GRANT SELECT,INSERT ON privacy_suppressions TO privacy_journal_writer;
    SET search_path TO ${schema};
    GRANT SELECT,UPDATE(mutex) ON privacy_scopes TO ${roles.runtime};
    GRANT SELECT,INSERT,UPDATE(outcome,export_facts) ON privacy_requests TO ${roles.runtime};
    GRANT SELECT,INSERT,UPDATE(released_at,released_by) ON privacy_holds TO ${roles.runtime};
    GRANT INSERT ON privacy_corrections TO ${roles.runtime}`);
  function client(s:string,role:string) {
    const pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${role}`});pools.push(pool);
    return createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema:s,database:pool}));
  }
  db=client(schema,roles.runtime);journalDb=client(journalSchema,"privacy_journal_writer");
});
afterAll(async()=>{
  await Promise.allSettled([db?.close(),journalDb?.close()]);
  await Promise.allSettled(pools.map(p=>p.end()));await h?.stop();
});
// Simulate imported legacy storage, not an exception granted to the runtime writer.
beforeEach(async()=>{
  await h.client.query(`ALTER TABLE ${journalSchema}.privacy_suppressions DROP CONSTRAINT IF EXISTS privacy_suppression_identity;
    TRUNCATE ${journalSchema}.privacy_suppressions;
    TRUNCATE ${schema}.privacy_requests,${schema}.privacy_corrections,${schema}.privacy_holds;
    UPDATE ${schema}.customers SET contact_ciphertext='synthetic-contact-canary',scrubbed_at=NULL`);
});

const approval=(requestId=id(),customerId=graph.customer)=>approvalOf({...subject(),customerId},
  {...metadata(),id:requestId},{requesterId:id(),operatorId:id()});
const journal=()=>postgresSuppressionJournal(journalDb);
const signal=()=>new AbortController().signal;
const contactState=async()=>(await h.client.query(`SELECT id,contact_ciphertext IS NULL AS scrubbed FROM ${schema}.customers ORDER BY id`)).rows;
const requestCount=async()=>(await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.privacy_requests WHERE action='erase'`)).rows[0].n;

/** Insert independently supplied relational identity and JSON, as can occur during a legacy import. */
async function insertLegacy(row:ApprovedErasure,payload:unknown,table=journalSchema) {
  await h.client.query(`INSERT INTO ${table}.privacy_suppressions(installation_id,project_id,environment,customer_id,request_id,approval)
    VALUES($1,$2,$3,$4,$5,$6::jsonb)`,[row.installationId,row.projectId,row.environment,row.customerId,row.requestId,JSON.stringify(payload)]);
}

/** Assert closed readiness and safe diagnostics without printing raw malformed evidence. */
async function closedRestore() {
  let ready=false;
  const error=await restoreContactSuppressions(db,journal(),subject(),signal()).then(()=>{ready=true;return null;},(e:unknown)=>e);
  expect(ready).toBe(false);
  expect(error).toMatchObject({code:"OUTCOME_UNKNOWN"});
  expect(String(error)+JSON.stringify(error)).not.toContain("synthetic-contact-canary");
}

const identityFields=["installationId","projectId","environment","customerId","requestId"] as const;
test.each(identityFields)("C4 legacy conflicting %s closes restore without scrubbing any subject",async field=>{
  const a=approval();
  const wrong={installationId:"synthetic-other-installation",projectId:id(),environment:"live",customerId:graph.otherCustomer,requestId:id()};
  const before=await contactState();
  await insertLegacy(a,{...a,[field]:wrong[field],untrusted:"synthetic-contact-canary"});
  await closedRestore();
  expect(await contactState()).toEqual(before);
  expect(await requestCount()).toBe(0);
  await expect(journal().contains(subject())).rejects.toMatchObject({code:"OUTCOME_UNKNOWN"});
});

test.each(identityFields)("C4 legacy absent or null %s is not valid evidence",async field=>{
  const a=approval(), before=await contactState();
  const missing:Partial<ApprovedErasure>={...a};delete missing[field];
  for(const payload of [missing,{...a,[field]:null}]) {
    await insertLegacy(a,payload);
    await closedRestore();
    await expect(journal().contains(subject())).rejects.toMatchObject({code:"OUTCOME_UNKNOWN"});
    expect(await contactState()).toEqual(before);
    await h.client.query(`DELETE FROM ${journalSchema}.privacy_suppressions WHERE request_id=$1`,[a.requestId]);
  }
  expect(await requestCount()).toBe(0);
});

test("C4 malformed journal during hold release preserves both the hold and subject contact",async()=>{
  const s=subject(), actor={...s,requesterId:id(),operatorId:id(),permissions:["hold","erase","release"] as const};
  const service=createRightsService(db,installationId,async()=>actor,journal(),async()=>{});
  const hold=metadata(), erase=metadata(), release=metadata();
  await service.holdContact(s,hold,id(),new Date(Date.now()+86400000));
  expect(await service.eraseContact(s,erase)).toBe("held");
  // A damaged legacy row must be rejected even if another matching approval is valid.
  const bad=approval();
  await insertLegacy(bad,{...bad,customerId:graph.otherCustomer,untrusted:"synthetic-contact-canary"});
  const before=await contactState();
  const diagnostics=[vi.spyOn(console,"error"),vi.spyOn(console,"warn"),vi.spyOn(console,"log")];
  for(const spy of diagnostics) spy.mockImplementation(()=>{});
  try {
    const error=await service.releaseContact(s,release,hold.id).then(()=>null,(e:unknown)=>e);
    expect(error).toMatchObject({code:"OUTCOME_UNKNOWN"});
    expect(String(error)+JSON.stringify(error)+JSON.stringify(diagnostics.flatMap(spy=>spy.mock.calls))).not.toContain("synthetic-contact-canary");
  } finally {for(const spy of diagnostics) spy.mockRestore();}
  expect(await contactState()).toEqual(before);
  expect((await h.client.query(`SELECT released_at FROM ${schema}.privacy_holds WHERE id=$1`,[hold.id])).rows).toEqual([{released_at:null}]);
  expect((await h.client.query(`SELECT outcome FROM ${schema}.privacy_requests WHERE id=$1`,[erase.id])).rows).toEqual([{outcome:"held"}]);
  expect((await h.client.query(`SELECT id FROM ${schema}.privacy_requests WHERE id=$1`,[release.id])).rows).toHaveLength(0);
});

test.each([99,100])("C4 corrupt request key at index %i cannot mutate its page or skip later approvals",async badIndex=>{
  const approvals=Array.from({length:102},(_,i)=>approval(id({timestampMs:1000+i}),i<badIndex?graph.customer:graph.otherCustomer));
  for(const [i,a] of approvals.entries()) {
    // JSON claims a key beyond all relational rows, which previously advanced the restore cursor past valid evidence.
    await insertLegacy(a,i===badIndex?{...a,requestId:id({timestampMs:9999})}:a);
  }
  await closedRestore();
  expect(await requestCount()).toBe(badIndex===99?0:100);
  expect((await contactState()).find(r=>r.id===graph.otherCustomer)?.scrubbed).toBe(false);
  if(badIndex===99) expect((await contactState()).every(r=>!r.scrubbed)).toBe(true);
  // Simulate an explicitly authorized quarantine of the synthetic bad row, then replay from the beginning.
  await h.client.query(`DELETE FROM ${journalSchema}.privacy_suppressions WHERE request_id=$1`,[approvals[badIndex]!.requestId]);
  await restoreContactSuppressions(db,journal(),subject(),signal());
  expect(await requestCount()).toBe(101);
  expect((await h.client.query(`SELECT id FROM ${schema}.privacy_requests WHERE action='erase' ORDER BY id`)).rows.map(r=>r.id))
    .toEqual(approvals.filter((_,i)=>i!==badIndex).map(a=>a.requestId));
  expect((await contactState()).every(r=>r.scrubbed)).toBe(true);
});

test("C4 fresh journal DDL rejects conflicts, missing/null identity and wrong JSON types",async()=>{
  const guarded="privacy_guarded";
  await h.client.query(`CREATE SCHEMA ${guarded}; SET search_path TO ${guarded}`);
  try {
    await h.client.query(readFileSync(new URL("./privacy-journal.sql",import.meta.url),"utf8"));
    await h.client.query(`INSERT INTO ${guarded}.privacy_journal_scopes VALUES($1,$2,'test')`,[installationId,projectId]);
    const wrong={installationId:"wrong",projectId:id(),environment:"live",customerId:graph.otherCustomer,requestId:id()};
    for(const field of identityFields) {
      const a=approval(), missing:Partial<ApprovedErasure>={...a};delete missing[field];
      for(const payload of [{...a,[field]:wrong[field]},missing,{...a,[field]:null},{...a,[field]:123}]) {
        await expect(insertLegacy(a,payload,guarded)).rejects.toMatchObject({code:"23514"});
      }
    }
    for(const payload of [null,[],1,"synthetic-contact-canary"]) await expect(insertLegacy(approval(),payload,guarded)).rejects.toMatchObject({code:"23514"});
    const a=approval();
    await insertLegacy(a,a,guarded);
    expect((await h.client.query(`SELECT count(*)::int AS n FROM ${guarded}.privacy_suppressions`)).rows[0].n).toBe(1);
  } finally {await h.client.query(`SET search_path TO ${schema}; DROP SCHEMA ${guarded} CASCADE`);}
});

test("C4 valid multi-page replay through guarded append-only storage preserves every approval",async()=>{
  // Reinstall the real fresh-schema guard on the empty fixture, then use the restricted writer.
  const guard=readFileSync(new URL("./privacy-journal-upgrade.sql",import.meta.url),"utf8");
  await h.client.query(`SET search_path TO ${journalSchema}; ${guard}
    ALTER TABLE privacy_suppressions VALIDATE CONSTRAINT privacy_suppression_identity; SET search_path TO ${schema}`);
  const approvals=Array.from({length:101},(_,i)=>approval(id({timestampMs:1000+i}),i===100?graph.otherCustomer:graph.customer));
  for(const a of approvals) await journal().record(a);
  await journal().record(approvals[0]!);
  await expect(journal().record({...approvals[0]!,customerId:graph.otherCustomer})).rejects.toMatchObject({code:"OUTCOME_UNKNOWN"});
  const first=await journal().page(subject(),null,100);
  expect(first.map(a=>a.requestId)).toEqual(approvals.slice(0,100).map(a=>a.requestId));
  expect(await journal().page(subject(),first[99]!.requestId,100)).toEqual([approvals[100]]);
  await restoreContactSuppressions(db,journal(),subject(),signal());
  expect(await requestCount()).toBe(101);
  expect((await contactState()).every(r=>r.scrubbed)).toBe(true);
  await restoreContactSuppressions(db,journal(),subject(),signal());
  expect(await requestCount()).toBe(101);
  const grants=(await h.client.query(`SELECT has_table_privilege('privacy_journal_writer',$1,'UPDATE') AS can_update,
    has_table_privilege('privacy_journal_writer',$1,'DELETE') AS can_delete,
    has_table_privilege('privacy_journal_writer',$1,'TRUNCATE') AS can_truncate`,[`${journalSchema}.privacy_suppressions`])).rows[0];
  expect(grants).toEqual({can_update:false,can_delete:false,can_truncate:false});
});

test("C4 guard upgrade rejects new damage, flags legacy conflicts and rolls back without rewriting authority",async()=>{
  const corrupt=approval(), good=approval(), next=approval();
  await insertLegacy(corrupt,{...corrupt,requestId:id()});
  await insertLegacy(good,good);
  const guard=readFileSync(new URL("./privacy-journal-upgrade.sql",import.meta.url),"utf8");
  await h.client.query(`BEGIN; SET LOCAL search_path TO ${journalSchema}; ${guard}`);
  try {
    const ownerRead=await h.client.query(`SELECT count(*)::int AS n FROM privacy_suppressions WHERE NOT ((
      jsonb_typeof(approval)='object'
      AND approval->'installationId'=to_jsonb(installation_id) AND approval->'projectId'=to_jsonb(project_id)
      AND approval->'environment'=to_jsonb(environment) AND approval->'customerId'=to_jsonb(customer_id)
      AND approval->'requestId'=to_jsonb(request_id)) IS TRUE)`);
    expect(ownerRead.rows).toEqual([{n:1}]);
    await h.client.query("SAVEPOINT reject_bad");
    await expect(insertLegacy(next,{...next,customerId:null})).rejects.toMatchObject({code:"23514"});
    await h.client.query("ROLLBACK TO SAVEPOINT reject_bad");
    await insertLegacy(next,next);
    await h.client.query("SAVEPOINT validate_guard");
    await expect(h.client.query("ALTER TABLE privacy_suppressions VALIDATE CONSTRAINT privacy_suppression_identity"))
      .rejects.toMatchObject({code:"23514"});
    await h.client.query("ROLLBACK TO SAVEPOINT validate_guard");
  } finally {await h.client.query("ROLLBACK");}
  expect((await h.client.query(`SELECT request_id FROM ${journalSchema}.privacy_suppressions ORDER BY request_id`)).rows)
    .toEqual([corrupt.requestId,good.requestId].sort().map(request_id=>({request_id})));
  expect((await h.client.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid=$1::regclass AND conname='privacy_suppression_identity'`,
    [`${journalSchema}.privacy_suppressions`])).rows).toEqual([{n:0}]);
  await closedRestore();
});

test("C4 legacy non-object approvals fail safely without authorizing any mutation",async()=>{
  const a=approval(), before=await contactState();
  for(const payload of [null,[],123,"synthetic-contact-canary"]) {
    await insertLegacy(a,payload);
    await closedRestore();
    await expect(journal().contains(subject())).rejects.toMatchObject({code:"OUTCOME_UNKNOWN"});
    expect(await contactState()).toEqual(before);
    await h.client.query(`DELETE FROM ${journalSchema}.privacy_suppressions WHERE request_id=$1`,[a.requestId]);
  }
});
