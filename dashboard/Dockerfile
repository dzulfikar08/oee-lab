FROM oven/bun:1.4-alpine AS build
WORKDIR /app
COPY dashboard/package.json dashboard/bun.lock ./
RUN bun install --frozen-lockfile
COPY dashboard/ ./
RUN bun run build

FROM oven/bun:1.4-alpine
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY dashboard/server.ts ./
EXPOSE 8080
CMD ["bun", "server.ts"]
