import { expect, test } from "vitest";
import { deliverySignal } from "../../src/infra/queue/bullmq/identity";
import { generateUuidV7 } from "../../src/infra/database/uuid";

test("F22 queue rejects credentials, reusable URLs, bank and identity canaries without echoing them",()=>{
  const signal={projectId:generateUuidV7(),environment:"test",deliveryKey:generateUuidV7()};
  expect(deliverySignal(signal)).toEqual(signal);
  for(const field of ["credential","checkoutUrl","bankDetails","contact"]) {
    const canary="synthetic-private-canary-"+field;
    expect(()=>deliverySignal({...signal,[field]:canary})).toThrow();
    expect(()=>deliverySignal({...signal,[field]:canary})).not.toThrow(canary);
  }
});
