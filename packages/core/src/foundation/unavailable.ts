/** Fail closed until the corresponding vertical slice implements the contract. */
export function unavailable(feature: string): never {
  throw new Error(`Rooqx Pay Slice 0 scaffold: ${feature} is not implemented.`);
}
