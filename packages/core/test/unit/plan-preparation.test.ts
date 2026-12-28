import { expect, test } from "vitest";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { decodePreparation, locallyClaimed, matchesReservation, type PreparationRow, type ReservationRow } from "../../src/orchestration/plans/preparation-material";
import { planReservationCommand, snapshotReservationApproval, type PlanReservationApproval } from "../../src/orchestration/plans/reservation-intent";
import { hashIntent } from "../../src/orchestration/idempotency/intent";
import { installationMigrations as throughV5 } from "../../src/infra/database/migrations/005_trial_conversion_authority";
import { installationMigrations } from "../../src/infra/database/migrations/006_plan_preparations";

function fixture(productRevision:string|number="1") {
  const scope={projectId:id(),environment:"test" as const,accountId:id(),installationId:"installation",operatorId:"actor",
    provider:"stripe" as const,merchantRef:"merchant"};
  const raw:PlanReservationApproval={scope,planKey:"pro",approvalRef:"opaque",approvalVersion:"version",expiresAtMs:100,
    predecessor:null,terms:{planKey:"pro",revision:1,amountMinor:9007199254740993n,currency:"USD",interval:"month",productRevision,features:["z","a"]}};
  const a=snapshotReservationApproval(raw,scope,raw), intent=planReservationCommand(a), commandId=id();
  const command:ReservationRow={id:commandId,project_id:scope.projectId,environment:scope.environment,owner_scope:scope.accountId,
    operation_kind:intent.operationKind,business_key:intent.keys.derived!,hash_version:1,request_hash:hashIntent(intent.intent),state:"claimed",
    resource_id:null,outcome:null,created_at:new Date(),cache_until:null,safe_response:null,generation:"1",lease_owner:id(),lease_until:new Date(),
    next_reconcile_at:null,last_admitted_at:new Date(),attempts:1,last_error_code:null};
  const row:PreparationRow={id:id(),command_id:commandId,project_id:scope.projectId,environment:scope.environment,account_id:scope.accountId,
    command_owner_scope:scope.accountId,operation_kind:command.operation_kind,installation_id:scope.installationId,provider:scope.provider,
    plan_key:a.planKey,revision:1,predecessor_id:null,predecessor_revision:null,amount_minor:a.terms.amountMinor.toString(),
    currency:a.terms.currency,billing_interval:a.terms.interval,features:[...a.terms.features],product_revision:productRevision,product_revision_exact:JSON.stringify(productRevision),format_version:1,
    hash_version:1,request_hash:command.request_hash,created_at:new Date()};
  return {scope,a,command,row};
}

test.each(["1",1])("material lossless canonical recovery, preserving product revision type %s",v=>{
  const {scope,a,command,row}=fixture(v);
  const decoded=decodePreparation(row,command,scope);
  expect(decoded).toEqual({preparationId:row.id,commandId:command.id,predecessor:null,terms:a.terms});
  expect(Object.isFrozen(decoded.terms.features)).toBe(true);
  expect(matchesReservation(command,a)).toBe(true);
  expect(locallyClaimed(command)).toBe(true);
});

test.each([
  {format_version:2},{hash_version:2},{request_hash:"a".repeat(64)},{amount_minor:"9007199254740992"},
  {amount_minor:"01"},{product_revision:1},{features:["z","a"]},{features:["a","a"]},{features:[]},
  {revision:2},{predecessor_revision:1},{predecessor_id:id()},{environment:"live"},{account_id:id()},
  {installation_id:"other"},{provider:"paystack"},{created_at:new Date(NaN)},{operation_kind:"other"}
])("rejects altered row %o",overrides=>{
  const {scope,command,row}=fixture();
  expect(()=>decodePreparation({...row,...overrides} as PreparationRow,command,scope)).toThrow();
});

test("rejects altered command identity, key, digest, scope and version; no terminal claimed predicate",()=>{
  const {scope,command,row}=fixture();
  for(const changed of [{id:id()},{business_key:"other"},{request_hash:"b".repeat(64)},{hash_version:2},{project_id:id()},
    {environment:"live"},{owner_scope:id()},{operation_kind:"other"}])
    expect(()=>decodePreparation(row,{...command,...changed} as ReservationRow,scope)).toThrow();
  for(const state of ["pending","review","completed","rejected"] as const)expect(locallyClaimed({...command,state})).toBe(false);
  expect(locallyClaimed({...command,resource_id:id()})).toBe(false);
  expect(locallyClaimed({...command,outcome:"applied"})).toBe(false);
  expect(()=>decodePreparation(row,command,{...scope,merchantRef:"other"})).toThrow();
});

test("migration 006 appended under role preflight without rewriting prior checksums",()=>{
  const roles={owner:"prep_owner",runtime:"prep_runtime",credentialWorker:"prep_worker",reporting:"prep_report",cleanup:"prep_cleanup",reportingEnvironment:"test" as const};
  const old=throughV5(roles),current=installationMigrations(roles);
  expect(current.slice(0,5)).toEqual(old);
  expect(current[5]).toMatchObject({version:6,name:"006_plan_preparations",checksum:expect.stringMatching(/^[0-9a-f]{64}$/)});
  expect(()=>installationMigrations({...roles,runtime:roles.owner})).toThrow();
});

test("exact PostgreSQL JSON numeric text cannot be rounded and replayed as approved terms",()=>{
  const {row,scope,command}=fixture(1);
  expect(()=>decodePreparation({...row,product_revision_exact:"1.00000000000000001"},command,scope)).toThrow();
  expect(()=>decodePreparation({...row,product_revision_exact:"1.0"},command,scope)).toThrow();
});
