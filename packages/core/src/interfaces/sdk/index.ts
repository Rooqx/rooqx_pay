import {hookPartition} from "../../orchestration/reconciliation/ownership";
import { createHash,randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
import { z } from "zod";
import { assertAllowedDestination } from "../../foundation/config";
import { RooqxError } from "../../foundation/errors";
import { isSupportedCurrency } from "../../foundation/money";
import { createDatabaseClientFromConfig } from "../../infra/database/client";
import { toPublicSafeInteger } from "../../infra/database/codecs";
import type { DatabaseSchema,JsonValue } from "../../infra/database/schema";
import { runTransaction,type DatabaseTransaction } from "../../infra/database/transaction";
import { generateUuidV7 } from "../../infra/database/uuid";
import { resolveCustomer,type CustomerRef } from "../../domain/customers";
import { approveRevision,createOrder,hasReceipt,lockCheckout,lockCustomer,openCheckout,validateTerms } from "../../domain/checkout/orders";
import { balance,grant,history,publicBalance,spend } from "../../domain/credits/ledger";
import { check,list } from "../../domain/entitlements";
import { cancelSubscription,extendTrial,readPlanRevision,readSubscriptionLifecycle,startTrial } from "../../domain/subscriptions";
import { createRefundService,type Refund } from "../../domain/refunds";
import { pollHooks } from "../../orchestration/hooks";
import { claimCommand,completeLocalCommand } from "../../orchestration/idempotency/commands";
import { checkoutCapabilityDigest,createStatusReader } from "../../orchestration/reconciliation/status";
import { webhookHandler } from "../http/webhooks";
import { persistDelivery } from "../../orchestration/webhooks/inbox";
import { createRecoveryHandlers } from "../http/recovery";
import { adapters } from "../http";
import { createCheckoutStart } from "../hosted-checkout/start";
import { checkoutHandlers } from "../http/checkout";
import { adminHandlers } from "../http/admin";
import type { AuthorityResult,CheckoutInput,Currency,CustomerSource,Pay,PayConfig,ProviderId,Receipt,Subscription } from "../../types";
import { sdkConfig } from "./config";
import { cancelSchema,checkoutSchema,creditSchema,customerPage,extensionSchema,grantSchema,invalid,key,opaque,parse,
  refundGetSchema,refundListSchema,refundSchema,sessionSchema,snapshot,subscriptionSchema,trialSchema,unsupported,uuid,nonnegative } from "./validation";

type Tx=DatabaseTransaction<DatabaseSchema>;
// A blocked domain claim may itself commit audit or review state. Return the
// error after the transaction commits rather than rolling that evidence back.
class CommandBlocked {
  constructor(readonly error:RooqxError) {}
}
const asNumber=(s:string|bigint)=>toPublicSafeInteger(typeof s==="bigint"?s:BigInt(s));
function castCurrency(value:string):Currency {if(!isSupportedCurrency(value)) return invalid();return value;}
function refundDto(r:Refund) {return {id:r.id,paymentId:r.payment_id,amountMinor:asNumber(r.amount_minor),currency:castCurrency(r.currency),status:r.status};}
function subscriptionDto(r:Awaited<ReturnType<typeof readSubscriptionLifecycle>>):Subscription {
  return {subscriptionId:r.subscriptionId,state:r.state,planKey:r.planKey,hasAccess:r.hasAccess,autoRenew:r.autoRenew,
    trialEnd:r.trialEnd,paidThrough:r.paidThrough,cancelAt:r.cancelAt,coverageKind:r.coverageKind};
}
function guarded<T>(work:()=>Promise<T>):Promise<T> {
  return Promise.resolve().then(work).catch(e=>{throw e instanceof RooqxError?new RooqxError(e.code):new RooqxError("INTERNAL_ERROR");});
}

/** Server-only scoped composition. Checkout preparation never dispatches except explicit trusted redirect with an installed protected test binding.
 * Every SDK call reauthorizes the exact customer and business intent before a transaction. */
export function createPay(input:PayConfig):Pay {
  if(typeof window!=="undefined") return unsupported();
  let c:ReturnType<typeof sdkConfig>;
  try {c=sdkConfig(input);} catch(e) {throw new RooqxError(e instanceof RooqxError?e.code:"VALIDATION_ERROR");}
  const {config,scope}=c;
  const db=createDatabaseClientFromConfig<DatabaseSchema>(config);
  const shutdown=new AbortController();
  async function ready(tx:Tx) {
    if(shutdown.signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
    const r=await sql<{ready:boolean}>`SELECT ${sql.id(db.schema,"privacy_ready")}(
      ${scope.projectId}::uuid,${scope.environment},${c.scopeEpoch.installationId},${c.scopeEpoch.readinessNonce}::uuid,false,false) AS ready`.execute(tx.db);
    if(r.rows[0]?.ready!==true) throw new RooqxError("OUTCOME_UNKNOWN");
  }
  async function tx<T>(work:(t:Tx)=>Promise<T>) {
    const r=await runTransaction(db,async t=>{
      await ready(t);
      try{return await work(t);}catch(e){if(e instanceof CommandBlocked)return e;throw e;}
    });
    if(r.status!=="committed") throw r.error;
    if(r.value instanceof CommandBlocked) throw r.value.error;
    return r.value;
  }
  async function auth(operation:string,identity:CustomerSource,intent:unknown) {
    if(shutdown.signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
    // The host callback is deliberately outside locks and receives a detached snapshot.
    let result:AuthorityResult|null;
    try {result=await c.authorize({operation,...scope,identity:structuredClone(identity),intent:structuredClone(intent)});}
    catch {return invalid();}
    const safe=snapshot(result) as AuthorityResult|null;
    if(!safe || Object.keys(safe).length!==4 || safe.projectId!==scope.projectId||safe.environment!==scope.environment||
      !isDeepStrictEqual(safe.identity,identity)) return invalid();
    const actor=parse(opaque,safe.actorId);
    if(identity.customer) {
      if(!c.resolveCustomer) return invalid();
      let found:unknown;
      try {found=snapshot(await c.resolveCustomer(identity.customer.externalId));}catch{return invalid();}
      if(!isDeepStrictEqual(found,identity.customer)) return invalid();
    }
    return {identity,actor};
  }
  async function owner(t:Tx,identity:CustomerSource):Promise<CustomerRef> {
    const requested=identity.customer?{externalId:identity.customer.externalId}:{customerId:identity.customerId!};
    return resolveCustomer(t,scope,requested,{scope,identity:requested});
  }
  const scoped=(o:CustomerRef)=>({project_id:o.projectId,environment:o.environment,customer_id:o.customerId});
  async function account(t:Tx,currency:Currency,preferred?:ProviderId) {
    const p=preferred??c.routes.byCurrency?.[currency]??c.routes.fallback;
    if(!p) return unsupported();
    const a=c.map.get(p);
    if(!a) return unsupported();
    const row=await t.db.selectFrom("merchant_provider_accounts").select("id").where("project_id","=",scope.projectId)
      .where("environment","=",scope.environment).where("id","=",a.accountId).where("provider","=",p)
      .where("merchant_ref","=",a.merchantRef).where("verified_at","is not",null).where("disabled_at","is",null).executeTakeFirst();
    if(!row) return unsupported();
    return a;
  }
  async function command(t:Tx,o:CustomerRef,actor:string,operationKind:string,businessKey:string,intent:Record<string,unknown>,
    replay:(id:string)=>Promise<"available"|"expired"|"missing">,work:(id:string)=>Promise<string>) {
    const s={...scope,ownerScope:o.customerId,operationKind};
    const claimed=await claimCommand(t,{...s,keys:{explicit:businessKey},intent:{terms:intent}},
      {authorize:async()=>({scope:s,actorRef:actor}),validateReplay:async(_t,_s,r)=>replay(r.resourceId)});
    if(claimed.kind==="blocked") throw new CommandBlocked(claimed.error);
    if(claimed.kind==="recover") throw new RooqxError("OUTCOME_UNKNOWN");
    if(claimed.kind==="replay") return claimed.result.resourceId;
    return (await completeLocalCommand(t,claimed.lease,(_t,id)=>work(id))).resourceId;
  }
  async function receipt(t:Tx,o:CustomerRef,orderId:string):Promise<Receipt|null> {
    const r=await t.db.selectFrom("purchase_receipts as r")
      .innerJoin("payments as p",j=>j.onRef("p.id","=","r.payment_id").onRef("p.project_id","=","r.project_id").onRef("p.environment","=","r.environment").onRef("p.customer_id","=","r.customer_id").onRef("p.order_id","=","r.order_id"))
      .innerJoin("orders as o",j=>j.onRef("o.id","=","r.order_id").onRef("o.project_id","=","r.project_id").onRef("o.environment","=","r.environment").onRef("o.customer_id","=","r.customer_id"))
      .innerJoin("order_revisions as v",j=>j.onRef("v.id","=","p.revision_id").onRef("v.order_id","=","p.order_id").onRef("v.project_id","=","p.project_id").onRef("v.environment","=","p.environment").onRef("v.customer_id","=","p.customer_id"))
      .select(["r.id","r.payment_id","r.issued_at","p.amount_minor","p.currency","o.external_ref","v.revision"])
      .where("r.project_id","=",o.projectId).where("r.environment","=",o.environment).where("r.customer_id","=",o.customerId)
      .where("r.order_id","=",orderId).where("p.capture_id","is not",null).executeTakeFirst();
    return r?{id:r.id,...scope,customerId:o.customerId,orderReference:r.external_ref,orderRevision:r.revision,
      paymentId:r.payment_id,amountMinor:asNumber(r.amount_minor),currency:castCurrency(r.currency),issuedAt:r.issued_at}:null;
  }
  async function creditMutation(kind:"grant"|"deduct",raw:unknown) {
    const v=kind==="grant"?parse(grantSchema,raw):parse(creditSchema,raw);
    const expires="expiresAt" in v && v.expiresAt instanceof Date?v.expiresAt:null;
    const businessKey=key(v),identity={customerId:v.customerId};
    const a=await auth("credits."+kind,identity,v);
    return tx(async t=>{
      const o=await owner(t,identity);
      const id=await command(t,o,a.actor,"sdk.credits."+kind,businessKey,{units:v.units,reason:v.reason,expiresAt:expires?.toISOString()??null},
        async id=>await t.db.selectFrom("credit_ledger_entries").select("id").where(eb=>eb.and(scoped(o))).where("group_id","=",id).executeTakeFirst()?"available":"missing",
        async id=>{
          const cmd={...o,groupId:id,reason:v.reason};
          if(kind==="grant") await grant(t,cmd,BigInt(v.units),expires);
          else if((await spend(t,cmd,BigInt(v.units))).status==="insufficient") return invalid();
          return id;
        });
      return {groupId:id};
    });
  }
  function readCustomer(customerId:unknown) {return {customerId:parse(uuid,customerId)};}
  async function withCustomer<T>(operation:string,customerId:unknown,intent:unknown,work:(t:Tx,o:CustomerRef)=>Promise<T>) {
    const i=readCustomer(customerId);await auth(operation,i,intent);
    return tx(async t=>work(t,await owner(t,i)));
  }
  async function plan(t:Tx,planId:string) {
    const p=Object.hasOwn(config.plans,planId)?config.plans[planId]:undefined;
    if(!p) return invalid();
    const a=await account(t,p.currency);
    const revision=Object.hasOwn(c.pinnedPlans,planId)?c.pinnedPlans[planId]:undefined;
    if(!revision) return unsupported();
    const r=await readPlanRevision(t,scope,a.accountId,planId,revision);
    if(r.amountMinor!==p.amountMinor||r.currency!==p.currency||r.interval!==p.interval||
      !isDeepStrictEqual([...p.entitlements].sort(),r.features)) return invalid();
    return {p,a,r};
  }
  const refundScope=(v:{customerId:string;paymentId:string})=>({...scope,customerId:v.customerId,paymentId:v.paymentId});
  // Domain service repeats the scope check; authorization is captured per invocation, never ambient.
  const refundService=(v:{customerId:string;paymentId:string})=>createRefundService(db,async(_op,s)=>isDeepStrictEqual(s,refundScope(v)));
  const status=c.statusKey?createStatusReader(db,scope,{rateKey:c.statusKey,pullVerifyOnStatus:false,
    observe:async()=>unsupported()}):undefined;
  const recovery=createRecoveryHandlers({...(c.cronSecret?{cronSecret:c.cronSecret}:{}),...(c.vercelSecret?{vercelSecret:c.vercelSecret}:{}),
    reconcile:async signal=>{
      if(!c.reconcile) return unsupported();
      const cancellation=AbortSignal.any([shutdown.signal,signal]);
      const ensure=()=>{if(cancellation.aborted) throw new RooqxError("OUTCOME_UNKNOWN");};
      ensure();await tx(async()=>undefined);ensure();
      // The installed service owns the 30-second budget, leases, rotation,
      // account cooldowns and restore fencing. Do not install a second sweep.
      const result=await c.reconcile(cancellation);
      ensure();await tx(async()=>undefined);ensure();
      return parse(z.strictObject({processed:nonnegative,healed:nonnegative,skipped:nonnegative,
        remaining:nonnegative.nullable(),durationMs:nonnegative,partialFailures:nonnegative}),result);
    },
    clientIp:request=>c.clientIp?.(request)??invalid(),status:async(token,ip,signal)=>{
      await tx(async()=>undefined);
      if(!status) return unsupported();
      const result=await status(token,ip,signal);
      await tx(async()=>undefined);return result;
    }});
  const endpoints=new Map<string,(request:Request)=>Promise<Response>>();
  for(const [p,endpoint] of c.endpoints) {
    const registration=c.map.get(p)!;
    const binding={...scope,provider:p,accountId:registration.accountId,merchantRef:registration.merchantRef};
    const handle=webhookHandler({...endpoint,binding,persist:async (b,d,e)=>{
      await tx(async()=>undefined);await persistDelivery(db,b,d,e);
    }});
    endpoints.set(p,async request=>{
      await tx(async t=>{
        const row=await t.db.selectFrom("merchant_provider_accounts").select("id").where("project_id","=",scope.projectId)
          .where("environment","=",scope.environment).where("id","=",binding.accountId).where("provider","=",p)
          .where("merchant_ref","=",binding.merchantRef).where("verified_at","is not",null).where("disabled_at","is",null).executeTakeFirst();
        if(!row) return unsupported();
      });
      return handle(request);
    });
  }
  if(c.installed)endpoints.set("stripe",c.installed.webhook);
  const start=c.installed??(c.startBinding?createCheckoutStart(config,scope,c.scopeEpoch,c.startBinding,tx,shutdown.signal):undefined);
  const adminTx=<T>(work:(t:Tx)=>Promise<T>)=>tx(async t=>{
    const value=await work(t);await ready(t);return value;
  });
  const admin=adminHandlers(db,scope,c.installedAdmin,config.appOrigin,c.scopeEpoch.installationId,c.scopeEpoch.readinessNonce,adminTx,shutdown.signal);
  const http=adapters({...recovery,admin,webhooks:endpoints,...(start?{checkout:checkoutHandlers(start)}:{})},config.appOrigin??"http://127.0.0.1");
  const pay:Pay={
    adminHandler:()=>admin,
    checkout:{
      create:raw=>guarded(async()=>{
        const v=parse(checkoutSchema,raw) as unknown as CheckoutInput;
        // The inherited ordinary start refuses every subscription mode. Never manufacture conversion authority.
        if(v.mode==="subscription"||v.presentation==="redirect"&&!start) return unsupported();
        // The offline deployed owner lane is deliberately narrower than local
        // checkout: one-time USD principal, prelinked customer, no guest/cart.
        if(c.installed&&(v.mode!=="payment"||v.customer!==undefined||v.currency!=="USD"||v.order.lineItems!==undefined||
          v.order.shippingMinor!==undefined||v.order.shippingTaxMinor!==undefined))return unsupported();
        if(!config.appOrigin) return invalid();
        const successUrl=assertAllowedDestination(config,v.successUrl),cancelUrl=assertAllowedDestination(config,v.cancelUrl);
        const i:CustomerSource=v.customer?{customer:v.customer}:{customerId:v.customerId};
        const businessKey=key(v,"order:"+createHash("sha256").update(JSON.stringify([v.order.reference,v.order.revision])).digest("hex"));
        const pack=v.mode==="credits"&&v.packId!==undefined?(Object.hasOwn(config.packs,v.packId)?config.packs[v.packId]:undefined):undefined;
        if(v.mode==="credits"&&v.packId!==undefined&&!pack) return invalid();
        const amount=pack?.amountMinor??BigInt(v.amountMinor!),currency=pack?.currency??v.currency!;
        const terms:Record<string,JsonValue>={quoteVersion:v.order.revision};
        if(v.mode==="payment"&&v.features!==undefined) terms.features=[...v.features];
        if(v.mode==="credits") {
          if(v.order.lineItems||v.order.shippingMinor!==undefined||v.order.shippingTaxMinor!==undefined) return invalid();
          if(pack?.expiresInDays!==undefined) return unsupported(); // No stable settlement-relative expiry field in approved terms.
          terms.units=(pack?.creditAmount??BigInt(v.creditAmount!)).toString();terms.reverseUnits=pack?.reversalPolicy!=="retain";
          if(v.packId) terms.packId=v.packId;
        } else if(v.order.lineItems) {
          if(v.order.shippingMinor===undefined||v.order.shippingTaxMinor===undefined) return invalid();
          terms.lineItems=v.order.lineItems.map(l=>({...l,unitAmountMinor:String(l.unitAmountMinor),discountMinor:String(l.discountMinor),taxMinor:String(l.taxMinor)}));
          terms.shippingMinor=String(v.order.shippingMinor);terms.shippingTaxMinor=String(v.order.shippingTaxMinor);terms.allocationVersion=1;
        } else if(v.order.shippingMinor!==undefined||v.order.shippingTaxMinor!==undefined) return invalid();
        validateTerms({mode:v.mode,amountMinor:amount,currency,terms,...(v.order.reservationExpiresAt?{reservationExpiresAt:v.order.reservationExpiresAt}:{})});
        const chosen=v.provider??c.routes.byCurrency?.[currency]??c.routes.fallback;
        const registration=chosen?c.map.get(chosen):undefined;
        if(!registration||c.installed&&registration.provider!=="stripe") return unsupported();
        const a=await auth("checkout.create",i,{...v,approvedAmountMinor:String(amount),approvedCurrency:currency,terms,successUrl,cancelUrl,approvedProvider:registration,commandKey:businessKey,presentation:v.presentation??"hosted_page"});
        // Explicit deployed installation must authenticate its independent
        // ready owner before a new preparation. This grants no send authority.
        if(c.installed)await c.installed.ready();
        const prepared=await tx(async t=>{
          const selected=await account(t,currency,v.provider);
          // Bind all route and destination intent in the immutable order hash, without retaining URLs or contact data.
          terms.policyRef=createHash("sha256").update(JSON.stringify([selected.accountId,selected.provider,successUrl,cancelUrl,v.presentation??"hosted_page"])).digest("hex");
          const approved={mode:v.mode,amountMinor:amount,currency,terms,...(v.order.reservationExpiresAt?{reservationExpiresAt:v.order.reservationExpiresAt}:{})};
          const frozen=validateTerms(approved),o=await owner(t,i);
          if(c.installed){
            const linked=await t.db.selectFrom("customer_provider_links").select("remote_id").where("project_id","=",scope.projectId)
              .where("environment","=",scope.environment).where("account_id","=",selected.accountId).where("customer_id","=",o.customerId).executeTakeFirst();
            if(!linked||!/^cus_[A-Za-z0-9_]{1,120}$/.test(linked.remote_id))return unsupported();
          }
          const sessionId=await command(t,o,a.actor,"sdk.checkout.create",businessKey,{order:v.order.reference,revision:v.order.revision,hash:frozen.hash},
            async id=>{
              const s=await t.db.selectFrom("checkout_sessions").select(["order_id"]).where(eb=>eb.and(scoped(o))).where("id","=",id).executeTakeFirst();
              if(!s) return "missing";
              const context=await lockCheckout(t,{...o,orderId:s.order_id,sessionId:id});
              const now=await t.readClockTimestamp();
              if(context.order.cancelled_at||context.order.hold_reason||await hasReceipt(t,{...o,orderId:s.order_id})||
                context.revision.terms_hash!==frozen.hash) return "expired";
              return context.session.state==="open"&&context.session.expires_at>now&&
                (!context.revision.reservation_expires_at||context.revision.reservation_expires_at>now)?"available":"expired";
            },async()=>{
              await lockCustomer(t,o);
              const order=await t.db.selectFrom("orders").selectAll().where("project_id","=",scope.projectId).where("environment","=",scope.environment)
                .where("external_ref","=",v.order.reference).executeTakeFirst();
              // A replacement revision requires the prior payable attempt to be retired. No SDK shortcut.
              if(order||v.order.revision!==1) throw new RooqxError("IDEMPOTENCY_CONFLICT");
              const orderId=await createOrder(t,o,v.order.reference);
              const revisionId=await approveRevision(t,{...o,orderId},approved);
              const now=await t.readClockTimestamp();
              return openCheckout(t,{...o,orderId},revisionId,new Date(Math.min(now.getTime()+30*60_000,v.order.reservationExpiresAt?.getTime()??Infinity)));
            });
          const token=randomBytes(32).toString("base64url");
          const session=await t.db.selectFrom("checkout_sessions").select(["expires_at","state"]).where(eb=>eb.and(scoped(o))).where("id","=",sessionId).executeTakeFirstOrThrow();
          const now=await t.readClockTimestamp();if(session.state!=="open"||session.expires_at<=now) throw new RooqxError("SESSION_EXPIRED");
          await t.db.insertInto("checkout_tokens").values({id:generateUuidV7(),project_id:scope.projectId,environment:scope.environment,session_id:sessionId,
            token_hash:checkoutCapabilityDigest(token)!,expires_at:session.expires_at,revoked_at:null}).execute();
          return {sessionId,checkoutUrl:config.appOrigin+"/api/pay/checkout/"+token,provider:selected.provider,reference:v.order.reference,token};
        });
        const {token,...created}=prepared;
        if(v.presentation==="redirect") {
          const result=await start!.start(token,"redirect");
          // Never disguise an unresolved start as a fresh provider link.
          return {...created,checkoutUrl:result.state==="redirect"?result.url:created.checkoutUrl,start:result};
        }
        return created;
      }),
      presentation:token=>guarded(()=>start?start.presentation(token):unsupported()),
      getSession:raw=>guarded(async()=>{
        const v=parse(sessionSchema,raw);
        return withCustomer("checkout.getSession",v.customerId,v,async(t,o)=>{
          const s=await t.db.selectFrom("checkout_sessions as s")
            .innerJoin("orders as o",j=>j.onRef("o.id","=","s.order_id").onRef("o.project_id","=","s.project_id").onRef("o.environment","=","s.environment").onRef("o.customer_id","=","s.customer_id"))
            .innerJoin("order_revisions as v",j=>j.onRef("v.id","=","s.revision_id").onRef("v.order_id","=","s.order_id").onRef("v.project_id","=","s.project_id").onRef("v.environment","=","s.environment").onRef("v.customer_id","=","s.customer_id"))
            .select(["s.id","s.order_id","s.state","s.expires_at"]).where("s.project_id","=",scope.projectId).where("s.environment","=",scope.environment)
            .where("s.customer_id","=",o.customerId).where("s.id","=",v.sessionId).where("o.external_ref","=",v.orderReference).where("v.revision","=",v.orderRevision).executeTakeFirst();
          if(!s) return invalid();
          const r=await receipt(t,o,s.order_id);
          return {sessionId:s.id,state:s.state==="open"?(s.expires_at<=await t.readClockTimestamp()?"expired":"pending"):s.state,
            receipt:r?.orderRevision===v.orderRevision?r:null};
        });
      })
    },
    credits:{
      grant:raw=>guarded(()=>creditMutation("grant",raw)),deduct:raw=>guarded(()=>creditMutation("deduct",raw)),
      getBalance:id=>guarded(()=>withCustomer("credits.getBalance",id,{customerId:id},async(t,o)=>publicBalance(await balance(t,o)))),
      getHistory:raw=>guarded(async()=>{
        const v=parse(customerPage,raw);if(v.cursor!==undefined&&!/^(0|[1-9][0-9]{0,18})$/.test(v.cursor)) return invalid();
        return withCustomer("credits.getHistory",v.customerId,v,async(t,o)=>{
          const r=await history(t,o,BigInt(v.cursor??"0"),v.limit??50);
          return {items:r.entries.map(e=>({groupId:e.group_id,sequence:String(e.sequence_no),units:asNumber(e.delta),reason:e.reason_code,kind:e.kind,at:e.effective_at})),
            nextCursor:r.nextCursor===null?null:String(r.nextCursor)};
        });
      })
    },
    subscriptions:{
      startTrial:raw=>guarded(async()=>{
        const v=parse(trialSchema,raw),businessKey=key(v);
        return withCustomer("subscriptions.startTrial",v.customerId,{...v,approvedRevision:c.pinnedPlans[v.planId]??null},async(t,o)=>{
          const {p,a,r}=await plan(t,v.planId);
          const duration=v.days!==undefined?{days:v.days}:v.end!==undefined?{end:v.end}:undefined;
          const id=await startTrial(t,{owner:o,commandKey:businessKey,correlationId:generateUuidV7(),accountId:a.accountId,planKey:v.planId,
            planRevisionId:r.id,kind:"cardless",...(duration?{duration}:{}),...(p.trialDays!==undefined?{configuredDays:p.trialDays}:{})});
          return {subscriptionId:id};
        });
      }),
      extendTrial:raw=>guarded(async()=>{
        const v=parse(extensionSchema,raw),businessKey=key(v),i=readCustomer(v.customerId),a=await auth("subscriptions.extendTrial",i,v);
        const o=await tx(t=>owner(t,i));
        return {status:await extendTrial(db,{owner:o,subscriptionId:v.subscriptionId,commandKey:businessKey,reason:v.reason,actor:a.actor,end:v.end,correlationId:generateUuidV7()})};
      }),
      get:raw=>guarded(async()=>{const v=parse(subscriptionSchema,raw);return withCustomer("subscriptions.get",v.customerId,v,async(t,o)=>subscriptionDto(await readSubscriptionLifecycle(t,o,v.subscriptionId)));}),
      list:raw=>guarded(async()=>{
        const v=parse(customerPage,raw);if(v.cursor!==undefined) parse(uuid,v.cursor);
        return withCustomer("subscriptions.list",v.customerId,v,async(t,o)=>{
          let q=t.db.selectFrom("subscriptions").select("id").where(eb=>eb.and(scoped(o))).orderBy("id").limit((v.limit??50)+1);
          if(v.cursor) q=q.where("id",">",v.cursor);
          const rows=await q.execute(),page=rows.slice(0,v.limit??50),items=[];
          for(const row of page) items.push(subscriptionDto(await readSubscriptionLifecycle(t,o,row.id)));
          return {items,nextCursor:rows.length>page.length?page.at(-1)!.id:null};
        });
      }),
      cancel:raw=>guarded(async()=>{
        const v=parse(cancelSchema,raw),businessKey=key(v),i=readCustomer(v.customerId),a=await auth("subscriptions.cancel",i,v);
        const o=await tx(t=>owner(t,i));
        return {status:await cancelSubscription(db,{owner:o,subscriptionId:v.subscriptionId,commandKey:businessKey,reason:v.reason,actor:a.actor,
          mode:v.mode??"period_end",correlationId:generateUuidV7()})};
      })
    },
    entitlements:{
      check:(id,feature)=>guarded(async()=>{parse(opaque,feature);const i=readCustomer(id);await auth("entitlements.check",i,{featureKey:feature});return check(db,await tx(t=>owner(t,i)),feature);}),
      list:id=>guarded(async()=>{const i=readCustomer(id);await auth("entitlements.list",i,i);const r=await list(db,await tx(t=>owner(t,i)));return {features:r.features,spendableCredits:asNumber(r.spendableCredits)};})
    },
    refunds:{
      create:raw=>guarded(async()=>{
        const v=parse(refundSchema,raw),businessKey=key(v),i=readCustomer(v.customerId),a=await auth("refunds.create",i,v);
        const p=await tx(async t=>{const o=await owner(t,i);return t.db.selectFrom("payments").select("currency").where(eb=>eb.and(scoped(o))).where("id","=",v.paymentId).executeTakeFirst();});
        if(!p) return invalid();
        return refundDto(await refundService(v).create({...refundScope(v),businessKey,currency:p.currency,reason:v.reason,actorRef:a.actor,destination:"sdk",
          ...(v.amountMinor!==undefined?{amountMinor:BigInt(v.amountMinor)}:{}),...(v.revokeCredits!==undefined?{reverseUnits:v.revokeCredits}:{}),
          ...(v.items?{items:v.items}:{}),...(v.shippingMinor!==undefined?{shippingMinor:BigInt(v.shippingMinor)}:{}),...(v.shippingTaxMinor!==undefined?{shippingTaxMinor:BigInt(v.shippingTaxMinor)}:{})}));
      }),
      get:raw=>guarded(async()=>{const v=parse(refundGetSchema,raw);await auth("refunds.get",readCustomer(v.customerId),v);await tx(async()=>undefined);
        return refundDto(await refundService(v).get(refundScope(v),v.refundId));}),
      list:raw=>guarded(async()=>{
        const v=parse(refundListSchema,raw);if(v.cursor!==undefined) parse(uuid,v.cursor);
        return withCustomer("refunds.list",v.customerId,v,async(t,o)=>{
          const payment=await t.db.selectFrom("payments").select("id").where(eb=>eb.and(scoped(o))).where("id","=",v.paymentId).executeTakeFirst();if(!payment) return invalid();
          let q=t.db.selectFrom("refunds").selectAll().where(eb=>eb.and(scoped(o))).where("payment_id","=",v.paymentId).orderBy("id").limit((v.limit??50)+1);
          if(v.cursor) q=q.where("id",">",v.cursor);
          const rows=await q.execute(),page=rows.slice(0,v.limit??50);
          return {items:page.map(refundDto),nextCursor:rows.length>page.length?page.at(-1)!.id:null};
        });
      })
    },
    ...http,
    deliverHooks:signal=>guarded(async()=>{
      await tx(async()=>undefined);
      const handler=c.hook?.onPaymentSucceeded;
      if(!handler) return unsupported();
      const keys=await tx(t=>t.db.selectFrom("hook_deliveries").select("delivery_key")
        .where("project_id","=",scope.projectId).where("environment","=",scope.environment).where("destination","=","sdk").where("receipt_id","is not",null).where(hookPartition("hook_deliveries",scope))
        .where(sql<string>`envelope->>'kind'`,"=","onPaymentSucceeded")
        .where(eb=>eb.or([eb.and([eb("state","in",["pending","failed"]),eb.or([eb("next_reconcile_at","is",null),eb("next_reconcile_at","<=",sql<Date>`clock_timestamp()`)])]),
          eb.and([eb("state","=","claimed"),eb.or([eb("lease_until","is",null),eb("lease_until","<=",sql<Date>`clock_timestamp()`)])])]))
        .orderBy("id").limit(25).execute());
      const deadline=Date.now()+16000,stop=AbortSignal.any([shutdown.signal,...(signal?[signal]:[])]);
      const counts={delivered:0,failed:0,deadLetter:0};
      for(const item of keys) {
        if(stop.aborted||Date.now()+6000>=deadline) break;
        await tx(async()=>undefined);
        const result=await pollHooks(db,{...scope,limit:1,deadline,signal:stop,deliveryKey:item.delivery_key},
        new Map([["sdk",async delivery=>{
          // Re-load the authoritative receipt; the durable outbox is not a client-provided receipt.
          const e=delivery.envelope;
          if(!e||typeof e!=="object"||Array.isArray(e)||e.kind!=="onPaymentSucceeded"||
             typeof e.customerId!=="string"||typeof e.orderId!=="string"||!delivery.receiptId||
             e.projectId!==scope.projectId||e.environment!==scope.environment) return unsupported();
          const customerId=parse(uuid,e.customerId),orderId=parse(uuid,e.orderId);
          const r=await tx(t=>receipt(t,{...scope,customerId},orderId));
          if(!r||r.id!==delivery.receiptId||r.paymentId!==e.paymentId) return invalid();
          await handler(r);
        }]]));
      counts.delivered+=result.delivered;counts.failed+=result.failed;counts.deadLetter+=result.deadLetter;
      }
      return counts;
    }),
    async close(){shutdown.abort();start?.close();await db.close();}
  };
  return Object.freeze(pay);
}
