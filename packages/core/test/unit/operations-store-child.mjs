import {registerHooks} from "node:module";
const hooks=registerHooks({resolve(s,c,next){if(s.startsWith(".")&&!/\.[a-z]+$/i.test(s)&&c.parentURL?.includes("/packages/core/src/"))return next(s+".ts",c);return next(s,c);}});
const {OperationsAuthorityStore}=await import("../../src/infra/database/operations-authority.ts");
hooks.deregister();
const paths=JSON.parse(process.argv[2]),peer=process.argv[3],id=process.argv[4];
const store=await OperationsAuthorityStore.open(paths);
process.send("ready");
process.once("message",()=>{
  const g=store.current(peer),won=!!g&&store.admit(g,"doctor",id);
  store.close();
  process.send({won},()=>process.disconnect());
});
