import assert from "node:assert/strict";
import { test } from "node:test";
import { parseStringObject } from "../src/commands/string-object.ts";

test("decodes explicit bounded installation target without inherited properties", () => {
  const value = parseStringObject(' {"databaseName":"test","roles":{"owner":"operator"}} ', 4096);
  assert.equal(Object.getPrototypeOf(value), null);
  assert.equal(Object.getPrototypeOf(value.roles), null);
  assert.equal(value.roles.owner, "operator");
  assert.equal(value.databaseName, "test");
});
test("parses escaped quote, slash, Unicode, and delimiters only as string data", () => {
  const raw = JSON.stringify({ schema: 'x"}\\é', roles: { owner: "a:b,c" } });
  assert.equal(parseStringObject(raw, 4096).schema, 'x"}\\é');
  assert.equal(parseStringObject(raw, 4096).roles.owner, "a:b,c");
});
for (const raw of [
  '{"a":"1","a":"2"}', '{"a":"1","\\u0061":"2"}', '{"roles":{"owner":"a","owner":"b"}}',
  '{"roles":{"owner":"a","ow\\u006eer":"b"}}', '{"__proto__":"x"}',
  '{"roles":{"constructor":"x"}}', '{"prototype":"x"}', '{"a":{"b":{"c":"x"}}}',
  '{"a":true}', '{"a":null}', '{"a":1}', '{"a":[]}', '[]', 'null',
  '{"a":"x",}', '{"a":"x"}x', '{"a":"x"', '{"a": "unterminated}', '{"a":"\\q"}',
  '{"a":"x\ny"}', '', '\ufeff{}'
]) test("rejects malformed or ambiguous metadata: " + JSON.stringify(raw), () => {
  assert.throws(() => parseStringObject(raw, 4096));
});
test("enforces UTF-8 size, not just JS code unit count", () => {
  const raw = '{"a":"😀"}';
  assert.throws(() => parseStringObject(raw, raw.length));
  assert.equal(parseStringObject(raw, Buffer.byteLength(raw)).a, "😀");
});
