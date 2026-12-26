import { sql } from "kysely";
import type { SettlementPolicy } from "../../domain/settlement";
import { applyRecoveredBillingEvidence, recoverDueSubscriptions, subscriptionBacklog, type SubscriptionLookupOutcome, type SubscriptionRecoveryServices } from "../../domain/subscriptions/recovery";
import type { CancellationTarget, VerifiedCancellationOutcome } from "../../domain/subscriptions";
import { sameBinding, type MerchantBinding } from "../../infra/vault/eligibility";
import { RooqxError } from "../../foundation/errors";
import type { ReadInbox, FinishInbox } from "../webhooks/processor";
import { committed, type Completion } from "../webhooks/inbox";
import { currentCredential } from "./coverage";
import { acquireLease, observationAdmissionGapMs, releaseLease, resourceKey, withFence, type RepairDb, type RepairLease, type RepairScope, type RepairTx } from "./leases";
import { lockCustomer } from "../../domain/checkout/orders";
import { recordSubscriptionLifecycleState } from "../../domain/subscriptions";
import { observeResource } from "./observation";
import { awaitCancellation } from "./policy";
import type { RepairProcessor, WorkContext } from "./runner";

type ReadBudget = {binding: MerchantBinding; credentialVersion: number; deadline: number; signal: AbortSignal};

/** Host read-only transport, pinned to the original account and current API credential. */
export interface QualifiedSubscriptionReader {
  lookup(input: ReadBudget & {subscriptionId: string; remoteSubscriptionId: string; invoiceId?: string}): Promise<SubscriptionLookupOutcome>;
  verifyCancellation?(input: ReadBudget & {target: CancellationTarget}): Promise<VerifiedCancellationOutcome|null>;
}

// Automatic recovery accepts only API lookup authority, not manual review or webhook facts.
function lookupProvenance(outcome:Extract<SubscriptionLookupOutcome,{kind:"renewal"}>) {
  const evidence=outcome.evidence;
  return evidence.billing.source==="lookup" &&
    (evidence.kind!=="capture" || evidence.capture.source==="lookup") &&
    (evidence.kind!=="failure" || !evidence.failure || evidence.failure.source==="lookup");
}

/** Reuse the subscription domain's local boundary, occurrence and recovery authority within
 * the existing shared sweep; no separate scheduler or transport under database locks.
 */
