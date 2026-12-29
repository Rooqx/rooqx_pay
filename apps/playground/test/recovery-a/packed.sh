#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT="$(realpath "${1:?restored checkout}")"
STORE="$(realpath "${2:?private pnpm store}")"
cd "$ROOT"
git merge-base --is-ancestor 586495d8139745d937b479789f1423de5257bbd4 HEAD
T="$(mktemp -d /tmp/rqxp042_packed_XXXXXXXX)"
trap 'rm -rf -- "$T"' EXIT
pnpm --filter @rooqx-pay/core pack --pack-destination "$T"
tar -tzf "$T/rooqx-pay-core-0.0.0.tgz" > "$T/contents"
if grep -E "recovery-a|rqxp042-recovery|(^|/)test(/|$)" "$T/contents"; then echo "Fixture leaked into packaged SDK"; exit 1; fi
cat "$T/contents"
mkdir "$T/consumer"; cd "$T/consumer"
node - <<'JS'
const fs=require("node:fs");
fs.writeFileSync("package.json",JSON.stringify({name:"rqxp042-packed-sdk-fixture",private:true,type:"module",version:"0.0.0",dependencies:{"@rooqx-pay/core":"file:../rooqx-pay-core-0.0.0.tgz"}},null,2));
const pins={"kysely":"0.28.20","pg":"8.23.1","zod":"4.6.7","pg-connection-string":"2.14.1","pg-pool":"3.14.0","pg-protocol":"1.16.1","pg-types":"2.2.0","pgpass":"1.0.5","pg-cloudflare":"1.4.1","pg-int8":"1.0.1","postgres-array":"2.0.0","postgres-bytea":"1.0.1","postgres-date":"1.0.7","postgres-interval":"1.2.0","split2":"4.2.0","xtend":"4.0.2"};
fs.writeFileSync("pnpm-workspace.yaml","autoInstallPeers: false\noverrides:\n"+Object.entries(pins).map(([n,v])=>'  "'+n+'": "'+v+'"').join("\n")+"\n")
JS
pnpm install --offline --ignore-scripts --no-optional --store-dir "$STORE"
pnpm install --offline --frozen-lockfile --ignore-scripts --no-optional --store-dir "$STORE"
node --input-type=module - <<'JS'
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {realpathSync} from "node:fs";
import {createPay} from "@rooqx-pay/core";
import {stripe} from "@rooqx-pay/core/stripe";
import {migrateInstallation} from "@rooqx-pay/core/operations";
assert(realpathSync("node_modules/@rooqx-pay/core").includes("/node_modules/.pnpm/"));
for(const fn of [createPay,stripe,migrateInstallation])assert.equal(typeof fn,"function");
const require=createRequire(import.meta.url);
for(const fn of [require("@rooqx-pay/core").createPay,require("@rooqx-pay/core/stripe").stripe,require("@rooqx-pay/core/operations").migrateInstallation])assert.equal(typeof fn,"function");
assert.throws(()=>createPay({environment:"live",deployment:"local"}));
console.log("Actual packed public SDK ESM/CJS exports resolved; invalid configuration safely refused.");
JS
