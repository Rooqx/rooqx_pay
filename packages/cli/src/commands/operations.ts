import type { InstallationTarget } from "@rooqx-pay/core/operations";
import { fail, type Result } from "./shared";

import { parseStringObject } from "./string-object";

// Validate ambiguous JSON before passing the exact target to core.
function targetFromJson(raw:string):InstallationTarget {
  try {return parseStringObject(raw,4096) as unknown as InstallationTarget;}
  catch {return fail("CONFIG_INVALID","Invalid installation target.");}
}

import { lstatSync,readFileSync,realpathSync,openSync,fstatSync,closeSync,constants } from "node:fs";
import { isAbsolute,resolve } from "node:path";
import type { Intent,Payload,OperationsClientEndpoint } from "@rooqx-pay/core/operations";
import { version } from "./shared";

function localFile(path:string,secret:boolean):Buffer{
  if(!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path)throw Error("invalid certificate path");
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.size<1||stat.size>65536||secret&&((stat.mode&0o077)!==0||stat.uid!==process.getuid?.()))throw Error("invalid certificate file");
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const actual=fstatSync(fd);
    if(actual.dev!==stat.dev||actual.ino!==stat.ino||!actual.isFile()||actual.size<1||actual.size>65536||
       secret&&((actual.mode&0o077)!==0||actual.uid!==process.getuid?.()))throw Error("certificate changed");
    const bytes=readFileSync(fd);
    if(bytes.length!==actual.size)throw Error("certificate changed");
    return bytes;
  }finally{closeSync(fd);}
}
function endpoint(env:NodeJS.ProcessEnv):OperationsClientEndpoint|undefined{
  const names=["RQXP_OPERATIONS_SOCKET","RQXP_OPERATIONS_CA_FILE","RQXP_OPERATIONS_CERT_FILE","RQXP_OPERATIONS_KEY_FILE","RQXP_OPERATIONS_SERVER_PIN"] as const;
  const values=names.map(name=>env[name]);
  if(values.every(v=>v===undefined))return undefined;
  if(values.some(v=>!v))return fail("CONFIG_INVALID","Installed operations endpoint requires complete private mTLS configuration.");
  try{return {socket:values[0]!,version,ca:localFile(values[1]!,false),cert:localFile(values[2]!,false),
    serverPin:values[4]!,key:localFile(values[3]!,true)};}
  catch{return fail("CONFIG_INVALID","Invalid installed operations endpoint configuration.");}
}
async function call(intent:Intent,env:NodeJS.ProcessEnv,signal:AbortSignal):Promise<Payload|undefined>{
  const configured=endpoint(env);
  if(!configured)return undefined;
  try{
    if(signal.aborted)return {status:"unavailable"};
    const core=await import("@rooqx-pay/core/operations");
    return await core.callInstalledOperations(configured,intent,signal);
  }finally{configured.key.fill(0);}
}

/** No client-side database connection for installed diagnostics. Reject
 * ambiguous legacy target configuration before transport; it is never sent. */
export async function installedDoctor(env:NodeJS.ProcessEnv,signal:AbortSignal):Promise<Payload|undefined>{
  if(env.RQXP_INSTALLATION_TARGET!==undefined){
    const target=targetFromJson(env.RQXP_INSTALLATION_TARGET);
    if(env.RQXP_SCHEMA!==undefined&&env.RQXP_SCHEMA!==target.schema)return fail("CONFIG_INVALID","Installation target conflicts with explicit schema.");
    if(env.DATABASE_URL!==undefined){
      try{
        const url=new URL(env.DATABASE_URL);
        if(decodeURIComponent(url.username)!==target.roles.runtime||decodeURIComponent(url.pathname.substring(1))!==target.databaseName)throw Error();
      }catch{return fail("CONFIG_INVALID","Invalid or conflicting local database configuration.");}
    }
  }
  return call({action:"doctor"},env,signal);
}

export function installedResult(value:Payload,diagnostic=false):Result{
  const code=value.status==="ok"?"OK":value.status==="unavailable"||value.status==="partial"||value.status==="pending"?"UNAVAILABLE":diagnostic&&value.status==="failed"?"CONFIG_INVALID":"FAILED";
  const message=value.status==="ok"?"Installed operation confirmed.":value.status==="denied"?"Installed operation denied.":value.status==="outcome_unknown"?
    "Installed outcome uncertain; reconcile the same command before retrying.":value.status==="review_required"?"Independent review required; do not repeat blindly.":
    value.status==="pending"?"Local binding pending; no confirmed remote activation.":value.status==="partial"?"Partial installed results; complete coverage not established.":
    value.status==="failed"?"Installed checks or comparison failed.":"Installed authority or evidence unavailable.";
  const summary=value.versionCounts===undefined?message:message+" Key-version counts cover "+value.verifiedRows+" of "+value.approvedRows+" approved rows ("+value.coverage+").";
  return {code,message:summary,data:value};
}

