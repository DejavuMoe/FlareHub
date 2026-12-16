# Keep in step with the bun version in mise.toml.
FROM oven/bun:1.4.5-alpine AS bun-base

FROM bun-base AS workspace
WORKDIR /app
RUN apk add --no-cache nodejs npm && npm install --global pnpm@12.29.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY packages/shared/package.json packages/shared/

FROM workspace AS build
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN pnpm --filter @flarehub/web build

FROM workspace AS prod-deps
RUN pnpm install --prod --frozen-lockfile

FROM bun-base AS runtime
WORKDIR /app
# Set by the release workflow to the tag being built; reported by /api/health.
ARG FLAREHUB_VERSION=dev
ENV FLAREHUB_VERSION=${FLAREHUB_VERSION} \
    FLAREHUB_DATA_DIR=/app/data \
    FLAREHUB_WEB_DIST=/app/apps/web/dist \
    PORT=3456 \
    HOST=0.0.0.0
# su-exec drops root in the entrypoint; the application itself never runs as root.
RUN apk add --no-cache su-exec && mkdir -p /app/data && chown bun:bun /app/data
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/server ./apps/server
COPY --from=prod-deps /app/packages/shared ./packages/shared
COPY --from=build /app/apps/server/src ./apps/server/src
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/packages/shared/src ./packages/shared/src
COPY LICENSE ./
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/flarehub-entrypoint
EXPOSE 3456
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD wget -q -O /dev/null http://127.0.0.1:3456/api/health || exit 1
ENTRYPOINT ["flarehub-entrypoint"]
CMD ["bun", "/app/apps/server/src/index.ts"]
