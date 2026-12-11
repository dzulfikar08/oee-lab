FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
# The base image's packages with their security fixes (tools/bundle.sh scans every release)
RUN apk upgrade --no-cache
WORKDIR /app/machine-app
COPY machine-app/package.json machine-app/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY contract /app/contract
COPY machine-app/ ./
ENV CONTRACT_DIR=/app/contract
EXPOSE 8081
CMD ["bun", "src/main.ts"]
