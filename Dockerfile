FROM node:24-alpine AS build
WORKDIR /app
RUN npm install --global --no-audit --no-fund pnpm@11.24.0
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build && node scripts/build-registry.js

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app /app
RUN mkdir -p /app/.data && chown node:node /app/.data
USER node
CMD ["node", "core/services/gateway/dist/server-entry.js"]
