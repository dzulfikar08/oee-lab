FROM rust:1.98-slim-bookworm@sha256:ff521445a372125ed4f76e1453a1f8098f2d05332d1601d30db1c1f62757e730 AS build
WORKDIR /src
# dependencies first, so code changes do not rebuild them
COPY ingest-worker/Cargo.toml ingest-worker/Cargo.lock ./
RUN mkdir src && echo "fn main() {}" > src/main.rs && cargo build --release && rm -rf src
COPY ingest-worker/src ./src
RUN touch src/main.rs && cargo build --release

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
# The base image's packages with their security fixes (tools/bundle.sh scans every release)
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/target/release/ingest-worker /usr/local/bin/ingest-worker
COPY contract /app/contract
ENV CONTRACT_DIR=/app/contract
CMD ["ingest-worker"]
