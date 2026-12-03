# syntax=docker/dockerfile:1
# Tico Town market server: one token-scoped `POST /mcp` endpoint shared by every Tico instance.
FROM node:22-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/kernel/package.json packages/kernel/
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/bench/package.json packages/bench/
COPY packages/llm-runner/package.json packages/llm-runner/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter "@tico-town/mcp-server..." --filter "@tico-town/web..." --filter "@tico-town/llm-runner..."
COPY packages/kernel packages/kernel
COPY packages/mcp-server packages/mcp-server
COPY packages/llm-runner packages/llm-runner
COPY apps/web apps/web
RUN pnpm --filter "@tico-town/mcp-server..." --filter "@tico-town/web..." --filter "@tico-town/llm-runner..." build && rm -rf packages/*/dist/__tests__

# Runtime: compiled JS only. The server has no third-party runtime dependencies.
FROM node:22-slim
ENV NODE_ENV=production \
    TICO_TOWN_ALLOW_INSECURE_BIND=1
WORKDIR /app
COPY --from=build /app/packages/kernel/package.json node_modules/@tico-town/kernel/package.json
COPY --from=build /app/packages/kernel/dist node_modules/@tico-town/kernel/dist
# Town Packs: dist/town/loader.js imports ../../data/towns/*.json.
COPY --from=build /app/packages/kernel/data node_modules/@tico-town/kernel/data
COPY --from=build /app/packages/mcp-server/package.json node_modules/@tico-town/mcp-server/package.json
COPY --from=build /app/packages/mcp-server/dist node_modules/@tico-town/mcp-server/dist
COPY --from=build /app/packages/mcp-server/package.json packages/mcp-server/package.json
COPY --from=build /app/packages/mcp-server/dist packages/mcp-server/dist
COPY --from=build /app/packages/llm-runner/package.json packages/llm-runner/package.json
COPY --from=build /app/packages/llm-runner/dist packages/llm-runner/dist
COPY --from=build /app/apps/web/dist apps/web/dist
RUN mkdir -p /data/replays /data/tokens && chown -R node:node /data && chmod 700 /data/tokens
USER node
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Tokens go to 0600 files under /data/tokens (tokens.json and tokens.json.admin), never to the log.
CMD ["node", "packages/mcp-server/dist/httpCli.js", "--host", "0.0.0.0", "--port", "8787", "--tokens-out", "/data/tokens/tokens.json"]
