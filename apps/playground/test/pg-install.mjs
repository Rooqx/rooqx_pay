// Disposable owner-only fixture setup. This file writes no order, payment,
// receipt, grant, refund or settlement record; SDK alone owns those tables.
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { migrateInstallation } from "@rooqx-pay/core/operations";
import assert from "node:assert/strict";
const { RQXP042_TEST_DATABASE: databaseName, RQXP042_FIXTURE_FILE: out, RQXP042_PG_PORT: port, RQXP042_SUPERUSER: superuser, RQXP042_SUPER_PASSWORD: password }=process.env;
if(!databaseName?.startsWith("rqxp042_")||!/^3042[0-9]$/.test(port??"")||!out||!superuser||!password)throw Error("isolated environment required");
const roles={owner:"rqxp042_owner",runtime:"rqxp042_runtime",credentialWorker:"rqxp042_worker",reporting:"rqxp042_reporting",cleanup:"rqxp042_cleanup",reportingEnvironment:"test"};
const ownerPassword=randomBytes(24).toString("hex"),runtimePassword=randomBytes(24).toString("hex");
const sql=(statement,db=databaseName)=>execFileSync("psql",["-X","-qAt","-v","ON_ERROR_STOP=1","-h","127.0.0.1","-p",port,"-U",superuser,"-d",db],{input:statement,env:{...process.env,PGPASSWORD:password},encoding:"utf8"}).trim();
const uuid=()=>{const b=randomBytes(16);b.writeUIntBE(Date.now(),0,6);b[6]=(b[6]&15)|112;b[8]=(b[8]&63)|128;const x=b.toString("hex");return x.slice(0,8)+"-"+x.slice(8,12)+"-"+x.slice(12,16)+"-"+x.slice(16,20)+"-"+x.slice(20);};
sql("CREATE DATABASE "+databaseName+";","postgres");
for (const role of Object.values(roles).slice(0,5)) {
 const login=role===roles.owner?"LOGIN PASSWORD '"+ownerPassword+"'":role===roles.runtime?"LOGIN PASSWORD '"+runtimePassword+"'":"NOLOGIN";
 sql("CREATE ROLE "+role+" "+login+" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;");
}
sql("REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT CREATE ON DATABASE "+databaseName+" TO "+roles.owner+";");
const schema="rqxp042_engine",url=(user,pw)=>"postgresql://"+user+":"+pw+"@127.0.0.1:"+port+"/"+databaseName;
const migrated=await migrateInstallation({target:{databaseName,schema,roles},ownerConnectionUrl:url(roles.owner,ownerPassword)});
assert.deepEqual(migrated,{status:"applied",appliedCount:7,alreadyAppliedCount:0,cleanupFailed:false});
const projectId=sql("SELECT id FROM "+schema+".projects;"),accountId=uuid(),nonce=uuid(),installationId="rqxp042-synthetic";
sql("INSERT INTO "+schema+".privacy_scopes(project_id,environment,installation_id,readiness_nonce,ready) VALUES ('"+projectId+"','test','"+installationId+"','"+nonce+"',true);");
sql("INSERT INTO "+schema+".merchant_provider_accounts(id,project_id,environment,provider,merchant_ref,verified_at) VALUES ('"+accountId+"','"+projectId+"','test','stripe','acct_rqxp042_synthetic',clock_timestamp());");
sql("INSERT INTO "+schema+".credential_versions(id,project_id,environment,account_id,purpose,version,source,activated_at) VALUES ('"+uuid()+"','"+projectId+"','test','"+accountId+"','api',1,'environment',clock_timestamp());");
const customers=Array.from({length:8},()=>uuid());
for(const customer of customers){
 sql("INSERT INTO "+schema+".customers(id,project_id,environment,external_id) VALUES ('"+customer+"','"+projectId+"','test','guest_"+customer+"');");
 sql("INSERT INTO "+schema+".customer_provider_links(id,project_id,environment,customer_id,account_id,remote_id) VALUES ('"+uuid()+"','"+projectId+"','test','"+customer+"','"+accountId+"','cus_"+customer.replaceAll("-","")+"');");
}
writeFileSync(out,JSON.stringify({database:url(roles.runtime,runtimePassword),schema,projectId,accountId,installationId,nonce,customers,
 keys:[randomBytes(32).toString("hex"),randomBytes(32).toString("hex"),randomBytes(32).toString("hex")],webhookSecret:"whsec_"+randomBytes(32).toString("hex")}),{mode:0o600});
console.log("PostgreSQL",sql("SHOW server_version;"),"public migration applied",migrated.appliedCount,"test identities",customers.length,"financial rows",sql("SELECT count(*) FROM "+schema+".purchase_receipts;"));
