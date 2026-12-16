import { unavailable } from "../../foundation/unavailable";

/** Reserved public entry point. No financial behavior is available in Slice 0. */
export function createPay(_config: unknown): never {
  void _config;
  return unavailable("createPay");
}
