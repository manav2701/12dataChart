# ---- server ----------------------------------------------------------------
FROM rust:1-alpine AS srv
RUN apk add --no-cache musl-dev
WORKDIR /b
# Cache the dependency tree separately from our own source.
COPY server/Cargo.toml ./Cargo.toml
RUN mkdir src && echo 'fn main(){}' > src/main.rs && cargo build --release && rm -rf src
COPY server/src ./src
RUN touch src/main.rs && cargo build --release

# ---- web -------------------------------------------------------------------
FROM node:22-alpine AS web
WORKDIR /w
COPY web/package.json web/package-lock.json* ./
RUN npm install
COPY web/ .
RUN npm run build

# ---- runtime ---------------------------------------------------------------
FROM alpine
RUN adduser -D -u 10001 app
COPY --from=srv /b/target/release/horizon /usr/local/bin/horizon
COPY --from=web /w/out /static
ENV STATIC_DIR=/static PORT=8080
USER app
EXPOSE 8080
CMD ["horizon"]
