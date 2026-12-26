import type { Pay,PayConfig } from "../../types";
/** Construct the server-only SDK. Validate configuration eagerly; close when the host shuts down. */
export declare function createPay(config:PayConfig):Pay;
