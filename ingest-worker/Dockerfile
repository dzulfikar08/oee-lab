FROM rust:1-slim-bookworm AS build
WORKDIR /src
# dependencies first, so code changes do not rebuild them
COPY ingest-worker/Cargo.toml ingest-worker/Cargo.lock ./
RUN mkdir src && echo "fn main() {}" > src/main.rs && cargo build --release && rm -rf src
COPY ingest-worker/src ./src
RUN touch src/main.rs && cargo build --release

FROM debian:bookworm-slim
WORKDIR /app
COPY --from=build /src/target/release/ingest-worker /usr/local/bin/ingest-worker
COPY contract /app/contract
ENV CONTRACT_DIR=/app/contract
CMD ["ingest-worker"]
