import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseProviderJson, opaqueId, decimalToken } from "../../../../src/infra/providers/contract";

describe("T13 lossless provider JSON", () => {
  it("preserves adjacent unsafe integer IDs through nested schema validation", () => {
    const schema = z.object({ data: z.array(z.object({ id: opaqueId })) });
    expect(parseProviderJson('{"data":[{"id":9007199254740992},{"id":9007199254740993},{"id":"001"}]}', schema))
      .toEqual({ data: [{ id: "9007199254740992" }, { id: "9007199254740993" }, { id: "001" }] });
  });
  it.each(['{"id":1.5}', '{"id":1e3}', '{"id":-1}', '{"id":null}', '{"id":', '{"id":true}'])("rejects invalid ID or document %s", raw => {
    expect(() => parseProviderJson(raw, z.object({ id: opaqueId }))).toThrow();
  });
});

it.each(['{"id":1,"id":2}', '{"id":01}', '{"id":1}junk', '{"id":1,}', '{"id":"\\uZZZZ"}', '{"__proto__":{}}'])("quarantines malformed or ambiguous JSON %s", raw => {
  expect(() => parseProviderJson(raw, z.object({ id: opaqueId }))).toThrow();
});

it("bounds depth and document size", () => {
  expect(() => parseProviderJson("[".repeat(65) + "0" + "]".repeat(65), z.unknown())).toThrow();
  expect(() => parseProviderJson('"' + "x".repeat(1_048_576) + '"', z.string())).toThrow();
});

it("preserves exact decimals and rejects exponent or excess token limits", () => {
  expect(parseProviderJson('{"amount":9007199254740993.01}', z.object({ amount: decimalToken }))).toEqual({ amount: "9007199254740993.01" });
  expect(() => parseProviderJson('{"amount":1e3}', z.object({ amount: decimalToken }))).toThrow();
  expect(() => parseProviderJson('{"id":' + "9".repeat(129) + '}', z.object({ id: opaqueId }))).toThrow();
});
