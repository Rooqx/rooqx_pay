import { unavailable } from "../../../foundation/unavailable";

/** Provider implementation is scheduled for Slice 2. */
export function stripe(_options?: unknown): never {
  void _options;
  return unavailable("stripe adapter");
}
