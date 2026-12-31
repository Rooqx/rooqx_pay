import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { sql } from "kysely";
import { createCanonicalMoney } from "../../foundation/money";
import { routeProvider } from "../../infra/providers/router";
import { selectCredential } from "../../infra/vault/eligibility";
import { originalRoute,sameRoute } from "../../domain/payments/route";
import { stripe,stripeRequestDigest,STRIPE_API_VERSION } from "../../infra/providers/stripe";
import type { ProviderRequest } from "../../infra/providers/contract";
import { appendFact,lockAttemptPayments } from "../../domain/payments/records";
import { assertAllowedDestination,readSecretBytes,type ValidatedRooqxConfig } from "../../foundation/config";
import { RooqxError } from "../../foundation/errors";
import { isSupportedCurrency } from "../../foundation/money";
import { lockCheckout,hasReceipt,validateStoredRevision,validateTerms,type SessionScope,type CheckoutTx } from "../../domain/checkout/orders";
import { claimCheckout,saveCheckoutResponse,markCheckoutUncertain,type StartResult } from "../../domain/checkout/attempts";
import { canRedirect } from "../../domain/checkout/policy";
import { checkoutCapabilityDigest } from "../../orchestration/reconciliation/status";
import { hashIntent } from "../../orchestration/idempotency/intent";
import type { JsonValue } from "../../infra/database/schema";
import type { SecretContext } from "../../infra/vault/cipher";
import type { CheckoutApprovalLookup,CheckoutPresentation,CheckoutStartResult,Currency,Environment } from "../../types";
import { parse,opaque,uuid } from "../sdk/validation";
import type { checkoutBinding } from "./config";
import { checkProof,formProof,FORM_LIFETIME_MS,providerUrl,redirectCipher } from "./security";

const denied=():never=>{throw new RooqxError("VALIDATION_ERROR");};
const unavailable=():never=>{throw new RooqxError("UNSUPPORTED_CAPABILITY");};
// A public SDK result must be detached; never share mutable redirect state.
const pending=():CheckoutStartResult=>({state:"pending"});
const approvedSchema=z.strictObject({
  projectId:uuid,environment:z.enum(["test","live"]),customerId:uuid,sessionId:uuid,
  orderReference:opaque,orderRevision:z.number().int().positive(),actorId:opaque,commandKey:opaque,
  mode:z.enum(["payment","credits"]),amountMinor:z.string().regex(/^[1-9][0-9]{0,18}$/),
  currency:z.string().refine(isSupportedCurrency),terms:z.record(z.string(),z.unknown()),reservationExpiresAt:z.date().nullable(),
  account:z.strictObject({provider:z.enum(["stripe","paystack","flutterwave"]),accountId:uuid,merchantRef:opaque}),
  successUrl:z.string().max(512),cancelUrl:z.string().max(512),presentation:z.enum(["hosted_page","custom","redirect"])
});
const responseSchema=z.strictObject({
  remoteSessionId:opaque,remoteIntentId:opaque.optional(),remoteItemId:opaque.optional(),url:z.string().max(2048),expiresAt:z.date()
});
type Approval=z.infer<typeof approvedSchema>;
type Transaction=<T>(work:(tx:CheckoutTx)=>Promise<T>)=>Promise<T>;
type Scope={projectId:string;environment:Environment};
/** Private owner-only binding created by the authenticated host, never from
 * PayConfig. All remote authority resides in that process. */
export interface InstalledStripeDispatch {
  remoteCustomerId:string;productName:string;qualificationRef:string;
  readApiSecret():string;readSigningSecret():string;verifyWitness():Promise<boolean>;recordResponse(attemptId:string,digest:string,sessionId:string,intentId?:string):boolean;reserveSend(attemptId:string,digest:string):boolean;hasSend(attemptId:string,digest:string):boolean;
}
type Stage={scope:SessionScope;lookup:CheckoutApprovalLookup;digest:Buffer};
const lockScope=(s:SessionScope)=>({project_id:s.projectId,environment:s.environment,customer_id:s.customerId});
function toCurrency(value:string):Currency {if(!isSupportedCurrency(value)) return denied();return value;}

/** Only the installed test-mode binding can enable protected start. All provider
 * mutation I/O occurs after a definite committed domain claim and outside locks. */
