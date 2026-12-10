FROM oven/bun:1.4-alpine
WORKDIR /app/machine-app
COPY machine-app/package.json machine-app/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY contract /app/contract
COPY machine-app/ ./
ENV CONTRACT_DIR=/app/contract
EXPOSE 8081
CMD ["bun", "src/main.ts"]
