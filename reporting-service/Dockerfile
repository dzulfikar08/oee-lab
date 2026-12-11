FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
# The base image's packages with their security fixes (tools/bundle.sh scans every release)
RUN apk upgrade --no-cache
WORKDIR /app/reporting-service
COPY reporting-service/package.json reporting-service/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY contract /app/contract
COPY clickhouse/oee_report.sql /app/clickhouse/oee_report.sql
COPY reporting-service/ ./
ENV CONTRACT_DIR=/app/contract
EXPOSE 8787
CMD ["bun", "src/main.ts"]
