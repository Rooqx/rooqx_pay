import { expect, test } from "vitest";
import { createCaseService } from "../../../../src/domain/payments/cases";
import type { DatabaseClient } from "../../../../src/infra/database/client";
import type { DatabaseSchema } from "../../../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../../../src/infra/database/uuid";

test("all case reads, imports and replays require fresh affirmative authorization before database access",async()=>{
  const s={projectId:id(),environment:"test" as const,customerId:id(),paymentId:id()};
  let calls=0;
  // No database capability is supplied: a denied operation must stop at authorization.
  const service=createCaseService({} as DatabaseClient<DatabaseSchema>,async()=>{calls++;return false;});
  for(const call of [()=>service.list(s),()=>service.get(s,id()),()=>service.timeline(s,id()),
    ()=>service.import(s,{} as never),()=>service.resolve(s,id(),{} as never),()=>service.check(s,id()),()=>service.claim(s,id())])
    await expect(call()).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(calls).toBe(7);
});
