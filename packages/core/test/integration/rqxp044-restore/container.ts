import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const sourceName="rqxp044_source", destinationName="rqxp044_restored", journalName="rqxp044_journal";
const dbs=[sourceName,destinationName,journalName] as const;
type DatabaseName=typeof dbs[number];
export type UserRole = "postgres"|"drill_owner"|"drill_runtime"|"drill_vault"|"drill_report"|"drill_cleanup"|"drill_operator"|"drill_journal";
const allRoles=["drill_owner","drill_runtime","drill_vault","drill_report","drill_cleanup","drill_operator","drill_journal"] as const;

export function validateNoTarget() {
  // Never pass a caller-supplied DSN or backup to pg, pg_dump or pg_restore.
  const disallowed=/^(?:DATABASE_URL|RQXP_DATABASE_URL|PGHOST|PGHOSTADDR|PGPORT|PGUSER|PGPASSWORD|PGDATABASE|PGSERVICE|PGSERVICEFILE|PGPASSFILE|PGOPTIONS|RQXP044_(?:SOURCE|TARGET|BACKUP|DATABASE_URL))$/;
  if(Object.entries(process.env).some(([k,v])=>disallowed.test(k)&&v)) throw Error("fixture-only environment");
}

/** Acquires an official PostgreSQL 16 container; the sole dump lives inside its private filesystem. */
export async function openDrill() {
  validateNoTarget();
  const dir=mkdtempSync(join(tmpdir(),"rqxp044-"));chmodSync(dir,0o700);
  const fixturePassword=randomBytes(24).toString("hex");
  const passwords=new Map<UserRole,string>([["postgres",fixturePassword]]);
  const clients=new Set<Client>();
  const cleanups:Array<()=>Promise<void>>=[];
  let container:Awaited<ReturnType<PostgreSqlContainer["start"]>>|undefined;
  let containerId:string|undefined;
  let volumes:string[]=[];
  let closePromise:Promise<void>|undefined;
  const close=()=>closePromise??=(async()=>{
    const failures:unknown[]=[];
    for(const shutdown of cleanups.reverse()) try{await shutdown();}catch(e){failures.push(e);}
    if(container){
      // At this point every owned application pool should have shut down. Inspect
      // only the dedicated fixture databases; never terminate unrelated sessions.
      try {
        const probe=new Client({connectionString:uri(sourceName,"postgres")});
        await probe.connect();
        try {
          const n=(await probe.query<{n:number}>(`SELECT count(*)::int n FROM pg_stat_activity
            WHERE datname=ANY($1::text[]) AND pid<>pg_backend_pid() AND backend_type='client backend'`,[dbs])).rows[0]!.n;
          console.info(JSON.stringify({stage:"connection-cleanup",remaining:n}));
          if(n!==0) failures.push(Error("fixture connections still active"));
        } finally {await probe.end();}
      } catch(e) {failures.push(e);}
      try{await container.stop({remove:true,removeVolumes:true});}catch(e){failures.push(e);}
    }
    try{
      if(containerId) {
        // Docker errors (daemon unavailable, permissions) must not be mistaken for absence.
        const list=(kind:"container"|"volume",name:string)=>execFileSync("docker",
          kind==="container"?["container","ls","-a","--no-trunc","--format","{{.ID}}","--filter","id="+name]:
            ["volume","ls","--format","{{.Name}}","--filter","name="+name],{encoding:"utf8"}).split(/\s+/).filter(Boolean);
        if(list("container",containerId).includes(containerId)||volumes.some(v=>list("volume",v).includes(v)))
          failures.push(Error("fixture container or volume still exists"));
        else console.info(JSON.stringify({stage:"docker-cleanup",containerAbsent:true,ownedVolumesAbsent:volumes.length}));
      }
    }catch(e){failures.push(e);}
    rmSync(dir,{recursive:true,force:true});
    for(const k of passwords.keys())passwords.delete(k);
    console.info(JSON.stringify({stage:"filesystem-cleanup",fixtureDirectoryAbsent:!existsSync(dir)}));
    if(failures.length)throw new AggregateError(failures,"fixture cleanup failed");
  })();
  function uri(database:DatabaseName,role:UserRole) {
    if(!container||!dbs.includes(database)||!passwords.has(role))throw Error("unowned fixture target");
    const u=new URL(container.getConnectionUri());
    if(!["127.0.0.1","localhost","[::1]"].includes(u.hostname))throw Error("non-loopback fixture forbidden");
    u.pathname="/"+database;u.username=role;u.password=passwords.get(role)!;
    return u.toString();
  }
  async function connect(database:DatabaseName,role:UserRole="postgres") {
    const c=new Client({connectionString:uri(database,role),connectionTimeoutMillis:5000});
    clients.add(c);
    cleanups.push(async()=>{if(clients.delete(c))await c.end();});
    await c.connect();return c;
  }
  async function stopClient(c:Client){if(clients.delete(c))await c.end();}
  try {
    const probe=spawnSync("docker",["version","--format","{{.Server.Version}}"],{encoding:"utf8"});
    if(probe.status!==0)throw Error("Docker server unavailable to fixture");
    container=await new PostgreSqlContainer("postgres:16").withDatabase(sourceName).withUsername("postgres").withPassword(fixturePassword).start();
    containerId=container.getId();
    const mounts=JSON.parse(execFileSync("docker",["inspect",containerId,"--format","{{json .Mounts}}"],{encoding:"utf8"})) as {Type:string;Name?:string}[];
    volumes=mounts.filter(m=>m.Type==="volume").map(m=>m.Name!);
    if(volumes.some(v=>!/^[A-Za-z0-9_.-]+$/.test(v)))throw Error("invalid fixture volume identity");
    const root=await connect(sourceName);
    const info=(await root.query<{version:string;db:string}>("SELECT current_setting('server_version_num') AS version,current_database() db")).rows[0]!;
    if(!/^16\d{4}$/.test(info.version)||info.db!==sourceName)throw Error("wrong fixture database");
    console.info(JSON.stringify({stage:"fixture-ready",serverVersion:info.version,ownedVolumes:volumes.length}));
    for(const role of allRoles){
      const password=randomBytes(24).toString("hex");passwords.set(role,password);
      await root.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
    }
    await root.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC; REVOKE CONNECT ON DATABASE ${sourceName} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${sourceName} TO drill_owner,drill_runtime,drill_vault,drill_report,drill_cleanup,drill_operator;
      GRANT CREATE ON DATABASE ${sourceName} TO drill_owner`);
    await root.query(`CREATE DATABASE ${journalName}`);
    await root.query(`REVOKE CONNECT ON DATABASE ${journalName} FROM PUBLIC; GRANT CONNECT ON DATABASE ${journalName} TO drill_journal`);
    let dumped=false,restored=false;
    async function runOwned(command:string[]) {
      const result=await container!.exec(command);
      if(result.exitCode!==0)throw Error("isolated PG16 backup/restore command failed");
    }
    return {dir,root,uri,connect,stopClient,addCleanup:(fn:()=>Promise<void>)=>cleanups.push(fn),close,
      async dump(){
        if(dumped||restored)throw Error("snapshot already used");
        await runOwned(["sh","-c","umask 077; pg_dump --format=custom --file=/tmp/rqxp044.dump --dbname=rqxp044_source --username=postgres"]);
        dumped=true;
      },
      async fenceSource(){
        // Revoke source connectivity for every restricted principal. Existing
        // workers must close before the snapshot is reopened in another database.
        await root.query(`REVOKE CONNECT ON DATABASE ${sourceName} FROM PUBLIC,${allRoles.join(",")}`);
      },
      async restore(){
        if(!dumped||restored)throw Error("fresh snapshot and destination required");
        const n=(await root.query<{n:number}>(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=$1 AND usename<>'postgres'`,[sourceName])).rows[0]!.n;
        if(n!==0)throw Error("source workers not fenced");
        await root.query(`CREATE DATABASE ${destinationName} TEMPLATE template0`);
        // Destination is inaccessible to ordinary workers until its restored
        // privacy epoch has been explicitly invalidated.
        await root.query(`REVOKE CONNECT ON DATABASE ${destinationName} FROM PUBLIC`);
        await runOwned(["pg_restore","--exit-on-error","--single-transaction","--dbname="+destinationName,"--username=postgres","/tmp/rqxp044.dump"]);
        const dest=await connect(destinationName);
        await dest.query("UPDATE drill.privacy_scopes SET ready=false,readiness_nonce=NULL");
        await root.query(`GRANT CONNECT ON DATABASE ${destinationName} TO drill_runtime,drill_vault,drill_cleanup,drill_operator`);
        restored=true;return dest;
      }
    };
  }catch(e){try{await close();}catch(cleanup){throw new AggregateError([e,cleanup],"setup and cleanup failed");}throw e;}
}
