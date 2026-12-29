/** @type {import("next").NextConfig} */
const config = {
  // Core is a built server package; leave native Node imports and adapter identity intact.
  serverExternalPackages: ["@rooqx-pay/core"],
  transpilePackages: ["@rooqx-pay/dashboard"],
  // Development request logs must never retain a checkout capability path.
  logging: { incomingRequests: false },
  async headers() {
    return [{ source: "/:path*", headers: [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Permissions-Policy", value: "payment=(), camera=(), microphone=(), geolocation=()" }
    ] }];
  },
  eslint: { ignoreDuringBuilds: true }, // The root lint gate runs separately.
  experimental: { cpus: 1 }
};
export default config;
