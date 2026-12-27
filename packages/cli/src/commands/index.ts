import { dirname } from "node:path";
import { aligned, CliError, fail, frameworks, providers, rootDir, version } from "./shared";
import type { Code, Framework, Provider, Result } from "./shared";
import { init } from "./init";
import { doctor } from "./doctor";
import { syncGuidance } from "./guidance";
import { webhookFixture } from "./webhook";

const cliRoot = dirname(__dirname);
const commands = {
  init: "init --yes --provider stripe|paystack|flutterwave [--framework node|next|hono] [--preview]",
  migrate: "migrate (unavailable: installed migration authority)",
  doctor: "doctor (local syntax and installed package diagnostics)",
  "plans:sync": "plans:sync (unavailable: installed plan authority)",
  "vault:rotate": "vault:rotate (unavailable: installed privileged vault authority)",
  "webhook-test": "webhook-test --fixture --mode test --provider stripe|paystack|flutterwave",
  "skill:sync": "skill:sync [--preview] [--mirror]"
} as const;
type Command = keyof typeof commands;
const help = "Rooqx Pay CLI\nUsage: npx rqxp <command> [--json]\n" + Object.values(commands).join("\n");
const flags: Record<Command,Readonly<Record<string,"boolean"|"value">>> = {
  init:{"--yes":"boolean","--provider":"value","--framework":"value","--preview":"boolean","--migrate":"boolean"},
  migrate:{}, doctor:{}, "plans:sync":{}, "vault:rotate":{},
  "webhook-test":{"--fixture":"boolean","--mode":"value","--provider":"value"},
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
  process.once("SIGINT",stop); process.once("SIGTERM",stop);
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
    switch(command){
      case "init":{
        const provider=options.get("--provider"), framework=options.get("--framework");
        if(!providers.some(p=>p===provider)||framework!==undefined&&!frameworks.some(f=>f===framework))return fail("INVALID_ARGUMENT","Choose a supported framework and provider.");
        if(options.has("--migrate"))return fail("UNAVAILABLE","Explicit migration needs the unexported F26 authority. No files written.");
        if(!options.has("--yes")&&!options.has("--preview"))return fail("INVALID_ARGUMENT","Use --yes to write or --preview to inspect.");
        result=init(cwd,cliRoot,{provider:provider as Provider,...(framework?{framework:framework as Framework}:{}),preview:options.has("--preview")});break;
      }
      case "doctor":result=doctor(cliRoot);break;
      case "skill:sync":result=syncGuidance(cwd,cliRoot,options.has("--preview"),options.has("--mirror"));break;
      case "migrate":return fail("UNAVAILABLE","The public package does not export the dedicated migration authority. No SQL executed.");
      case "plans:sync":return fail("UNAVAILABLE","Verified immutable plan sync and remote read authority are not exported. No changes made.");
      case "vault:rotate":return fail("UNAVAILABLE","Privileged resumable rewrap and independent revocation authority are not exported. No changes made.");
      case "webhook-test":
        if(!options.has("--fixture")||options.get("--mode")!=="test"||process.env.RQXP_ENVIRONMENT!==undefined&&process.env.RQXP_ENVIRONMENT!=="test")return fail("INVALID_ARGUMENT","Only an explicit isolated test fixture is supported.");
        if(!providers.some(p=>p===options.get("--provider")))return fail("INVALID_ARGUMENT","Choose a supported provider.");
        result=await webhookFixture(options.get("--provider") as Provider,abort.signal);break;
    }
    if(abort.signal.aborted)return emit({message:"Interrupted.",code:"INTERRUPTED"},json);
    return emit(result,json);
  }catch(e){
    const code:Code=abort.signal.aborted?"INTERRUPTED":e instanceof CliError?e.code:"FAILED";
    const message=abort.signal.aborted?"Interrupted.":e instanceof CliError?e.message:"Command failed safely. Check local configuration and files.";
    return emit({code,message},json);
  }finally{process.removeListener("SIGINT",stop);process.removeListener("SIGTERM",stop);}
}