export function createSubscriptionProcessor(db: RepairDb, input: RepairScope, policy: SettlementPolicy, reader?: QualifiedSubscriptionReader): RepairProcessor & {
  observeHint(c: WorkContext, input: Parameters<ReadInbox>[0], finish:FinishInbox): Promise<Completion|"stale"|"busy">
} {
  const scope={...input};
  async function work(c: WorkContext) {
      const disposition:{gap:"unavailable"|"rate_limited"|null}={gap:null};
      let credential: {binding: MerchantBinding; version: number} | undefined;
      const leases: RepairLease[] = [];
      let cooldown = 0, abandon=false, readFinished=false, admissionDeferred=false;
      const commit: WorkContext["commit"] = work => withFence(db, [c.job, ...leases], async tx => {
        if (c.signal.aborted || Date.now() >= c.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        if (credential && await currentCredential(tx, credential.binding) !== credential.version) throw new RooqxError("OUTCOME_UNKNOWN");
        const value = await work(tx);
        if (credential && await currentCredential(tx, credential.binding) !== credential.version) throw new RooqxError("OUTCOME_UNKNOWN");
        if (readFinished && cooldown && leases[0]) {
          const now=await tx.readClockTimestamp();
          // Save account pressure with the domain outcome, not just in a later release.
          await tx.db.updateTable("job_leases").set({lease_until:sql<Date>`greatest(lease_until,${new Date(now.getTime()+cooldown)})`})
            .where("id","=",leases[0].id).execute();
        }
        if (c.signal.aborted || Date.now() >= c.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        return value;
      });
      const unavailable=()=>{disposition.gap="unavailable"; return {kind:"unavailable" as const};};
      function rateLimit(ms:number) {
        if(!Number.isSafeInteger(ms)||ms<0||ms>8_640_000_000_000_000-Date.now()-60_000) return false;
        disposition.gap="rate_limited";cooldown=ms;return true;
      }
      async function read<T>(accountId:string,remoteId:string,fn:(budget:ReadBudget)=>Promise<T>):Promise<T|undefined> {
        admissionDeferred=true;
        if(leases.length || c.signal.aborted || Date.now()>=c.deadline-1000) return;
        const qualified=await commit(async tx=>{
          const row=await tx.db.selectFrom("merchant_provider_accounts").select(["provider","merchant_ref"])
            .where("project_id","=",scope.projectId).where("environment","=",scope.environment).where("id","=",accountId).executeTakeFirst();
          if(!row) return;
          const binding={...scope,accountId,provider:row.provider,merchantRef:row.merchant_ref};
          const version=await currentCredential(tx,binding);
          if(version!==undefined) return {binding,version};
        });
        if(!qualified) {disposition.gap="unavailable";return;} // No authorized transport exists; retain the due work.
        if(c.signal.aborted || Date.now()>=c.deadline-1000) return;
        const ttl=Math.max(1,c.deadline-Date.now()+1000);
        const account=await acquireLease(db,scope,resourceKey(accountId,"account",""),ttl,observationAdmissionGapMs.account);
        if(!account) return;
        leases.push(account);
        // Use the original remote subscription for both cancellation and renewal reads.
        const resource=await acquireLease(db,scope,resourceKey(accountId,"subscription",remoteId),ttl,observationAdmissionGapMs.resource);
        if(!resource) return;
        leases.push(resource);
        credential=qualified;
        await commit(async()=>{});
        const deadline=c.deadline-1000;
        if(Date.now()>=deadline) return;
        const signal=AbortSignal.any([c.signal,AbortSignal.timeout(Math.max(1,deadline-Date.now()))]);
        admissionDeferred=false;
        try {
          const result=structuredClone(await awaitCancellation(fn({binding:{...qualified.binding},credentialVersion:qualified.version,deadline,signal}),signal));
          if(signal.aborted||Date.now()>=deadline){abandon=true;return;}
          readFinished=true;
          return result;
        } catch {
          if(signal.aborted||Date.now()>=deadline) abandon=true;
          return;
        }
      }
      try {
        const services:SubscriptionRecoveryServices={
          admissionDeferred:()=>admissionDeferred,
          async lookup(target){
            // No configured transport or original remote identity means no provider
            // attempt. Keep the claimed work due and surface the capability gap.
            admissionDeferred=true;
            if(!reader||!target.accountId||!target.remoteSubscriptionId) return unavailable();
            const outcome=await read(target.accountId,target.remoteSubscriptionId,budget=>reader.lookup({...budget,
              subscriptionId:target.subscriptionId,remoteSubscriptionId:target.remoteSubscriptionId!}));
            if(admissionDeferred) return unavailable();
            if(outcome?.kind==="renewal"){
              const b=outcome.evidence.billing.binding;
              if(!credential || !sameBinding(b,credential.binding) || outcome.evidence.billing.remoteSubscriptionId!==target.remoteSubscriptionId ||
                !lookupProvenance(outcome)) return unavailable();
              return {...outcome,policy};
            }
            if(outcome?.kind==="lifecycle"){
              if(outcome.observation.source!=="lookup") return unavailable();
              return {...outcome,observation:{...outcome.observation,destination:policy.destination}};
            }
            if(outcome?.kind==="rate_limited" && rateLimit(outcome.retryAfterMs)) return outcome;
            return unavailable();
          },
          cancellation:{async verify(target:CancellationTarget){
            // The optional verifier is independent of ordinary lookup capability.
            // A lost send reply stays due until a qualified read is actually admitted.
            admissionDeferred=true;
            if(!reader?.verifyCancellation){unavailable();return null;}
            const outcome=await read(target.accountId,target.remoteSubscriptionId,budget=>reader.verifyCancellation!({...budget,target}));
            if(admissionDeferred){unavailable();return null;}
            if(!outcome){unavailable();return null;}
            if(outcome.kind==="still_active" && outcome.retryAfterMs!==undefined) {
              if(!rateLimit(outcome.retryAfterMs)){unavailable();return null;}
            }
            return outcome;
          }}
        };
        const options={deadline:c.deadline,signal:c.signal,commit,destination:policy.destination,stopAfterCancellation:true};
        const result=await recoverDueSubscriptions(db,scope,services,{...options,limit:c.limit});
        return {...result,error:result.error??disposition.gap??(result.skipped?"unavailable":null)};
      } finally {
        // A cancelled noncooperative transport may still be running; let its leases expire.
        if(!abandon&&!c.signal.aborted) for(const lease of [...leases].reverse()) await releaseLease(db,lease,undefined,lease===leases[0]?cooldown:0);
      }
  }
  return {
    backlog: () => committed(db, tx => subscriptionBacklog(tx, scope)),
    work: c=>work(c),
    async observeHint(c,input,finish){
      const hint=input.envelope.hints[0];
      const dispose=(kind:"review"|"retry")=>c.commit(tx=>finish(tx,{kind}));
      if(!reader||hint?.resource!=="subscription"||!hint.ids.subscription ||
        input.scope.projectId!==scope.projectId||input.scope.environment!==scope.environment||
        hint.environment!==scope.environment) return dispose("review");
      const binding={...scope,accountId:input.accountId,provider:hint.provider,merchantRef:hint.merchantRef};
      // Resolve the original subscription and customer, never an invoice-selected replacement.
      const resolve=async(tx:RepairTx)=>tx.db.selectFrom("subscriptions as s")
          .innerJoin("customer_provider_links as l",j=>j.onRef("l.customer_id","=","s.customer_id").onRef("l.account_id","=","s.account_id")
            .onRef("l.project_id","=","s.project_id").onRef("l.environment","=","s.environment"))
          .select(["s.id","s.customer_id","s.generation","s.state","s.lease_until","s.last_error_code","s.next_reconcile_at","l.remote_id as remote_customer"])
          .where("s.project_id","=",scope.projectId).where("s.environment","=",scope.environment)
          .where("s.account_id","=",input.accountId).where("s.remote_id","=",hint.ids.subscription!)
          .executeTakeFirst();
      const target=await c.commit(async tx=>{
        const row=await resolve(tx),version=await currentCredential(tx,binding);
        return {row,version,now:await tx.readClockTimestamp()};
      });
      if(!target.row || target.version===undefined) return dispose("retry");
      const row=target.row,version=target.version;
      if(hint.ids.customer && hint.ids.customer!==row.remote_customer) return dispose("review");
      if((row.state==="canceled"||row.state==="expired")&&!hint.ids.invoice) return dispose("review");
      if(row.lease_until && row.lease_until>target.now) return "busy";
      // A distinct invoice has its own inbox checkpoint. The shared account/resource
      // admission guard still enforces genuine provider throttling for every hint.
      if(!hint.ids.invoice && row.last_error_code && row.next_reconcile_at && row.next_reconcile_at>target.now) return dispose("retry");
      const owner={...scope,customerId:row.customer_id};
      let completion:Completion|"stale"="retry", admissionDeferred=false;
      // Hints have their own inbox checkpoint; never force the scheduled subscription due.
      const result=await observeResource<SubscriptionLookupOutcome>(db,scope,
        {accountId:binding.accountId,kind:"subscription",originalId:hint.ids.subscription},
        {deadline:input.deadline,reserveMs:1000,signal:input.signal,job:c.job},
        async budget=>{
          // Recheck after admission waits, before contacting the qualified transport.
          const current=await c.commit(async tx=>({
            row:await resolve(tx),version:await currentCredential(tx,binding),now:await tx.readClockTimestamp()
          }));
          if(current.version!==version || current.row?.id!==row.id || current.row.generation!==row.generation ||
            current.row.remote_customer!==row.remote_customer || (current.row.lease_until && current.row.lease_until>current.now)) {
            // Resource ownership changed while waiting for shared admission. No provider read
            // started, so retain the inbox checkpoint and rotate it rather than spend a retry.
            admissionDeferred=true;
            return {kind:"unavailable"};
          }
          if(budget.signal.aborted || Date.now()>=budget.deadline) return {kind:"unavailable"};
          const observation=structuredClone(await reader.lookup({...budget,binding:{...binding},credentialVersion:version,
            subscriptionId:row.id,remoteSubscriptionId:hint.ids.subscription!,...(hint.ids.invoice?{invoiceId:hint.ids.invoice}:{})}));
          return observation.kind==="rate_limited"?observation:
            observation.kind==="none"||observation.kind==="unavailable"?{kind:"unavailable"}:{kind:"verified",value:observation};
        },async(tx,result)=>{
          if(admissionDeferred) return;
          completion=await finish(tx,{kind:"subscription",async apply(t){
            await lockCustomer(t,owner);
            const latest=await resolve(t),now=await t.readClockTimestamp();
            if(!latest || latest.id!==row.id || latest.customer_id!==row.customer_id || latest.remote_customer!==row.remote_customer ||
              latest.generation!==row.generation || (latest.lease_until && latest.lease_until>now) ||
              await currentCredential(t,binding)!==version) throw new RooqxError("OUTCOME_UNKNOWN");
            if(result.kind!=="verified") {
              // An unqualified/unsupported terminal invoice must remain visible for operator review.
              return result.kind==="review" || (result.kind==="unavailable" && hint.ids.invoice &&
                (latest.state==="canceled"||latest.state==="expired"))?"review":"retry";
            }
            const outcome=result.value;
            if(outcome.kind==="lifecycle"){
              if(hint.ids.invoice||outcome.observation.source!=="lookup") return "review";
              await recordSubscriptionLifecycleState(t,{...owner,subscriptionId:row.id},{...outcome.observation,destination:policy.destination});
            }else if(outcome.kind==="renewal"){
              const b=outcome.evidence.billing;
              if(!lookupProvenance(outcome)||!sameBinding(b.binding,binding)||b.remoteSubscriptionId!==hint.ids.subscription||
                b.remoteCustomerId!==row.remote_customer||outcome.target.projectId!==scope.projectId||
                outcome.target.environment!==scope.environment||outcome.target.customerId!==owner.customerId||
                outcome.target.subscriptionId!==row.id||(hint.ids.invoice && b.invoiceRef!==hint.ids.invoice)) return "review";
              // Domain validation may discover contradictory immutable terms after partial writes.
              // Roll those writes back before retaining the inbox's named verification review.
              await sql`SAVEPOINT subscription_hint`.execute(t.db);
              try {
                const applied=await applyRecoveredBillingEvidence(t,outcome.target,outcome.evidence,policy);
                await sql`RELEASE SAVEPOINT subscription_hint`.execute(t.db);
                if(await currentCredential(t,binding)!==version) throw new RooqxError("OUTCOME_UNKNOWN");
                if(applied.kind==="capture") return applied.settlement.disposition==="fulfilled"?"processed":"review";
                if(applied.kind==="failure") return applied.caseId?"review":"processed";
                return "retry";
              }catch(error){
                if(!(error instanceof RooqxError)||!["VALIDATION_ERROR","IDEMPOTENCY_CONFLICT"].includes(error.code)) throw error;
                await sql`ROLLBACK TO SAVEPOINT subscription_hint`.execute(t.db);
                await sql`RELEASE SAVEPOINT subscription_hint`.execute(t.db);
                return "review";
              }
            }else return "retry";
            if(await currentCredential(t,binding)!==version) throw new RooqxError("OUTCOME_UNKNOWN");
            return "processed";
          }});
        });
      return result==="busy"||admissionDeferred?"busy":completion;
    }
  };
}
