FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS build
WORKDIR /app
COPY dashboard/package.json dashboard/bun.lock ./
RUN bun install --frozen-lockfile
COPY dashboard/ ./
RUN bun run build

FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
# The base image's packages with their security fixes (tools/bundle.sh scans every release)
RUN apk upgrade --no-cache
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY dashboard/server.ts ./
EXPOSE 8080
CMD ["bun", "server.ts"]
