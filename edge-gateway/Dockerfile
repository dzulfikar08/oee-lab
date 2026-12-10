FROM rust:1-slim-bookworm AS build
WORKDIR /src
# dependencies first, so code changes do not rebuild them
COPY edge-gateway/Cargo.toml edge-gateway/Cargo.lock ./
RUN mkdir src && echo "fn main() {}" > src/main.rs && cargo build --release && rm -rf src
COPY edge-gateway/src ./src
RUN touch src/main.rs && cargo build --release

FROM debian:bookworm-slim
WORKDIR /app
COPY --from=build /src/target/release/edge-gateway /usr/local/bin/edge-gateway
COPY contract /app/contract
ENV ASSETS=/app/contract/assets/plant-sg01.json OUTBOX=/data/outbox.db
VOLUME /data
EXPOSE 8082
CMD ["edge-gateway"]
