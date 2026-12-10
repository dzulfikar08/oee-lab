FROM oven/bun:1.4-alpine
WORKDIR /app/reporting-service
COPY reporting-service/package.json reporting-service/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY contract /app/contract
COPY clickhouse/oee_report.sql /app/clickhouse/oee_report.sql
COPY reporting-service/ ./
ENV CONTRACT_DIR=/app/contract
EXPOSE 8787
CMD ["bun", "src/main.ts"]
