import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,mkdirSync,chmodSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {createHash,X509Certificate} from "node:crypto";
export const peer="AA:".repeat(31)+"AA";
export const project="01912345-6789-7abc-8def-0123456789ab",account="01912345-6789-7abc-8def-0123456789ac";
export function testDirectory(){return mkdtempSync(join(tmpdir(),"rqops-"));}
export function fixtureStore(root,fp=peer,allowed=["doctor","plan:compare","plan:prepare","plan:dispatch","plan:finalize","plan:recover","vault:rotate","webhook:test"],setup={}){
  const paths={installationId:"fixture",control:join(root,"control","admin.sqlite"),journal:join(root,"journal","events.sqlite"),witness:join(root,"witness","anchor.sqlite")};
  for(const dir of ["control","journal","witness"])mkdirSync(join(root,dir),{mode:0o700});
  const c=new DatabaseSync(paths.control),j=new DatabaseSync(paths.journal),w=new DatabaseSync(paths.witness);
  try{
    c.exec(`CREATE TABLE control(singleton INTEGER PRIMARY KEY CHECK(singleton=1),installation_id TEXT NOT NULL,
      authority_version INTEGER NOT NULL,policy_version INTEGER NOT NULL,restore_epoch INTEGER NOT NULL,binding TEXT NOT NULL);
      INSERT INTO control VALUES(1,'fixture',1,1,1,'fixture-binding');
      CREATE TABLE operators(fingerprint TEXT PRIMARY KEY,actor TEXT NOT NULL,project_id TEXT NOT NULL,environment TEXT NOT NULL,
        account_id TEXT NOT NULL,provider TEXT NOT NULL,merchant_ref TEXT NOT NULL,expires_at_ms INTEGER NOT NULL,permissions TEXT NOT NULL,enabled INTEGER NOT NULL);
      CREATE TABLE approvals(peer TEXT NOT NULL,kind TEXT NOT NULL,ref TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(peer,kind,ref));`);
    c.prepare("INSERT INTO operators VALUES(?,?,?,?,?,?,?,?,?,1)").run(fp,"fixture-operator",setup.projectId??project,"test",setup.accountId??account,setup.provider??"stripe",setup.merchantRef??"fixture-merchant",Date.now()+3600000,JSON.stringify(allowed));
    for(const a of setup.approvals??[])c.prepare("INSERT INTO approvals VALUES(?,?,?,?)").run(fp,a.kind,a.ref,JSON.stringify(a.payload));
    j.exec(`CREATE TABLE events(seq INTEGER PRIMARY KEY,kind TEXT NOT NULL,identity TEXT NOT NULL,value TEXT NOT NULL,digest TEXT NOT NULL,authority_version INTEGER NOT NULL,policy_version INTEGER NOT NULL,restore_epoch INTEGER NOT NULL,UNIQUE(kind,identity));
      CREATE TRIGGER append_only_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'append-only'); END;
      CREATE TRIGGER append_only_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'append-only'); END;`);
    w.exec("CREATE TABLE witness(singleton INTEGER PRIMARY KEY CHECK(singleton=1),installation_id TEXT NOT NULL,seq INTEGER NOT NULL,digest TEXT NOT NULL,authority_version INTEGER NOT NULL,policy_version INTEGER NOT NULL,restore_epoch INTEGER NOT NULL,control_digest TEXT NOT NULL)");
    const state=c.prepare("SELECT installation_id,authority_version,policy_version,restore_epoch,binding FROM control WHERE singleton=1").get();
    const ops=c.prepare("SELECT fingerprint,actor,project_id,environment,account_id,provider,merchant_ref,expires_at_ms,permissions,enabled FROM operators ORDER BY fingerprint LIMIT 10001").all();
    const approvals=c.prepare("SELECT peer,kind,ref,payload FROM approvals ORDER BY peer,kind,ref LIMIT 10001").all();
    const digest=createHash("sha256").update(JSON.stringify([state,ops,approvals])).digest("hex");
    w.prepare("INSERT INTO witness VALUES(1,'fixture',0,'genesis',1,1,1,?)").run(digest);
  }finally{for(const d of [c,j,w])d.close();}
  for(const path of [paths.control,paths.journal,paths.witness])chmodSync(path,0o600);
  return paths;
}
export function certificates(root){
  const dir=join(root,"tls");mkdirSync(dir,{mode:0o700});
  const sh=(...args)=>execFileSync("openssl",args,{cwd:dir,stdio:["ignore","ignore","ignore"]});
  sh("req","-x509","-newkey","rsa:2048","-sha256","-nodes","-keyout","ca.key","-out","ca.pem","-days","1","-subj","/CN=RQXP disposable test CA");
  for(const n of ["server","client","other"]){
    sh("req","-newkey","rsa:2048","-sha256","-nodes","-keyout",n+".key","-out",n+".csr","-subj",n==="server"?"/CN=rqxp-operations.local":"/CN=fixture-"+n);
    sh("x509","-req","-in",n+".csr","-CA","ca.pem","-CAkey","ca.key","-CAcreateserial","-out",n+".pem","-days","1","-sha256");
    chmodSync(join(dir,n+".key"),0o600);
  }
  const ca=readFileSync(join(dir,"ca.pem"));
  const load=n=>({ca,cert:readFileSync(join(dir,n+".pem")),key:readFileSync(join(dir,n+".key"))});
  const fp=n=>new X509Certificate(load(n).cert).fingerprint256;
  return {server:load("server"),client:load("client"),other:load("other"),serverPin:fp("server"),peer:fp("client"),dir};
}
export function clean(root){rmSync(root,{recursive:true,force:true});}
