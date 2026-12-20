import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
import { bullmq } from "@rooqx-pay/core/queue/bullmq";
import { parseConfig, readQueueAdapter, readSecretString } from "../../src/foundation/config";

const key = "019baaaa-1234-7000-8000-000000000001";
const scope = {projectId: key, environment: "test" as const};

test("built ESM and CJS root and BullMQ subpath import without the optional peer or sockets", () => {
  for (const [mode, imports] of [
    ["module", "const {createPay}=await import('@rooqx-pay/core');const {bullmq}=await import('@rooqx-pay/core/queue/bullmq');"],
    ["commonjs", "const {createPay}=require('@rooqx-pay/core');const {bullmq}=require('@rooqx-pay/core/queue/bullmq');"]
  ]) {
    const guard = `const {registerHooks}=await import('node:module');let attempts=0;
      registerHooks({resolve(specifier,context,next){if(specifier==='bullmq'){attempts++;throw Object.assign(new Error('peer unavailable'),{code:'ERR_MODULE_NOT_FOUND'});}return next(specifier,context);}});`;
    const script = `void(async()=>{${guard}${imports}
      if(typeof createPay!=='function')process.exit(2);
      const q=bullmq();if(await q.enqueue({})!=='disabled'||attempts!==0)process.exit(3);await q.close();
      const data=${JSON.stringify({...scope, deliveryKey:key})};
      const enabled=bullmq({enabled:true,...data,redisUrl:'redis://127.0.0.1:6379'});
      if(await enabled.enqueue(data)!=='unavailable'||attempts!==1)process.exit(4);
      await enabled.close();
    })().catch(()=>process.exit(5));`;
    execFileSync(process.execPath, ["--input-type=" + mode, "-e", script], {timeout: 5000});
  }
});

test("built adapter fits existing handle config and default postgres stays independent", async () => {
  const q = bullmq({enabled: true, ...scope, redisUrl: "redis://127.0.0.1:6379"});
  try {
    const base = {environment: "test" as const, deployment: "local" as const,
      database: "postgresql://synthetic:synthetic@localhost:5432/rooqx_pay"};
    expect(parseConfig(base).queue.mode).toBe("postgres");
    const config = parseConfig({...base, queue: {mode: "bullmq", adapter: q}});
    expect(config.queue.mode).toBe("bullmq");
    if (config.queue.mode === "bullmq" && config.queue.source === "handle")
      expect(readQueueAdapter(config.queue.adapter)).toBe(q);
    else throw new Error("Expected queue handle");
    const configured = parseConfig({...base, queue: {mode: "bullmq"}}, {REDIS_URL: "redis://LOCALHOST:6379/2"});
    if (configured.queue.mode !== "bullmq" || configured.queue.source !== "url") throw new Error("Expected URL source");
    const urlAdapter = bullmq({enabled: true, ...scope, redisUrl: readSecretString(configured.queue.redisUrl)});
    await urlAdapter.close();
    expect(() => bullmq({enabled: true, ...scope, redisUrl: "redis://remote.example.invalid"})).toThrow();
  } finally { await q.close(); }
});