/** Write only after explicit CLI apply and input/alignment checks; drain once launched. */
export async function applyMigration(env:NodeJS.ProcessEnv,signal:AbortSignal):Promise<Result>{
  if(env.RQXP_INSTALLATION_TARGET===undefined)return fail("UNAVAILABLE","Set the explicit installation target; no SQL executed.");
  const target=targetFromJson(env.RQXP_INSTALLATION_TARGET);
  const url=env.RQXP_MIGRATION_DATABASE_URL;
  if(url===undefined)return fail("UNAVAILABLE","Set the dedicated owner connection credential; no SQL executed.");
  if(env.RQXP_SCHEMA!==undefined&&env.RQXP_SCHEMA!==target.schema)return fail("CONFIG_INVALID","Installation target conflicts with explicit schema.");
  if(env.DATABASE_URL!==undefined){
    // Compare decoded login identity too, so encoded variants of a runtime credential
    // cannot be treated as a distinct owner credential.
    try {
      const owner=new URL(url),runtime=new URL(env.DATABASE_URL);
      if(url===env.DATABASE_URL||decodeURIComponent(owner.username)===decodeURIComponent(runtime.username)||
        (runtime.password!==""&&decodeURIComponent(owner.password)===decodeURIComponent(runtime.password)))
        return fail("CONFIG_INVALID","Dedicated migration and runtime logins must differ.");
    } catch {return fail("CONFIG_INVALID","Invalid or conflicting database configuration.");}
  }
  const core=await import("@rooqx-pay/core/operations");
  if(signal.aborted)return {code:"INTERRUPTED",message:"Interrupted before migration launch; no SQL executed."};
  const data=await core.migrateInstallation({target,ownerConnectionUrl:url});
  switch(data.status){
    case "applied":return {code:data.cleanupFailed?"FAILED":"OK",message:data.cleanupFailed?
      "Migration committed; cleanup failed. Do not repeat blindly.":"Migration committed.",data};
    case "rolled_back":return {code:"FAILED",message:"Migration rolled back. Review before retrying.",data};
    case "outcome_unknown":return {code:"FAILED",message:"Migration outcome unknown. Reconcile installed history before retrying.",data};
    case "failed":return {code:data.reason==="invalid_configuration"?"CONFIG_INVALID":"FAILED",
      message:"Migration rejected. Check the installation and owner configuration; no automatic retry.",data};
  }
}


/** The CLI passes requested intent only; scope and permission are server-owned. */
export async function compareInstalled(planKey:string,revisionId:string,signal:AbortSignal):Promise<Result>{
  const result=await call({action:"plan.compare",planKey,revisionId},process.env,signal);
  return result?installedResult(result):{code:"UNAVAILABLE",message:"Installed plan comparison authority unavailable; no changes made.",data:{status:"unavailable",differences:[],reason:"installed_authority_unavailable"}};
}
export async function applyInstalled(planKey:string,approvalRef:string,signal:AbortSignal):Promise<Result>{
  const result=await call({action:"plan.apply",planKey,approvalRef},process.env,signal);
  return result?installedResult(result):{code:"UNAVAILABLE",message:"Installed plan authority unavailable; no changes made."};
}
export async function recoverInstalled(commandId:string,signal:AbortSignal):Promise<Result>{
  const result=await call({action:"plan.recover",commandId},process.env,signal);
  return result?installedResult(result):{code:"UNAVAILABLE",message:"Installed recovery authority unavailable."};
}
export async function rotateInstalled(approvalRef:string,limit:number,signal:AbortSignal):Promise<Result>{
  const result=await call({action:"vault.rotate",approvalRef,limit},process.env,signal);
  return result?installedResult(result):{code:"UNAVAILABLE",message:"Installed credential worker unavailable; no changes made.",data:{status:"unavailable",reason:"installed_worker_unavailable"}};
}
export async function testInstalledWebhook(provider:"stripe"|"paystack"|"flutterwave",signal:AbortSignal):Promise<Result>{
  const result=await call({action:"webhook.test",provider},process.env,signal);
  return result?installedResult(result):{code:"UNAVAILABLE",message:"Pinned installed test destination unavailable. No external request."};
}
