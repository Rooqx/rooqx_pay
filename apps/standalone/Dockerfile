FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate
# Only build inputs are copied, never the whole workspace.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/tsconfig.json packages/core/tsup.config.ts packages/core/LICENSE packages/core/README.md ./packages/core/
COPY packages/core/src ./packages/core/src
COPY packages/dashboard/package.json packages/dashboard/tsconfig.json packages/dashboard/tsup.config.ts packages/dashboard/tsup.standalone.config.ts ./packages/dashboard/
COPY packages/dashboard/src ./packages/dashboard/src
COPY packages/cli/package.json ./packages/cli/
COPY packages/rqxp/package.json ./packages/rqxp/
COPY apps/playground/package.json ./apps/playground/
COPY apps/standalone/package.json apps/standalone/tsconfig.json apps/standalone/tsup.client.config.ts ./apps/standalone/
COPY apps/standalone/src ./apps/standalone/src
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @rooqx-pay/standalone... build
# Deploy the isolated production graph; do not copy the workspace or pnpm store.
RUN pnpm --filter @rooqx-pay/standalone deploy --prod --legacy /deploy \
    && mkdir -p /runtime \
    && cp -a /deploy/node_modules /deploy/package.json /runtime/ \
    && cp -a apps/standalone/dist /runtime/dist \
    && find /runtime/node_modules -type d \( -name test -o -name tests -o -name fixtures -o -name coverage \) -prune -exec rm -rf {} + \
    && find /runtime -type f \( -name '*.map' -o -name '.env' -o -name '.env.*' \) -delete

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001
COPY --from=build --chown=node:node /runtime/ /app/
USER node
EXPOSE 3001
CMD ["node", "dist/index.js"]
