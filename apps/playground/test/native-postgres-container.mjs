// Supplemental native-PG verification ONLY. Substitutes container provisioning,
// not SQL or test assertions, in the frozen core integration harness. Never
// classify this as Docker evidence. All connections use real PostgreSQL 16.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
const selected=new Set();
async function port(){
 for(let p=30421;p<=30429;p++){
  if(selected.has(p))continue;
  const available=await new Promise(resolve=>{
   const s=createServer();s.once("error",()=>resolve(false));s.listen(p,"127.0.0.1",()=>s.close(()=>resolve(true)));
  });
  if(available){selected.add(p);return p;}
 }
 throw Error("No free Task 042 loopback PostgreSQL port");
}
const binary=(name)=>join(process.env.RQXP042_PG_BIN??"",name);
function execute(name,args){return execFileSync(binary(name),args,{encoding:"utf8",stdio:["ignore","pipe","pipe"]});}
export class PostgreSqlContainer{
 constructor(image){if(image!=="postgres:16")throw Error("only PostgreSQL 16 accepted");}
 async start(){
  if(!process.env.RQXP042_PG_BIN||!process.env.RQXP042_PG_SHARE||!execute("postgres",["--version"]).includes(" 16."))throw Error("PostgreSQL 16 required");
  const p=await port(),dir=mkdtempSync(join(tmpdir(),"rqxp042_corepg_")),data=join(dir,"data"),pw=randomBytes(24).toString("hex");
  const stop=()=>{
   try{
    if(existsSync(join(data,"postmaster.pid")))execute("pg_ctl",["-D",data,"-m","fast","-w","stop"]);
    if(existsSync(join(data,"postmaster.pid")))throw Error("postgres shutdown unconfirmed");
    rmSync(dir,{recursive:true,force:true});console.log("[native-pg16] stopped and removed",p);
   }finally{selected.delete(p);}
  };
  try{
   writeFileSync(join(dir,"pw"),pw+"\n",{mode:0o600});
   execute("initdb",["-D",data,"-L",process.env.RQXP042_PG_SHARE,"--auth=scram-sha-256","--pwfile="+join(dir,"pw"),"-U","rqxp042_core","--no-locale"]);
   execute("pg_ctl",["-D",data,"-l",join(dir,"server.log"),"-o","-h 127.0.0.1 -p "+p+" -c unix_socket_directories=","-w","start"]);
   console.log("[native-pg16] started isolated real server",p);
   return {getConnectionUri:()=>"postgresql://rqxp042_core:"+pw+"@127.0.0.1:"+p+"/postgres",stop:async()=>stop()};
  }catch(e){
   if(existsSync(join(dir,"server.log")))console.error(readFileSync(join(dir,"server.log"),"utf8").replaceAll(pw,"[redacted]"));
   stop();throw e;
  }
 }
}