export function createCheckoutStart(config:ValidatedRooqxConfig,scope:Scope,epoch:{installationId:string;readinessNonce:string},
    binding:NonNullable<ReturnType<typeof checkoutBinding>>,tx:Transaction,shutdown:AbortSignal,installedStripe?:InstalledStripeDispatch) {
  const origin=config.appOrigin!,signing=Buffer.from(readSecretBytes(config.security.checkoutSigningKey!));
  const q=binding.qualification;
  const merchant={...scope,...q.account};
  const route={method:q.method,region:q.region,apiVersion:q.apiVersion};
  const epochKey=JSON.stringify([scope.projectId,scope.environment,epoch.installationId,epoch.readinessNonce]);
  const cipher=redirectCipher({enabled:true,activeVersion:1,keys:[{version:1,key:config.security.tempDataEncryptionKey!}]},
    epochKey,{masterStatus:()=>binding.isTempKeyActive()===true?"active":"unknown",
      allowsSecret:c=>isDeepStrictEqual(merchant,{projectId:c.projectId,environment:c.environment,accountId:c.accountId,provider:c.provider,merchantRef:c.merchantRef})&&
        c.purpose==="checkout-redirect"&&c.credentialVersion===q.credentialVersion,
      reserveNonce:(fingerprint,nonce)=>binding.reserveNonce(fingerprint,nonce)});
  const cryptoContext=(attemptId:string):SecretContext=>({...merchant,app:epochKey,secretId:attemptId,purpose:"checkout-redirect",credentialVersion:q.credentialVersion});

  // Resolve capability only within the installed scope. Lock customer/order/session
  // before token row, then re-read token validity so revocation cannot win unnoticed.
  async function load(t:CheckoutTx,digest:Buffer) {
    const row=await t.db.selectFrom("checkout_tokens as k").innerJoin("checkout_sessions as s",j=>j.onRef("s.id","=","k.session_id")
      .onRef("s.project_id","=","k.project_id").onRef("s.environment","=","k.environment"))
      .select(["s.id","s.customer_id","s.order_id"]).where("k.project_id","=",scope.projectId)
      .where("k.environment","=",scope.environment).where("k.token_hash","=",digest).executeTakeFirst();
    if(!row) return denied();
    const target={...scope,customerId:row.customer_id,orderId:row.order_id,sessionId:row.id};
    const context=await lockCheckout(t,target);
    const token=await t.db.selectFrom("checkout_tokens").selectAll().where("project_id","=",scope.projectId)
      .where("environment","=",scope.environment).where("session_id","=",target.sessionId).where("token_hash","=",digest).forUpdate().executeTakeFirst();
    // Recheck the installation after lock waits, not only on transaction entry.
    const readiness=await sql<{ready:boolean}>`SELECT ${sql.id(t.schema,"privacy_ready")}(${scope.projectId}::uuid,
      ${scope.environment},${epoch.installationId},${epoch.readinessNonce}::uuid,false,false) AS ready`.execute(t.db);
    if(readiness.rows[0]?.ready!==true||shutdown.aborted) return unavailable();
    const now=await t.readClockTimestamp();
    if(!token||token.revoked_at||token.expires_at<=now) return denied();
    const lookup:CheckoutApprovalLookup={...scope,customerId:target.customerId,sessionId:target.sessionId,
      orderReference:context.order.external_ref,orderRevision:context.revision.revision};
    return {...context,target,lookup,now,token};
  }
  type Loaded=Awaited<ReturnType<typeof load>>;
  function digestOf(token:string) {
    if(typeof token!=="string") return denied();
    const d=checkoutCapabilityDigest(token);if(!d) return denied();return d;
  }
  async function state(t:CheckoutTx,c:Loaded):Promise<CheckoutPresentation["state"]> {
    if(await hasReceipt(t,c.target)||c.session.state==="completed") return "completed";
    if(c.order.cancelled_at||c.session.state==="cancelled") return "cancelled";
    if(c.session.state==="expired"||c.session.expires_at<=c.now||
      (c.revision.reservation_expires_at&&c.revision.reservation_expires_at<=c.now)) return "expired";
    if(c.order.hold_reason||c.revision.mode==="subscription"||installedStripe&&c.revision.mode!=="payment") return "pending";
    const attempts=await t.db.selectFrom("provider_transactions").select(["state","session_id","redirect_expires_at","conversion_trial_claim_id"])
      .where(eb=>eb.and(lockScope(c.target))).where("order_id","=",c.target.orderId).execute();
    if(attempts.some(a=>a.conversion_trial_claim_id!=null)) return "pending";
    const open=attempts.find(a=>["sending","uncertain","review","usable","prepared"].includes(a.state));
    if(!open||open.state==="prepared"&&open.session_id===c.target.sessionId||
      open.session_id===c.target.sessionId&&canRedirect(c.session.state,c.session.expires_at,open.state,open.redirect_expires_at,c.now)) return "ready";
    return "pending";
  }
  function cutoff(c:Loaded) {
    return Math.min(c.token.expires_at.getTime(),c.session.expires_at.getTime(),c.revision.reservation_expires_at?.getTime()??Infinity);
  }
  async function presentation(token:string):Promise<CheckoutPresentation> {
    const digest=digestOf(token);
    return tx(async t=>{
      const c=await load(t,digest);const terms=validateStoredRevision(c.revision);
      const status=await state(t,c);
      const result:CheckoutPresentation={state:status,amountMinor:c.revision.amount_minor,currency:toCurrency(c.revision.currency),brand:binding.brand};
      if(c.revision.mode==="credits"&&typeof terms.units==="string") result.creditUnits=terms.units;
      if(Array.isArray(terms.lineItems)) {
        result.items=terms.lineItems.map(line=>{
          const item=line as Record<string,JsonValue>;
          return {label:String(item.sku??item.productRef),quantity:Number(item.quantity),
            unitAmountMinor:String(item.unitAmountMinor),discountMinor:String(item.discountMinor),taxMinor:String(item.taxMinor)};
        });
        result.shippingMinor=String(terms.shippingMinor);result.shippingTaxMinor=String(terms.shippingTaxMinor);
      }
      if(status==="ready") result.form={action:"/api/pay/checkout/"+token+"/start",
        proof:formProof(signing,digest,c.target.sessionId,epochKey,Math.min(c.now.getTime()+FORM_LIFETIME_MS,cutoff(c)))};
      return result;
    });
  }

  async function validate(t:CheckoutTx,c:Loaded,a:Approval,presentation:"browser"|"redirect",proof:string|undefined,digest:Buffer) {
    if(installedStripe&&(a.mode!=="payment"||a.currency!=="USD"||Array.isArray(a.terms.lineItems)))return denied();
    if(!isDeepStrictEqual(c.lookup,{projectId:a.projectId,environment:a.environment,customerId:a.customerId,
        sessionId:a.sessionId,orderReference:a.orderReference,orderRevision:a.orderRevision})||
      !isDeepStrictEqual(a.account,q.account)||a.mode!==c.revision.mode||a.amountMinor!==c.revision.amount_minor||
      a.currency!==c.revision.currency||a.currency!==q.currency||a.orderRevision!==1||
      BigInt(a.amountMinor)<BigInt(q.minMinor)||BigInt(a.amountMinor)>BigInt(q.maxMinor)||
      c.session.state!=="open"||c.session.closed_at!==null||c.session.completed_at!==null||cutoff(c)<=c.now.getTime()||c.order.cancelled_at||c.order.hold_reason||await hasReceipt(t,c.target)||
      (presentation==="redirect"?a.presentation!=="redirect":a.presentation==="redirect")||
      Date.parse(q.validUntil)<=c.now.getTime()||binding.isTempKeyActive()!==true) return denied();
    if(presentation==="browser"&&(!proof||!checkProof(signing,digest,c.target.sessionId,epochKey,proof,c.now.getTime(),cutoff(c)))) return denied();
    const success=assertAllowedDestination(config,a.successUrl),cancel=assertAllowedDestination(config,a.cancelUrl);
    // Merchant return paths may not contain capability endpoints. Only
    // registered ordinary merchant destinations go to the provider.
    if([success,cancel].some(u=>/^\/api\/pay(?:\/|$)/.test(new URL(u).pathname))) return denied();
    const policyRef=createHash("sha256").update(JSON.stringify([q.account.accountId,q.account.provider,success,cancel,a.presentation])).digest("hex");
    const stored=validateStoredRevision(c.revision);
    // Host terms are independently persisted without policyRef; recompute the
    // exact Task 035 digest and compare the full validated immutable revision.
    if(Object.hasOwn(a.terms,"policyRef")||stored.policyRef!==policyRef||
      !isDeepStrictEqual(c.revision.reservation_expires_at,a.reservationExpiresAt)) return denied();
    const frozen=validateTerms({mode:a.mode,amountMinor:BigInt(a.amountMinor),currency:a.currency,
      terms:{...a.terms as Record<string,JsonValue>,policyRef},...(a.reservationExpiresAt?{reservationExpiresAt:a.reservationExpiresAt}:{})});
    if(frozen.hash!==c.revision.terms_hash) return denied();
    const latest=await t.db.selectFrom("order_revisions").select("id").where(eb=>eb.and(lockScope(c.target)))
      .where("order_id","=",c.target.orderId).orderBy("revision","desc").executeTakeFirst();
    if(latest?.id!==c.revision.id) return denied();
    // Check the original completed SDK command and actor without re-claiming it
    // or acquiring its lock in reverse order. Both are immutable history.
    const command=await t.db.selectFrom("idempotency_keys").selectAll().where("project_id","=",scope.projectId)
      .where("environment","=",scope.environment).where("owner_scope","=",c.target.customerId)
      .where("operation_kind","=","sdk.checkout.create").where("business_key","=",a.commandKey)
      .where("resource_id","=",c.target.sessionId).where("state","=","completed").where("outcome","=","applied").executeTakeFirst();
    if(!command||command.request_hash!==hashIntent({terms:{order:a.orderReference,revision:a.orderRevision,hash:frozen.hash}},command.hash_version)) return denied();
    const actor=await t.db.selectFrom("audit_logs").select("id").where("project_id","=",scope.projectId)
      .where("environment","=",scope.environment).where("command_ref","=",command.id).where("resource_ref","=",c.target.sessionId)
      .where("action","=","command.complete").where("outcome","=","applied").where("actor_ref","=",a.actorId).executeTakeFirst();
    if(!actor) return denied();
    const account=await t.db.selectFrom("merchant_provider_accounts").select("id").where("project_id","=",scope.projectId)
      .where("environment","=",scope.environment).where("id","=",q.account.accountId).where("provider","=",q.account.provider)
      .where("merchant_ref","=",q.account.merchantRef).where("verified_at","is not",null).where("disabled_at","is",null).executeTakeFirst();
    const credential=await t.db.selectFrom("credential_versions").selectAll().where("project_id","=",scope.projectId)
      .where("environment","=",scope.environment).where("account_id","=",q.account.accountId).where("purpose","=","api")
      .where("version","=",q.credentialVersion).where("source","=",q.credentialSource).executeTakeFirst();
    if(!account||!credential||!credential.activated_at||credential.activated_at>c.now||credential.revoked_at||
      credential.valid_until&&credential.valid_until<=c.now) return unavailable();
    // Match independently installed credential evidence, including source/version;
    // the ordinary claim also rechecks the credential metadata before allocation.
    selectCredential(merchant,"api",[{binding:merchant,purpose:"api",version:credential.version,source:credential.source,
      activatedAt:credential.activated_at,validUntil:credential.valid_until,revokedAt:credential.revoked_at}],
      [q.credentialEvidence],c.now,q.credentialVersion);
    // Use the shared router for eligibility, amount and pinned rail restrictions.
    // This placeholder is never persisted or sent; only claimCheckout allocates a real reference.
    routeProvider([{scope:{provider:q.account.provider,merchantRef:q.account.merchantRef,environment:scope.environment,apiVersion:q.apiVersion},
      startsEnabled:true,capabilities:[{operation:"initializeCheckout",method:q.method,region:q.region,apiVersion:q.apiVersion,
        currency:toCurrency(q.currency),minMinor:BigInt(q.minMinor),maxMinor:BigInt(q.maxMinor),endpoints:q.endpoints}]}],config.routing,
      {operation:"initializeCheckout",environment:scope.environment,reference:"rqx-pay-"+"0".repeat(32),override:q.account.provider,
        method:q.method,region:q.region,amount:createCanonicalMoney(BigInt(a.amountMinor),toCurrency(a.currency))});
    const marked=await t.db.selectFrom("provider_transactions").select("id").where(eb=>eb.and(lockScope(c.target)))
      .where("order_id","=",c.target.orderId).where("conversion_trial_claim_id","is not",null).executeTakeFirst();
    if(marked) return unavailable();
    return {success,cancel,deadline:new Date(Math.min(cutoff(c),Date.parse(q.validUntil),credential.valid_until?.getTime()??Infinity))};
  }

  // A form proof authorizes only this invocation; its own cutoff limits
  // dispatch/response admission, not the lifetime of the saved provider URL.
  const admissionDeadline=(deadline:Date,kind:"browser"|"redirect",proof:string|undefined)=>
    new Date(Math.min(deadline.getTime(),kind==="browser"?Number(proof?.split(".")[0]):Infinity));
  const remaining=(deadline:Date,now:number,started:bigint)=>
    deadline.getTime()-now-Number((process.hrtime.bigint()-started+999999n)/1000000n);
  // Recheck time and readiness after lock waits and bounded DB work. A stale
  // proof/credential cannot be made current by an earlier transaction read.
  async function fresh(t:CheckoutTx,c:Loaded,kind:"browser"|"redirect",proof:string|undefined,digest:Buffer,deadline:Date) {
    const readiness=await sql<{ready:boolean}>`SELECT ${sql.id(t.schema,"privacy_ready")}(${scope.projectId}::uuid,
      ${scope.environment},${epoch.installationId},${epoch.readinessNonce}::uuid,false,false) AS ready`.execute(t.db);
    const now=await t.readClockTimestamp();
    if(readiness.rows[0]?.ready!==true||shutdown.aborted||binding.isTempKeyActive()!==true||!Number.isFinite(deadline.getTime())||deadline<=now||cutoff(c)<=now.getTime()||
      kind==="browser"&&(!proof||!checkProof(signing,digest,c.target.sessionId,epochKey,proof,now.getTime(),cutoff(c)))) return denied();
    return now;
  }
  type ApprovalWork<T>=(t:CheckoutTx,c:Loaded,approved:Awaited<ReturnType<typeof validate>>)=>Promise<T>;
  // Re-read the scoped core state under its existing canonical locks. This
  // performs no host or provider I/O and never obtains a new send claim.
  async function checked<T>(stage:Stage,presentation:"browser"|"redirect",proof:string|undefined,
      approval:Approval,work:ApprovalWork<T>):Promise<T> {
    return tx(async t=>{
      const c=await load(t,stage.digest);
      if(!isDeepStrictEqual(c.target,stage.scope)) return denied();
      const terms=await validate(t,c,approval,presentation,proof,stage.digest);
      return work(t,c,terms);
    });
  }
  // The host surrounds the callback with its persisted approval/reservation lock.
  // Capture a detached approval and result inside use(), never the wrapper's
  // return value. A failed, duplicated or unawaited callback cannot send.
  async function approved<T>(stage:Stage,presentation:"browser"|"redirect",proof:string|undefined,
      work:ApprovalWork<T>):Promise<{approval:Approval;result:T}> {
    let count=0,accepted:{approval:Approval;result:T}|undefined,active=true;
    try {
      await binding.withApproval(Object.freeze({...stage.lookup}),async raw=>{
        if(!active||++count!==1||!raw) return denied();
        const approval=parse(approvedSchema,raw);
        const result=await checked(stage,presentation,proof,approval,work);
        accepted={approval,result};
      });
    } finally {active=false;}
    if(count!==1||!accepted||accepted.result===undefined) return denied();
    return accepted;
  }
  const attemptById=(t:CheckoutTx,c:Loaded,id:string)=>t.db.selectFrom("provider_transactions").selectAll()
    .where(eb=>eb.and(lockScope(c.target))).where("order_id","=",c.target.orderId)
    .where("revision_id","=",c.revision.id).where("session_id","=",c.target.sessionId)
    .where("account_id","=",q.account.accountId).where("credential_version","=",q.credentialVersion).where("id","=",id);
  async function routeMatches(t:CheckoutTx,c:Loaded,attemptId:string) {
    const payment=await t.db.selectFrom("payments").selectAll().where(eb=>eb.and(lockScope(c.target)))
      .where("order_id","=",c.target.orderId).where("attempt_id","=",attemptId).where("account_id","=",q.account.accountId).executeTakeFirst();
    if(!payment) return false;
    const saved=await originalRoute(t,payment,merchant);
    return saved!==null&&sameRoute(saved,route);
  }
  async function usable(stage:Stage,presentation:"browser"|"redirect",proof:string|undefined,id:string,cancellation:AbortSignal):Promise<CheckoutStartResult> {
    try {
      const readUsable:ApprovalWork<{url:string;deadline:Date;now:number}|null>=async(t,c,terms)=>{
        // Preserve the domain lock order before inspecting a reusable result.
        if(!(await lockAttemptPayments(t,c.target,id)).length) return null;
        const a=await attemptById(t,c,id).forUpdate().executeTakeFirst();
        if(!a||!a.redirect_ciphertext||!await routeMatches(t,c,id)||!canRedirect(c.session.state,c.session.expires_at,a.state,a.redirect_expires_at,c.now)) return null;
        if(installedStripe){
          const linked=await t.db.selectFrom("customer_provider_links").select("remote_id").where("project_id","=",scope.projectId)
            .where("environment","=","test").where("account_id","=",q.account.accountId).where("customer_id","=",c.target.customerId).executeTakeFirst();
          if(linked?.remote_id!==installedStripe.remoteCustomerId||a.request_key!==a.reference)return null;
          const base:ProviderRequest={provider:"stripe",merchantRef:q.account.merchantRef,environment:"test",apiVersion:STRIPE_API_VERSION,
            reference:a.reference,operation:"initializeCheckout",operationId:a.id,providerRequestKey:a.reference,
            region:"US",method:"card",amount:createCanonicalMoney(BigInt(c.revision.amount_minor),"USD")};
          const digest=stripeRequestDigest(base,{successUrl:terms.success,cancelUrl:terms.cancel,productName:installedStripe.productName,customerId:linked.remote_id});
          const fact=await t.db.selectFrom("payment_events as e").innerJoin("payments as p","p.id","e.payment_id").select("e.facts")
            .where("e.project_id","=",scope.projectId).where("e.environment","=","test").where("e.account_id","=",q.account.accountId)
            .where("e.customer_id","=",c.target.customerId).where("p.attempt_id","=",a.id)
            .where("e.fact_key","=",JSON.stringify(["checkout_dispatch",1,a.id])).where("e.kind","=","checkout_dispatch").executeTakeFirst();
          const f=fact?.facts as Record<string,unknown>|undefined;
          if(!f||f.version!==1||f.digest!==digest||f.operationId!==a.id||f.requestKey!==a.reference||f.qualificationRef!==installedStripe.qualificationRef||
            f.credentialVersion!==q.credentialVersion||!installedStripe.hasSend(a.id,digest))return null;
        }
        const url=providerUrl(cipher.open(cryptoContext(a.id),a.redirect_ciphertext),q.origins);
        const deadline=admissionDeadline(new Date(Math.min(a.redirect_expires_at!.getTime(),terms.deadline.getTime())),presentation,proof);
        const now=await fresh(t,c,presentation,proof,stage.digest,deadline);
        return {url,deadline,now:now.getTime()};
      };
      const authorized=await approved(stage,presentation,proof,readUsable);
      if(!authorized.result||cancellation.aborted) return pending();
      // The host is allowed to finish its approval fence asynchronously.
      // Cancellation, revocation or settlement may have committed in that
      // interval. Revalidate under core locks only, using the same approved
      // snapshot; never emit the earlier URL or call the host again.
      const started=process.hrtime.bigint();
      const ready=await checked(stage,presentation,proof,authorized.approval,readUsable);
      // The final core COMMIT is the redirect decision point. Bound its
      // elapsed interval conservatively; do not use the application wall clock.
      if(!ready||cancellation.aborted||installedStripe&&!await installedStripe.verifyWitness()||remaining(ready.deadline,ready.now,started)<=0) return pending();
      return {state:"redirect",url:ready.url};
    } catch {return pending();}
  }
  async function start(token:string,kind:"browser"|"redirect",proof?:string,signal?:AbortSignal):Promise<CheckoutStartResult> {
    const cancellation=AbortSignal.any([shutdown,...(signal?[signal]:[])]);
    if(cancellation.aborted) return pending();
    const digest=digestOf(token);
    const stage=await tx(async t=>{
      const c=await load(t,digest);
      if(kind==="browser"&&(!proof||!checkProof(signing,digest,c.target.sessionId,epochKey,proof,c.now.getTime(),cutoff(c)))) return denied();
      return {scope:c.target,lookup:c.lookup,digest};
    });
    const {result:claimed}=await approved(stage,kind,proof,async(t,c,terms)=>{
      if(cancellation.aborted) return denied();
      const claim=await claimCheckout(t,{...c.target,binding:merchant,route,credentialVersion:q.credentialVersion});
      let wire:{request:ProviderRequest;terms:{successUrl:string;cancelUrl:string;productName:string;customerId:string};factKey:string}|undefined;
      if(installedStripe&&claim.kind==="dispatch"){
        const customer=await t.db.selectFrom("customer_provider_links").select("remote_id").where("project_id","=",scope.projectId)
          .where("environment","=","test").where("account_id","=",q.account.accountId).where("customer_id","=",c.target.customerId).executeTakeFirst();
        if(customer?.remote_id!==installedStripe.remoteCustomerId||!/^cus_[A-Za-z0-9_]{1,120}$/.test(customer.remote_id))return denied();
        const immutableTerms={successUrl:terms.success,cancelUrl:terms.cancel,productName:installedStripe.productName,customerId:customer.remote_id};
        const base:ProviderRequest={provider:"stripe",merchantRef:q.account.merchantRef,environment:"test",apiVersion:STRIPE_API_VERSION,
          reference:claim.reference,operation:"initializeCheckout",operationId:claim.claim.attemptId,providerRequestKey:claim.reference,
          region:"US",method:"card",amount:createCanonicalMoney(BigInt(claim.amountMinor),"USD")};
        const request={...base,requestDigest:stripeRequestDigest(base,immutableTerms)};
        const [payment]=await lockAttemptPayments(t,c.target,claim.claim.attemptId);if(!payment)return denied();
        const factKey=JSON.stringify(["checkout_dispatch",1,claim.claim.attemptId]);
        await appendFact(t,payment,{key:factKey,kind:"checkout_dispatch",source:"checkout",at:await t.readClockTimestamp(),
          correlationId:claim.claim.owner,facts:{version:1,digest:request.requestDigest,operationId:request.operationId,requestKey:request.providerRequestKey,
            generation:claim.claim.generation,qualificationRef:installedStripe.qualificationRef,credentialVersion:q.credentialVersion}});
        wire={request,terms:immutableTerms,factKey};
      }
      await fresh(t,c,kind,proof,digest,terms.deadline);
      return {claim,terms,wire};
    });
    const claim:StartResult=claimed.claim;
    if(claim.kind==="pending") return pending();
    if(claim.kind==="redirect") return usable(stage,kind,proof,claim.attemptId,cancellation);
    // A second fresh eligibility check may refuse dispatch but never claim
    // again. If a process dies after the claim, the attempt stays blocking.
    try {
      const readGate:ApprovalWork<{success:string;cancel:string;deadline:Date;now:number}>=async(t,c,terms)=>{
        if(!(await lockAttemptPayments(t,c.target,claim.claim.attemptId)).length) return denied();
        const row=await attemptById(t,c,claim.claim.attemptId).forUpdate().executeTakeFirst();
        if(!row||row.state!=="sending"||row.lease_owner!==claim.claim.owner||row.generation!==claim.claim.generation||
          !row.lease_until||row.lease_until<=c.now||!await routeMatches(t,c,row.id)) return denied();
        if(installedStripe){
          const wire=claimed.wire;if(!wire||wire.terms.successUrl!==terms.success||wire.terms.cancelUrl!==terms.cancel||
            stripeRequestDigest(wire.request,wire.terms)!==wire.request.requestDigest)return denied();
          const customer=await t.db.selectFrom("customer_provider_links").select("remote_id").where("project_id","=",scope.projectId)
            .where("environment","=","test").where("account_id","=",q.account.accountId).where("customer_id","=",c.target.customerId).executeTakeFirst();
          if(customer?.remote_id!==wire.terms.customerId)return denied();
          const fact=await t.db.selectFrom("payment_events").select("facts").where("project_id","=",scope.projectId).where("environment","=","test")
            .where("account_id","=",q.account.accountId).where("customer_id","=",c.target.customerId).where("fact_key","=",wire.factKey)
            .where("kind","=","checkout_dispatch").where("correlation_id","=",claim.claim.owner).executeTakeFirst();
          if(!fact||!isDeepStrictEqual(fact.facts,{version:1,digest:wire.request.requestDigest,operationId:wire.request.operationId,
            requestKey:wire.request.providerRequestKey,generation:claim.claim.generation,qualificationRef:installedStripe.qualificationRef,credentialVersion:q.credentialVersion}))return denied();
        }
        const deadline=admissionDeadline(new Date(Math.min(terms.deadline.getTime(),row.lease_until.getTime())),kind,proof);
        const now=await fresh(t,c,kind,proof,digest,deadline);
        return {...terms,deadline,now:now.getTime()};
      };
      const authorized=await approved(stage,kind,proof,readGate);
      if(cancellation.aborted) return pending();
      // A committed claim and prior host-fenced check alone are not permission
      // to send after an asynchronous host release. The final committed core
      // gate rechecks the same approval, token, order, current route, credential,
      // generation and lease. No host callback or new claim follows this gate.
      const started=process.hrtime.bigint();
      const gate=await checked(stage,kind,proof,authorized.approval,readGate);
      if(installedStripe&&!await installedStripe.verifyWitness())return pending();
      const available=remaining(gate.deadline,gate.now,started);
      if(cancellation.aborted||available<=0) return pending();
      const dispatchSignal=AbortSignal.any([cancellation,AbortSignal.timeout(Math.min(available,15000))]);
      // External I/O starts only after the final core gate COMMIT. A
      // cancellation ordered after that decision cannot retract a send;
      // existing settlement/late-evidence guards retain genuine money.
      const raw=installedStripe?await (async()=>{
        const wire=claimed.wire;if(!wire||!binding.isTempKeyActive()||!wire.request.requestDigest||!installedStripe.reserveSend(claim.claim.attemptId,wire.request.requestDigest))return denied();
        if(!await installedStripe.verifyWitness())return denied();
        const scope={provider:"stripe" as const,merchantRef:q.account.merchantRef,environment:"test" as const,apiVersion:STRIPE_API_VERSION};
        const adapter=stripe({scope,capabilities:[{operation:"initializeCheckout",method:"card",region:"US",currency:"USD",
          minMinor:BigInt(q.minMinor),maxMinor:BigInt(q.maxMinor),apiVersion:STRIPE_API_VERSION,endpoints:q.endpoints}],
          credential:{scope,readSecret:installedStripe.readApiSecret},webhookVersion:STRIPE_API_VERSION,readWebhookSecret:installedStripe.readSigningSecret,
          authorize:request=>isDeepStrictEqual(request,wire.request)&&binding.isTempKeyActive()?{request,terms:wire.terms,firstDispatch:true,
            deadlineMs:Date.now()+available,signal:dispatchSignal}:undefined});
        const result=await adapter.initializeCheckout({...wire.request,operation:"initializeCheckout"});
        if(result.observations.length!==1||result.observations[0]?.outcome!=="pending"||!result.checkoutInitiation||!result.hostedUrl||
          result.checkoutInitiation.sessionId!==result.observations[0].ids.session)return denied();
        return {remoteSessionId:result.checkoutInitiation.sessionId,
          ...(result.observations[0].ids.intent?{remoteIntentId:result.observations[0].ids.intent}:{}),
          url:result.hostedUrl,expiresAt:new Date(result.checkoutInitiation.expiresAt)};
      })():await binding.send(Object.freeze({projectId:scope.projectId,environment:"test",account:q.account,
        credentialVersion:q.credentialVersion,reference:claim.reference,amountMinor:claim.amountMinor,currency:toCurrency(claim.currency),
        requestHash:claim.requestHash,...route,successUrl:gate.success,cancelUrl:gate.cancel,deadline:new Date(gate.deadline)}),dispatchSignal);
      const reply=parse(responseSchema,raw);
      const url=providerUrl(reply.url,q.origins);
      // Redirect payload may never carry the local capability, even if the
      // synthetic transport returns an unexpected URL.
      if(url.includes(token)||decodeURIComponent(url).includes(token)||
        [reply.remoteSessionId,reply.remoteIntentId,reply.remoteItemId].some(id=>id?.includes(token))) return denied();
      if(installedStripe){
        // The independent journal retains the accepted remote identity even
        // when the physical restore witness changed after the send. This is
        // review evidence, not permission to save/release into a stale DB.
        if(!claimed.wire?.request.requestDigest||!installedStripe.recordResponse(claim.claim.attemptId,claimed.wire.request.requestDigest,reply.remoteSessionId,reply.remoteIntentId))return pending();
        if(!await installedStripe.verifyWitness())return pending();
      }
      const ciphertext=await cipher.seal(cryptoContext(claim.claim.attemptId),url);
      const stored=await tx(t=>saveCheckoutResponse(t,claim.claim,{remoteSessionId:reply.remoteSessionId,
        ...(reply.remoteIntentId?{remoteIntentId:reply.remoteIntentId}:{}),...(reply.remoteItemId?{remoteItemId:reply.remoteItemId}:{}),
        redirectCiphertext:ciphertext,redirectExpiresAt:new Date(Math.min(reply.expiresAt.getTime(),claimed.terms.deadline.getTime(),gate.now+30*60_000))}));
      if(stored!=="stored"||cancellation.aborted) return pending();
      return usable(stage,kind,proof,claim.claim.attemptId,cancellation);
    } catch {
      // No raw provider errors or URLs in diagnostic or audit records.
      try {await tx(t=>markCheckoutUncertain(t,claim.claim));} catch { /* Recovery retains the committed identity. */ }
      return pending();
    }
  }
  return {presentation,start,origin,origins:q.origins,close:()=>{signing.fill(0);}};
}
