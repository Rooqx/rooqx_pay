import { describe, expect, it, vi, beforeEach } from "vitest";
import { doctorInstallation } from "../../src/interfaces/operations";
import * as client from "../../src/infra/database/client";

vi.mock("../../src/infra/database/client",async importOriginal=>{
  const real=await importOriginal<typeof client>();
  return {...real,createDatabaseClient:vi.fn(),acquireManagedConnection:vi.fn()};
});
const roles={owner:"pay_owner",runtime:"pay_runtime",credentialWorker:"pay_worker",reporting:"pay_report",cleanup:"pay_cleanup",reportingEnvironment:"test" as const};
const target={databaseName:"fixture",schema:"merchant_pay",roles};
const marker="SYNTHETIC_DO_NOT_ECHO_9bd8";
const input={target,runtimeConnectionUrl:`postgres://pay_runtime:${marker}@127.0.0.1:1/fixture`};
const fakeClient={close:vi.fn(async()=>{})};
const fakeConnection={queryRaw:vi.fn(),markUnusable:vi.fn(),isUnusable:vi.fn(()=>false),releaseOnce:vi.fn()};
beforeEach(()=>{
  vi.clearAllMocks();
  vi.mocked(client.createDatabaseClient).mockReturnValue(fakeClient as unknown as client.DatabaseClient<unknown>);
  vi.mocked(client.acquireManagedConnection).mockResolvedValue(fakeConnection as unknown as client.ManagedConnection);
});
describe("read-only operations validation and cleanup",()=>{
  it("strict input validation, no network and no getter execution",async()=>{
    let getterCalls=0;
    const getter={...target,get schema(){getterCalls++;return target.schema;}};
    const proxy=new Proxy(target,{get(){throw Error(marker);}});
    const cases:unknown[]=[null,[],{...input,extra:marker},{...input,target:getter},{...input,target:proxy},
      {...input,target:{...target,roles:{...roles,owner:roles.runtime}}},{...input,target:{...target,schema:"public"}},
      {...input,runtimeConnectionUrl:input.runtimeConnectionUrl.replace("fixture","other")},
      {...input,runtimeConnectionUrl:input.runtimeConnectionUrl.replace("pay_runtime","pay_owner")},
      {...input,runtimeConnectionUrl:"postgres://pay_runtime:"+marker+"@example.invalid/fixture?sslmode=require"},
      {...input,runtimeConnectionUrl:"postgres://pay_runtime:"+marker+"@example.invalid/fixture?sslmode=verify-full&host=localhost"},
      {...input,runtimeConnectionUrl:"postgres://127.0.0.1/fixture"},
      {...input,runtimeConnectionUrl:"postgres://pay_runtime:"+marker+"@127.1/fixture"},
      {...input,runtimeConnectionUrl:"postgres://pay_runtime:"+marker+"@127.0.0.1/fixture#bad"}];
    for(const invalid of cases){
      const r=await doctorInstallation(invalid as typeof input);
      expect(r.checks[0]).toEqual({check:"connectivity",status:"fail",reason:"invalid_configuration"});
      expect(r.checks.slice(1).every(c=>c.status==="unavailable")).toBe(true);
      expect(JSON.stringify(r)).not.toContain(marker);
    }
    expect(getterCalls).toBe(0);expect(client.createDatabaseClient).not.toHaveBeenCalled();
  });
  it("binds identity before catalog access, uses read-only transaction and releases",async()=>{
    fakeConnection.queryRaw.mockImplementation(async(sql:string)=>{
      if(sql.includes("current_database"))return {rows:[{database_name:"other",session_name:roles.runtime,current_name:roles.runtime,read_only:"on",isolation:"repeatable read",elevated:false,membership:false}]};
      return {rows:[],command:sql.split(" ")[0]};
    });
    const result=await doctorInstallation(input);
    expect(result.checks.map(c=>c.status)).toEqual(["pass","fail","unavailable","unavailable","unavailable"]);
    const sql=fakeConnection.queryRaw.mock.calls.map(([q])=>q);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql).toContain("SET LOCAL search_path = pg_catalog");
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.some(q=>String(q).includes("pg_namespace"))).toBe(false);
    expect(fakeConnection.releaseOnce).toHaveBeenCalledTimes(1);
    expect(fakeClient.close).toHaveBeenCalledTimes(1);
  });
  it("reports refused connection without raw driver rejection, closes owned client",async()=>{
    vi.mocked(client.acquireManagedConnection).mockRejectedValueOnce(Error(marker));
    const result=await doctorInstallation(input);
    expect(result.checks[0]?.reason).toBe("connection_failed");
    expect(JSON.stringify(result)).not.toContain(marker);
    expect(fakeClient.close).toHaveBeenCalledTimes(1);
  });
  it("passes remote verify-full to the core policy without opening a real remote socket",async()=>{
    vi.mocked(client.acquireManagedConnection).mockRejectedValueOnce(Error(marker));
    await doctorInstallation({...input,runtimeConnectionUrl:`postgres://pay_runtime:${marker}@example.invalid/fixture?sslmode=verify-full`});
    expect(vi.mocked(client.createDatabaseClient).mock.calls[0]?.[0].database).toMatchObject({host:"example.invalid",tlsVerified:true});
  });
});
