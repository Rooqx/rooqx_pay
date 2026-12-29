import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const root=new URL("../../../",import.meta.url);
const read=name=>readFileSync(new URL(name,root),"utf8");
test("Postgres receives only explicit database settings; nested secrets are excluded",()=>{
  const compose=read("compose.yaml").split("  standalone:")[0];
  assert.doesNotMatch(compose,/env_file/);
  for(const name of ["POSTGRES_USER","POSTGRES_PASSWORD","POSTGRES_DB"])assert.match(compose,new RegExp("^      "+name+":","m"));
  const ignore=read(".dockerignore");
  assert.match(ignore,/^\*\*\/\.env$/m);
  assert.match(ignore,/^\*\*\/\.env\.\*$/m);
  assert.doesNotMatch(read("apps/standalone/Dockerfile"),/COPY --from=build[^\n]* \/app \/app/);
});
