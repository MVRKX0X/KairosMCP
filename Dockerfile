# Node 20 image, matching the main Kairos app deployment (Northflank).
FROM node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json* tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:20-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY scripts/migrate.mjs scripts/audit.mjs ./scripts/
COPY package.json ./
USER node
EXPOSE 8080
# Migrations run in a separate process with owner credentials.
CMD ["node", "dist/index.js"]
