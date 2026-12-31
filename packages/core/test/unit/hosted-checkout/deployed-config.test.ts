import { expect,test } from "vitest";
import { createPay } from "../../../src";
import type { PayConfig } from "../../../src/types";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";

test("deployed checkout does not admit a self-issued qualification or caller recovery callback",async()=>{
  const projectId=id(),privacy={installationId:"fixture-installation",readinessNonce:id()};
  const config:PayConfig={projectId,environment:"test",deployment:"deployed",database:"postgres://localhost/synthetic",
    appOrigin:"https://merchant.invalid",allowedDestinations:["/ok","/cancel"],privacy,authorize:()=>null};
  let calls=0;
  const forbidden=()=>{calls++;throw Error("must not invoke caller authority");};
  const recovery={projectId,environment:"test" as const,...privacy,reconcile:async()=>forbidden()};
  const ordinary=createPay(config);
  try {await expect(ordinary.checkout.presentation("missing")).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});}
  finally {await ordinary.close();}
  // A scope-matching callback, a selected issuer, or a locally signed record cannot become independent authority.
  const candidates=[
    {kind:"installed-deployed-checkout-v1",projectId,environment:"test",...privacy,issuer:"self",qualification:{verified:true},send:forbidden},
    {kind:"installed-deployed-checkout-v1",projectId,environment:"test",...privacy,qualification:{verified:true},resolve:forbidden},
    {kind:"synthetic-checkout-v1",projectId,environment:"test",...privacy,qualification:{verified:true},send:forbidden}
  ];
  for(const checkoutStart of candidates)expect(()=>createPay({...config,recovery,checkoutStart} as unknown as PayConfig))
    .toThrow(expect.objectContaining({code:"VALIDATION_ERROR"}));
  expect(calls).toBe(0);
});
