# Node 20 image, matching the main Kairos app deployment (Northflank).
FROM node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json* tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build

FROM node:20-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY scripts ./scripts
COPY package.json ./
USER node
EXPOSE 8080
# Schema push is additive-only; run migrations explicitly where table owners
# matter (see migrations/0001_init.sql and scripts/migrate.mjs).
CMD ["node", "dist/index.js"]
