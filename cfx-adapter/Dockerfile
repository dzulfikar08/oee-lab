FROM rust:1-slim-bookworm AS build
WORKDIR /src
# dependencies first, so code changes do not rebuild them
COPY cfx-adapter/Cargo.toml cfx-adapter/Cargo.lock ./
RUN mkdir src && echo "fn main() {}" > src/main.rs && cargo build --release && rm -rf src
COPY cfx-adapter/src ./src
RUN touch src/main.rs && cargo build --release

FROM debian:bookworm-slim
WORKDIR /app
COPY --from=build /src/target/release/cfx-adapter /usr/local/bin/cfx-adapter
COPY contract /app/contract

ENV ASSETS=/app/contract/assets/plant-sg01.json
CMD ["cfx-adapter"]
