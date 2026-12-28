import { dirname } from "node:path";
import { aligned, alignedOperations, CliError, fail, frameworks, providers, rootDir, version } from "./shared";
import type { Code, Framework, Provider, Result } from "./shared";
import { init } from "./init";
import { applyMigration, installedDoctor, compareInstalled, rotateInstalled, installedResult, applyInstalled, recoverInstalled, testInstalledWebhook } from "./operations";
import { doctor } from "./doctor";
import { syncGuidance } from "./guidance";
import { webhookFixture } from "./webhook";

const cliRoot = dirname(__dirname);
const commands = {
  init: "init --yes --provider stripe|paystack|flutterwave [--framework node|next|hono] [--preview]",
  migrate: "migrate --apply (dedicated installation owner; explicit target required)",
  doctor: "doctor [--installed] (local syntax; explicit read-only database diagnostics)",
  "plans:sync": "plans:sync --compare --plan-key KEY --revision UUID | --apply --plan-key KEY --approval REF | --recover --command UUID",
  "vault:rotate": "vault:rotate --apply --approval REF --limit 1..25 (requires installed credential-worker authority)",
  "webhook-test": "webhook-test --fixture|--installed --mode test --provider stripe|paystack|flutterwave",
  "skill:sync": "skill:sync [--preview] [--mirror]"
} as const;
type Command = keyof typeof commands;
const help = "Rooqx Pay CLI\nUsage: npx rqxp <command> [--json]\n" + Object.values(commands).join("\n");
const flags: Record<Command,Readonly<Record<string,"boolean"|"value">>> = {
  init:{"--yes":"boolean","--provider":"value","--framework":"value","--preview":"boolean","--migrate":"boolean"},
  migrate:{"--apply":"boolean"}, doctor:{"--installed":"boolean"}, "plans:sync":{"--compare":"boolean","--apply":"boolean","--recover":"boolean","--plan-key":"value","--revision":"value","--approval":"value","--command":"value"}, "vault:rotate":{"--apply":"boolean","--approval":"value","--limit":"value"},
  "webhook-test":{"--fixture":"boolean","--installed":"boolean","--mode":"value","--provider":"value"},
  "skill:sync":{"--preview":"boolean","--mirror":"boolean"}
};
function parse(command: Command, args: readonly string[]): Map<string,string|true> {
  const options=new Map<string,string|true>();
  for(let i=0;i<args.length;i++){
    const arg=args[i]!;
    if (!Object.hasOwn(flags[command],arg) || options.has(arg)) return fail("INVALID_ARGUMENT","Unknown, duplicate or malformed option. See command help.");
    if(flags[command][arg]==="boolean") options.set(arg,true);
    else {
      const value=args[++i];
      if (!value || value.startsWith("-")) return fail("INVALID_ARGUMENT","Missing option value.");
      options.set(arg,value);
    }
  }
  return options;
}
function emit(result: Result, json: boolean): number {
  const code = result.code ?? "OK";
  if (json) console.log(JSON.stringify({ok:code==="OK",code,message:result.message,...(result.data!==undefined?{data:result.data}:{})}));
  else {
    const write=code==="OK"?console.log:console.error;
    write(result.message);
    if(result.data!==undefined) write(JSON.stringify(result.data,null,2));
  }
  return code==="OK"?0:code==="INVALID_ARGUMENT"?2:code==="UNAVAILABLE"?3:code==="INTERRUPTED"?130:1;
}
/** Execute one CLI command. Returns an awaited exit status; never echoes arbitrary input or exceptions. */
export async function runCli(args: readonly string[]): Promise<number> {
  const json=args.includes("--json");
  const abort=new AbortController();
  const stop=()=>abort.abort();
  process.on("SIGINT",stop); process.on("SIGTERM",stop);
  try {
    if(args.filter(x=>x==="--json").length>1) return fail("INVALID_ARGUMENT","Duplicate JSON option.");
    const clean=args.filter(x=>x!=="--json");
    const raw=clean[0];
    if(!raw || raw==="--help" || raw==="-h" || raw==="--version" || raw==="-v"){
      if(clean.length>1)return fail("INVALID_ARGUMENT","Unexpected arguments.");
      return emit({message:raw==="--version"||raw==="-v"?version:help},json);
    }
    if(!Object.hasOwn(commands,raw))return fail("INVALID_ARGUMENT","Unknown command. See --help.");
    const command=raw as Command;
    if(clean.length===2 && ["--help","-h"].includes(clean[1]!))return emit({message:commands[command]},json);
    const options=parse(command,clean.slice(1));
    const cwd=rootDir(process.cwd());
    aligned(cwd,cliRoot);
    let result:Result;
    let preserveOutcome=false;
    switch(command){
      case "init":{
        const provider=options.get("--provider"), framework=options.get("--framework");
        if(!providers.some(p=>p===provider)||framework!==undefined&&!frameworks.some(f=>f===framework))return fail("INVALID_ARGUMENT","Choose a supported framework and provider.");
        if(options.has("--migrate"))return fail("UNAVAILABLE","Run the separate migrate --apply command with the dedicated owner credential. No files written.");
        if(!options.has("--yes")&&!options.has("--preview"))return fail("INVALID_ARGUMENT","Use --yes to write or --preview to inspect.");
        result=init(cwd,cliRoot,{provider:provider as Provider,...(framework?{framework:framework as Framework}:{}),preview:options.has("--preview")});break;
      }
      case "doctor":{
        const installed=options.has("--installed");
        const local=doctor(cliRoot);
        // Invalid local database/schema configuration must fail before any connection.
        const configurationInvalid=local.code==="CONFIG_INVALID";
        if(installed&&!configurationInvalid)alignedOperations(cwd,cliRoot);
        const observed=installed&&!configurationInvalid?await installedDoctor(process.env,abort.signal):undefined;
        result=installed?(observed?installedResult(observed,true):doctor(cliRoot,process.env,undefined,true)):local;break;
      }
      case "skill:sync":result=syncGuidance(cwd,cliRoot,options.has("--preview"),options.has("--mirror"));break;
      case "migrate":
        if(!options.has("--apply"))return fail("UNAVAILABLE","Use migrate --apply with the dedicated owner credential. No SQL executed.");
        if(abort.signal.aborted)return emit({code:"INTERRUPTED",message:"Interrupted before migration launch; no SQL executed."},json);
        alignedOperations(cwd,cliRoot);
        result=await applyMigration(process.env,abort.signal);
        // Once core returns an explicit result, a late signal cannot hide a known commit or uncertainty.
        preserveOutcome=true;break;
      case "plans:sync":{
        if(options.size===0)return fail("UNAVAILABLE","Choose explicit compare, apply or recovery with installed authority.");
        const planKey=options.get("--plan-key"),revisionId=options.get("--revision"),approval=options.get("--approval"),commandId=options.get("--command");
        const key=(value:unknown):value is string=>typeof value==="string"&&/^[A-Za-z0-9_.:-]{1,128}$/.test(value);
        const uuid=(value:unknown):value is string=>typeof value==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
        if(options.has("--compare")&&options.size===3&&key(planKey)&&uuid(revisionId)){
          alignedOperations(cwd,cliRoot);result=await compareInstalled(planKey,revisionId,abort.signal);break;
        }
        if(options.has("--apply")&&options.size===3&&key(planKey)&&key(approval)){
          alignedOperations(cwd,cliRoot);result=await applyInstalled(planKey,approval,abort.signal);preserveOutcome=true;break;
        }
        if(options.has("--recover")&&options.size===2&&uuid(commandId)){
          alignedOperations(cwd,cliRoot);result=await recoverInstalled(commandId,abort.signal);preserveOutcome=true;break;
        }
        return fail("INVALID_ARGUMENT","Choose exactly one operation and its explicit immutable identity.");
      }
      case "vault:rotate":{
        if(options.size===0)return fail("UNAVAILABLE","Installed credential-worker role, independent nonce and restore journal, and authority fence through commit are not configured. No changes made.");
        const approvalRef=options.get("--approval"),limit=options.get("--limit");
        if(!options.has("--apply")||typeof approvalRef!=="string"||!/^[A-Za-z0-9_.:-]{1,128}$/.test(approvalRef)||
           typeof limit!=="string"||!/^(?:[1-9]|1[0-9]|2[0-5])$/.test(limit))
          return fail("INVALID_ARGUMENT","Choose explicit apply, an approval reference and bounded limit 1–25.");
        alignedOperations(cwd,cliRoot);
        result=await rotateInstalled(approvalRef,Number(limit),abort.signal);preserveOutcome=true;break;
      }
      case "webhook-test":
        if(options.has("--fixture")===options.has("--installed")||options.get("--mode")!=="test"||process.env.RQXP_ENVIRONMENT!==undefined&&process.env.RQXP_ENVIRONMENT!=="test")return fail("INVALID_ARGUMENT","Only an explicit isolated test fixture is supported.");
        if(!providers.some(p=>p===options.get("--provider")))return fail("INVALID_ARGUMENT","Choose a supported provider.");
        if(options.has("--installed")){
          alignedOperations(cwd,cliRoot);result=await testInstalledWebhook(options.get("--provider") as Provider,abort.signal);preserveOutcome=true;break;
        }
        result=await webhookFixture(options.get("--provider") as Provider,abort.signal);break;
    }
    if(abort.signal.aborted&&!preserveOutcome)return emit({message:"Interrupted.",code:"INTERRUPTED"},json);
    return emit(result,json);
  }catch(e){
    const code:Code=abort.signal.aborted?"INTERRUPTED":e instanceof CliError?e.code:"FAILED";
    const message=abort.signal.aborted?"Interrupted.":e instanceof CliError?e.message:"Command failed safely. Check local configuration and files.";
    return emit({code,message},json);
  }finally{process.removeListener("SIGINT",stop);process.removeListener("SIGTERM",stop);}
}
