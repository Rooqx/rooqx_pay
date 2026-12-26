import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import type { SyntheticConversionProvider } from "../../infra/providers/contract";
import { assertUuidV7 } from "../../infra/database/uuid";
import { claimCardlessConversion, gateConversionDispatch, recordConversionDispatch, snapshotConversionApproval,
  conversionHash, type ConversionApproval, type PrivacyEpoch } from "../../domain/checkout/conversion";

/** Server-authenticated scope, not a checkout token or remote metadata. */
export interface ConversionRequest {projectId:string;environment:"test";customerId:string;approvalId:string}
export interface ConversionServices {
  /** Resolve a current, independently approved consent record and fresh credential proof.
   * Trusted server wiring only; never echo the submitted request as authorization. */
  authorize(request:Readonly<ConversionRequest>):Promise<ConversionApproval|null>;
  /** Current protected restore epoch from the trusted host. */
  epoch:Readonly<PrivacyEpoch>;
  provider:SyntheticConversionProvider;
}
export type ConversionResult =
  | {kind:"pending";attemptId:string}
  | {kind:"sent";attemptId:string}
  | {kind:"outcome_unknown";attemptId?:string}
  | {kind:"denied";attemptId:string};

/** Internal synthetic-only host entry. The only send path requires both definite commits
 * in the original invocation. A restarted caller can only read the durable command. */
export function createConversionEndpoint(db:DatabaseClient<DatabaseSchema>,services:ConversionServices) {
  const {authorize,provider}=services,epoch=Object.freeze({...services.epoch});
  if(provider?.kind!=="synthetic-trial-conversion-v1" || provider.noFutureDebits!==true || typeof provider.send!=="function")
    throw new RooqxError("UNSUPPORTED_CAPABILITY");
  const originalSend=provider.send,send=originalSend.bind(provider),qualification=Object.freeze({...provider.qualification});
  const qualifies=(a:ConversionApproval)=>provider.kind==="synthetic-trial-conversion-v1" &&
    provider.noFutureDebits===true && provider.send===originalSend &&
    (Object.keys(qualification) as (keyof typeof qualification)[]).every(key=>provider.qualification?.[key]===qualification[key]) &&
    qualification.projectId===a.projectId &&
    qualification.accountId===a.binding.accountId && qualification.merchantRef===a.binding.merchantRef &&
    qualification.credentialVersion===a.credentialVersion && qualification.method===a.route.method &&
    qualification.region===a.route.region && qualification.apiVersion===a.route.apiVersion;
  const resolve=async(request:Readonly<ConversionRequest>)=>{
    const raw=await authorize(request);
    if(!raw) throw new RooqxError("VALIDATION_ERROR");
    const a=snapshotConversionApproval(raw);
    if(a.projectId!==request.projectId || a.environment!==request.environment || a.customerId!==request.customerId ||
      a.consentId!==request.approvalId) throw new RooqxError("VALIDATION_ERROR");
    return a;
  };
  return async (request:ConversionRequest):Promise<ConversionResult>=>{
    const r=Object.freeze({projectId:assertUuidV7(request.projectId),environment:request.environment,
      customerId:assertUuidV7(request.customerId),approvalId:request.approvalId});
    if(r.environment!=="test" || typeof r.approvalId!=="string" || !r.approvalId.length || r.approvalId.length>512)
      throw new RooqxError("UNSUPPORTED_CAPABILITY");
    const a=await resolve(r);
    if(!qualifies(a)) throw new RooqxError("UNSUPPORTED_CAPABILITY");
    const reservation=await runTransaction(db,{maxRetries:0},tx=>claimCardlessConversion(tx,a,epoch));
    if(reservation.status!=="committed") return {kind:"outcome_unknown"};
    if(reservation.value.kind==="pending") return reservation.value;
    const claim=reservation.value.claim;
    // Fresh authorization and independently verified metadata outside SQL locks.
    let fresh:ConversionApproval;
    try { fresh=await resolve(r); if(!qualifies(fresh)||conversionHash(fresh)!==claim.hash) return {kind:"denied",attemptId:claim.attemptId}; }
    catch { return {kind:"denied",attemptId:claim.attemptId}; }
    const started=process.hrtime.bigint();
    let gate;
    try { gate=await runTransaction(db,{maxRetries:0},tx=>gateConversionDispatch(tx,fresh,epoch,claim)); }
    catch { return {kind:"denied",attemptId:claim.attemptId}; }
    if(gate.status!=="committed") return {kind:"outcome_unknown",attemptId:claim.attemptId};
    let outcome:"acknowledged"|"unknown"|"not_sent"="not_sent";
    // Conservatively subtract the entire gate RTT (including COMMIT) from its
    // SQL deadline. The qualified synthetic transport also receives that deadline.
    if(qualifies(fresh) && (process.hrtime.bigint()-started)/1000n < BigInt(gate.value.remainingMicros)) {
      try { await send(gate.value.send); outcome="acknowledged"; } catch { outcome="unknown"; }
    }
    // Never retry a mutation on a reply, record or commit failure.
    try {
      const saved=await runTransaction(db,{maxRetries:0},tx=>recordConversionDispatch(tx,fresh,claim,outcome));
      if(saved.status!=="committed") return {kind:"outcome_unknown",attemptId:claim.attemptId};
    } catch { return {kind:"outcome_unknown",attemptId:claim.attemptId}; }
    return {kind:outcome==="acknowledged"?"sent":outcome==="not_sent"?"denied":"outcome_unknown",attemptId:claim.attemptId};
  };
}
