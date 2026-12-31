import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
const require=createRequire(import.meta.url);
const expected={
  "@rooqx-pay/core":{".":["createPay"],"./operations":["migrateInstallation","doctorInstallation"],"./types":[],"./stripe":["stripe"],"./paystack":["paystack"],"./flutterwave":["flutterwave"],"./queue/bullmq":["bullmq"],"./queue/qstash":["qstash"]},
  "@rooqx-pay/dashboard":{".":["RooqxPayDashboard"],"./standalone":["standaloneAdminUI"],"./styles.css":null},
  "@rooqx-pay/cli":{".":["runCli"]},"rqxp":{".":["runCli"]}
};
for(const [name,paths] of Object.entries(expected)){
  const root=realpathSync(join(process.cwd(),"node_modules",name));
  const metadata=JSON.parse(readFileSync(join(root,"package.json")));
  assert.deepEqual(Object.keys(metadata.exports).sort(),Object.keys(paths).sort(),"unexpected public subpath drift");
  for(const [key,functions] of Object.entries(paths)){
    const path=name+(key==="."?"":key.slice(1));
    if(functions===null){
      const resolved=require.resolve(path);
      assert(resolved.endsWith(".css")&&readFileSync(resolved,"utf8").includes(".rqxp-"));
      // Styles are bundler inputs, not Node executable modules.
      assert.equal(realpathSync(new URL(import.meta.resolve(path))),realpathSync(resolved));
      continue;
    }
    const esm=await import(path),cjs=require(path);
    for(const f of functions){assert.equal(typeof esm[f],"function");assert.equal(typeof cjs[f],"function");}
    assert.deepEqual(Object.keys(esm).sort(),Object.keys(cjs).sort(),"CJS/ESM public surface drift: "+path);
  }
  assert.throws(()=>require(name+"/dist/index.js"),e=>e.code==="ERR_PACKAGE_PATH_NOT_EXPORTED");
}
const {createPay}=await import("@rooqx-pay/core");
assert.throws(()=>createPay({environment:"live",deployment:"local"}));
const {RooqxPayDashboard}=await import("@rooqx-pay/dashboard");
const markup=renderToStaticMarkup(React.createElement(RooqxPayDashboard,{environment:"test",sessionVersion:1}));
assert(markup.length>0);
console.log(JSON.stringify({runtime:process.version,esm:"pass",cjs:"pass",css:"pass",dashboardRender:"pass",badConfigDenied:true}));
