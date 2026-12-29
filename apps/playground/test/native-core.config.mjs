// This supplemental configuration retains the frozen integration assertions,
// test/hook deadlines and sequential files. Only the actual server provisioner
// changes from Docker to native PostgreSQL 16. Official Docker remains separate.
import { fileURLToPath } from "node:url";
const root=fileURLToPath(new URL("../../../packages/core/",import.meta.url));
export default {
 root,
 resolve:{alias:{"@testcontainers/postgresql":fileURLToPath(new URL("./native-postgres-container.mjs",import.meta.url))}},
 test:{name:"native-core-042",include:["test/integration/**/*.test.ts"],environment:"node",passWithNoTests:false,fileParallelism:false,testTimeout:60000,hookTimeout:180000}
};
