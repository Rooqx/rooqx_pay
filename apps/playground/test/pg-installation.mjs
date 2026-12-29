// Explicitly synthetic, disposable installation. Never use this in a deployed
// application. No provider network is used; returned HTTPS URL is a test sentinel.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { stripe } from "@rooqx-pay/core/stripe";
const f=JSON.parse(readFileSync(process.env.RQXP042_FIXTURE_FILE,"utf8"));
const dir=process.env.RQXP042_TEST_AUTHORITY_DIR;
if(!dir||!dir.split("/").at(-1).startsWith("rqxp042_authority_"))throw Error("fixture authority directory required");
const journal=join(dir,"authority.sqlite"),scope={projectId:f.projectId,environment:"test"},account={provider:"stripe",accountId:f.accountId,merchantRef:"acct_rqxp042_synthetic"},epoch={installationId:f.installationId,readinessNonce:f.nonce};
function transact(fn){const db=new DatabaseSync(journal);try{db.exec("BEGIN IMMEDIATE");const v=fn(db);db.exec("COMMIT");return v;}catch(e){if(db.isTransaction)db.exec("ROLLBACK");throw e;}finally{db.close();}}
transact(db=>db.exec("CREATE TABLE IF NOT EXISTS guests(actor TEXT PRIMARY KEY, customer TEXT UNIQUE); CREATE TABLE IF NOT EXISTS nonce(fingerprint TEXT,nonce TEXT,PRIMARY KEY(fingerprint,nonce)); CREATE TABLE IF NOT EXISTS sends(reference TEXT PRIMARY KEY,amount TEXT,currency TEXT); CREATE TABLE IF NOT EXISTS webhook_budget(minute INTEGER PRIMARY KEY,n INTEGER);"));
const providerScope={provider:"stripe",environment:"test",merchantRef:account.merchantRef,apiVersion:"2025-03-31.basil"};
const adapter=stripe({scope:providerScope,capabilities:[],credential:{scope:providerScope,readSecret:()=>"sk_test_synthetic_only"},webhookVersion:providerScope.apiVersion,
  readWebhookSecret:()=>f.webhookSecret,authorize:()=>undefined,webhookExpectation:()=>undefined});
export const installation={
 provisionGuest:async actor=>transact(db=>{
   const prior=db.prepare("SELECT customer FROM guests WHERE actor=?").get(actor);
   if(prior)return prior.customer;
   const used=new Set(db.prepare("SELECT customer FROM guests").all().map(x=>x.customer)),customer=f.customers.find(x=>!used.has(x));
   if(!customer)throw Error("fixture identity capacity");db.prepare("INSERT INTO guests VALUES (?,?)").run(actor,customer);return customer;
 }),
 config:{...scope,database:f.database,schema:f.schema,providers:[account],routing:{byCurrency:{USD:"stripe"}},privacy:epoch,
   security:{checkoutSigningKey:Buffer.from(f.keys[0],"hex"),tempDataEncryptionKey:Buffer.from(f.keys[1],"hex")},
   status:{rateKey:Buffer.from(f.keys[2],"hex"),clientIp:()=>"127.0.0.1"},
   webhooks:[{provider:"stripe",adapter,admit:async()=>transact(db=>{const min=Math.floor(Date.now()/60000);db.prepare("INSERT INTO webhook_budget VALUES (?,1) ON CONFLICT(minute) DO UPDATE SET n=n+1").run(min);return db.prepare("SELECT n FROM webhook_budget WHERE minute=?").get(min).n<=100;})}],
   checkoutStart:{kind:"synthetic-checkout-v1",...scope,...epoch,brand:"Rooqx Studio · synthetic",
     qualification:{account,credentialVersion:1,credentialSource:"environment",credentialEvidence:{binding:{...scope,...account},purpose:"api",version:1,source:"environment",status:"verified"},
       method:"card",region:"US",apiVersion:providerScope.apiVersion,currency:"USD",minMinor:"1",maxMinor:"1000000",
       validUntil:new Date(Date.now()+60*60_000).toISOString(),origins:["https://checkout.synthetic.test"],endpoints:[{method:"POST",path:"/v1/checkout/sessions"}]},
     withApproval:async(_lookup,use)=>use(null), // App replaces this with its real merchant fence.
     send:async(request,signal)=>{
       if(signal.aborted||request.deadline<=new Date()||request.environment!=="test")throw Error("synthetic deadline");
       transact(db=>db.prepare("INSERT INTO sends VALUES (?,?,?)").run(request.reference,request.amountMinor,request.currency));
       // Deliberately lose acknowledgement for the independently selected
       // physical-order synthetic fixture. The accepted send remains durable.
       if(process.env.RQXP042_TEST_LOST_REPLY==="1" && request.amountMinor==="7950") throw Error("synthetic lost acknowledgement");
       return {remoteSessionId:"cs_"+request.reference.replaceAll("-","_"),url:"https://checkout.synthetic.test/pay/"+request.reference,expiresAt:new Date(Date.now()+5*60_000)};
     },
     reserveNonce:async(fingerprint,nonce)=>transact(db=>db.prepare("INSERT OR IGNORE INTO nonce VALUES (?,?)").run(fingerprint,Buffer.from(nonce).toString("hex")).changes===1),
     isTempKeyActive:()=>true
   }
 }
};
