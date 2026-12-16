/** @type {import("next").NextConfig} */
const config = {
  transpilePackages: ["@rooqx-pay/core", "@rooqx-pay/dashboard"],
  eslint: { ignoreDuringBuilds: true }, // The root lint gate runs separately.
  experimental: { cpus: 1 }
};
export default config;
