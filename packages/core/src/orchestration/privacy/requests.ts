import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { assertUuidV7 } from "../../infra/database/uuid";
import type { RepairTx } from "../reconciliation/leases";
import type { RightsAction, RightsRequest, SubjectScope } from "./rights";
import { lockPrivacyScope } from "./storage";

/** Durable approval contains only scoped identifiers and protected evidence references, never contact bytes. */
export interface ApprovedErasure extends SubjectScope {
  requestId:string; requesterId:string; operatorId:string; jurisdiction:string; dueAt:string;
  reviewerId:string; copyRefs:readonly string[]; recipientRefs:readonly string[]; exceptionRefs:readonly string[];
}
export type InstallationScope=Omit<SubjectScope,"customerId">;
/** Copy only validated scope fields before asynchronous work. */
export function pinScope(s:InstallationScope):Readonly<InstallationScope> {
  const {installationId,projectId,environment}=s;
  assertUuidV7(projectId);
  if(typeof installationId!=="string" || !installationId.trim() || installationId.length>256 || !["test","live"].includes(environment))
    throw new RooqxError("VALIDATION_ERROR");
  return Object.freeze({installationId,projectId,environment});
}
/** Validate and copy the complete journal record; reject malformed or unexpected data. */
export function pinApproval(a:ApprovedErasure):ApprovedErasure {
  const scope=pinScope(a);
  for(const value of [a.customerId,a.requestId,a.requesterId,a.operatorId,a.reviewerId]) assertUuidV7(value);
  if(!/^[A-Z]{2}(?:-[A-Z0-9]{1,8})?$/.test(a.jurisdiction) || !Number.isFinite(Date.parse(a.dueAt)))
    throw new RooqxError("VALIDATION_ERROR");
  const refs=(xs:readonly string[])=>{
    if(!Array.isArray(xs)||xs.length>100) throw new RooqxError("VALIDATION_ERROR");
    xs.forEach(assertUuidV7);return Object.freeze([...xs]);
  };
  return Object.freeze({...scope,customerId:a.customerId,requestId:a.requestId,requesterId:a.requesterId,operatorId:a.operatorId,
    jurisdiction:a.jurisdiction,dueAt:new Date(a.dueAt).toISOString(),reviewerId:a.reviewerId,
    copyRefs:refs(a.copyRefs),recipientRefs:refs(a.recipientRefs),exceptionRefs:refs(a.exceptionRefs)});
}
/** Snapshot verified request identity before publishing any independent intent. */
export function approvalOf(s:SubjectScope,r:RightsRequest,actor:{requesterId:string;operatorId:string}):ApprovedErasure {
  return pinApproval({...s,requestId:r.id,requesterId:actor.requesterId,operatorId:actor.operatorId,jurisdiction:r.jurisdiction,
    dueAt:r.dueAt.toISOString(),reviewerId:r.reviewerId,copyRefs:r.copyRefs,recipientRefs:r.recipientRefs,exceptionRefs:r.exceptionRefs});
}

/** Claim a request under scope/customer locks. Only exact access/erase retries can resume. */
export async function claimRequest(tx:RepairTx,a:ApprovedErasure,action:RightsAction,resume:boolean):Promise<string> {
  await lockPrivacyScope(tx,a,a.installationId);
  const customer=await tx.db.selectFrom("customers").select("id").where("project_id","=",a.projectId)
    .where("environment","=",a.environment).where("id","=",a.customerId).forUpdate().executeTakeFirst();
  if(!customer) throw new RooqxError("VALIDATION_ERROR");
  const values=sql`${a.requestId},${a.projectId},${a.environment},${a.customerId},${action},${a.requesterId},${a.operatorId},
    ${a.jurisdiction},${a.dueAt}::timestamptz,${a.reviewerId},${JSON.stringify(a.copyRefs)}::jsonb,
    ${JSON.stringify(a.recipientRefs)}::jsonb,${JSON.stringify(a.exceptionRefs)}::jsonb`;
  const inserted=await sql`INSERT INTO privacy_requests(id,project_id,environment,customer_id,action,requester_id,operator_id,
    jurisdiction,due_at,reviewer_id,copy_refs,recipient_refs,exception_refs,outcome)
    VALUES(${values},'pending') ON CONFLICT DO NOTHING RETURNING id`.execute(tx.db);
  if(inserted.rows.length===1) return "pending";
  if(!resume) throw new RooqxError("VALIDATION_ERROR");
  const existing=(await sql<{outcome:string}>`SELECT outcome FROM privacy_requests WHERE
    (id,project_id,environment,customer_id,action,requester_id,operator_id,jurisdiction,due_at,reviewer_id,copy_refs,recipient_refs,exception_refs)
    = (${a.requestId}::uuid,${a.projectId}::uuid,${a.environment},${a.customerId}::uuid,${action},${a.requesterId}::uuid,
    ${a.operatorId}::uuid,${a.jurisdiction},${a.dueAt}::timestamptz,${a.reviewerId}::uuid,${JSON.stringify(a.copyRefs)}::jsonb,
    ${JSON.stringify(a.recipientRefs)}::jsonb,${JSON.stringify(a.exceptionRefs)}::jsonb)`.execute(tx.db)).rows[0];
  if(!existing) throw new RooqxError("VALIDATION_ERROR");
  return existing.outcome;
}
/** Mark the exact approved request inside the mutation transaction. */
export async function requestOutcome(tx:RepairTx,s:SubjectScope,id:string,value:string) {
  await sql`UPDATE privacy_requests SET outcome=${value} WHERE id=${id} AND project_id=${s.projectId}
    AND environment=${s.environment} AND customer_id=${s.customerId}`.execute(tx.db);
}
