import { expect, test } from "vitest";
import { publicBalance, validateCommand } from "../../../../src/domain/credits/ledger";
import { generateUuidV7 } from "../../../../src/infra/database/uuid";

test("public balances reject unsafe totals instead of rounding", () => {
  expect(publicBalance({available: 9007199254740991n, held: 0n, expired: 2n})).toEqual({
    available: Number.MAX_SAFE_INTEGER, held: 0, expired: 2
  });
  expect(() => publicBalance({available: 9007199254740993n, held: 0n, expired: 0n})).toThrow(expect.objectContaining({code: "VALIDATION_ERROR"}));
});
test("validates scope, command identity and reason", () => {
  const command = {projectId: generateUuidV7(), customerId: generateUuidV7(), environment: "test" as const, groupId: generateUuidV7(), reason: "promotion"};
  expect(() => validateCommand(command)).not.toThrow();
  for (const bad of [{groupId: "missing"}, {customerId: "other"}, {projectId: "bad"}, {reason: "  "}, {reason: "a".repeat(257)}]) {
    expect(() => validateCommand({...command, ...bad})).toThrow(expect.objectContaining({code: "VALIDATION_ERROR"}));
  }
});
