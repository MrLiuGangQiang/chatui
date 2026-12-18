# syntax=docker/dockerfile:1.7
FROM node:22-alpine

ARG CHATUI_VERSION=0.0.0
ARG CHATUI_BUILD_SHA=unknown
ARG CHATUI_SOURCE_REVISION=unknown

LABEL org.opencontainers.image.title="ChatUI" \
    org.opencontainers.image.source="https://github.com/MrLiuGangQiang/chatui" \
    org.opencontainers.image.version="${CHATUI_VERSION}" \
    org.opencontainers.image.revision="${CHATUI_BUILD_SHA}"

RUN apk add --no-cache \
    ca-certificates

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8765 \
    UPSTREAM_TIMEOUT_MS=600000 \
    CHATUI_PID_DIR=/tmp/chatui \
    POSTGRES_URL= \
    USAGE_RANKING_LIMIT=10 \
    PG_POOL_MIN=0 \
    PG_POOL_MAX=10 \
    PG_IDLE_TIMEOUT_MS=30000 \
    PG_CONNECTION_TIMEOUT_MS=5000 \
    CHATUI_BUILD_SHA=${CHATUI_BUILD_SHA} \
    CHATUI_SOURCE_REVISION=${CHATUI_SOURCE_REVISION} \
    PATH=/usr/local/bin:/usr/bin:/bin

COPY version.json package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund
COPY server.js index.html app.js styles.css favicon.svg ./
COPY config ./config
COPY styles ./styles
# The no-build runtime copies the manifest-driven client (including the
# chat-job aggregate/transport modules and Agent contracts) directly;
# static.js composes their current bundle at request time.
COPY client ./client
COPY server ./server
COPY shared ./shared
COPY vendor ./vendor
COPY docs/releases ./docs/releases
COPY data ./data
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD node -e "const http=require('http');const req=http.get('http://127.0.0.1:'+(process.env.PORT||8765)+'/api/version',res=>process.exit(res.statusCode===200?0:1));req.on('error',()=>process.exit(1));req.setTimeout(2500,()=>{req.destroy();process.exit(1);});"
CMD ["node", "server.js"]
