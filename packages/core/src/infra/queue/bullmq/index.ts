import { createBullmq, type BullmqAdapter, type BullmqOptions, type BullmqPeer } from "./runtime";

export type { BullmqAdapter, BullmqOptions } from "./runtime";
export type { DeliverySignal, SignalResult } from "./identity";

/** Opt-in delivery acceleration; no options means no peer import or Redis connection.
 * Install BullMQ 5 separately. Call close() during host shutdown.
 */
export function bullmq(options: BullmqOptions = {enabled: false}): BullmqAdapter {
  return createBullmq(options, async () => {
    // Resolve the optional peer only on explicit use, including from CommonJS builds.
    const peer: string = "bullmq";
    return await import(peer) as BullmqPeer;
  });
}
