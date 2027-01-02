# Pinned by digest; Dependabot proposes updates.
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS base
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pil poppler-utils fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

FROM base AS build

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig*.json ./
COPY apps/service/package.json apps/service/package.json
COPY apps/broker/package.json apps/broker/package.json
RUN pnpm install --frozen-lockfile

COPY apps apps
COPY tests tests
COPY deploy deploy
COPY .gitignore .prettierrc.json eslint.config.mjs vitest.config.ts ./
RUN pnpm check

# Apart from the runtime image, which would otherwise carry pnpm and its download cache.
FROM base AS modules

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/service/package.json apps/service/package.json
COPY apps/broker/package.json apps/broker/package.json
RUN pnpm install --prod --frozen-lockfile

FROM base AS runtime

WORKDIR /app
RUN chown node:node /app
USER node

COPY --chown=node:node LICENSE ./
COPY --chown=node:node --from=modules /app ./
COPY --chown=node:node --from=build /app/apps/service/dist apps/service/dist
COPY --chown=node:node --from=build /app/apps/service/src/report-reader.py apps/service/dist/report-reader.py
COPY --chown=node:node --from=build /app/apps/service/public apps/service/public
COPY --chown=node:node --from=build /app/apps/broker/dist apps/broker/dist
# Where the service keeps its usage counts (USAGE_DIR); a mounted volume takes this owner.
RUN mkdir usage

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080

EXPOSE 8080
# Without a shell: at the time limit Docker ends the process it started, and would leave node running.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/readyz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

CMD ["node", "apps/service/dist/index.js"]
