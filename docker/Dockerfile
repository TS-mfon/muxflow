# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
COPY migrations ./migrations

RUN pnpm install --frozen-lockfile \
  && pnpm -r build

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production
ENV MUXFLOW_MIGRATIONS_DIR=/app/migrations

WORKDIR /app

COPY --from=builder --chown=node:node /app /app

USER node

EXPOSE 3000 9101 9102

CMD ["node", "apps/api/dist/server.js"]
