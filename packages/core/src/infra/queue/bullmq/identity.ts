import { types } from "node:util";
import { assertUuidV7 } from "../../database/uuid";
import { RooqxError } from "../../../foundation/errors";

/** The only information sent through Redis. PostgreSQL owns the envelope and receipt. */
export interface DeliverySignal {
  readonly projectId: string;
  readonly environment: "test" | "live";
  readonly deliveryKey: string;
}

/** A queue hint is not a delivery acknowledgment. */
export type SignalResult = "queued" | "disabled" | "unavailable";

/** Validate and copy an allowlisted signal before admitting it across a queue boundary. */
export function deliverySignal(value: unknown): DeliverySignal {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value))
    throw new RooqxError("VALIDATION_ERROR");
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 3 || !["projectId", "environment", "deliveryKey"].every(key =>
    keys.includes(key) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, "value")))
    throw new RooqxError("VALIDATION_ERROR");
  const {projectId, environment, deliveryKey} = value as DeliverySignal;
  if (environment !== "test" && environment !== "live") throw new RooqxError("VALIDATION_ERROR");
  return {projectId: assertUuidV7(projectId), environment, deliveryKey: assertUuidV7(deliveryKey)};
}
