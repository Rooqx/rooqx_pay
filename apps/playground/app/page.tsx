import { RooqxPayDashboard } from "@rooqx-pay/dashboard";
import type { Environment } from "@rooqx-pay/core/types";

const environment: Environment = "test";
export default function Home() {
  return (
    <main>
      <p className="label">Rooqx Pay</p>
      <h1>Local verification playground</h1>
      <p>Slice 0 · {environment} environment</p>
      <p>The architecture scaffold is ready for review. Payments, credits, trials and administration are not implemented yet.</p>
      <RooqxPayDashboard environment={environment} />
    </main>
  );
}
