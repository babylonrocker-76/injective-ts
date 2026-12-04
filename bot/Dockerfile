# --- build ---------------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# --- runtime ------------------------------------------------------------
FROM node:22-alpine
ENV NODE_ENV=production \
    DASHBOARD_PORT=8080 \
    STATE_FILE=/app/state/position.json
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
# le credenziali arrivano solo da variabili d'ambiente (env_file), mai dall'immagine
RUN mkdir -p /app/state && chown -R node:node /app/state
USER node
VOLUME ["/app/state"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
CMD ["node", "dist/server.js"]
