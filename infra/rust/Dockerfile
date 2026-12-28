# tdesk-rust: Rust build environment for the Twake Desktop NG core (core/).
# Ubuntu 22.04 = oldest supported Linux (glibc 2.35, ADR 006): binaries built here run on every newer distro.
# Usage (rootless Docker, nothing installed on the host):
#   docker build -t tdesk-rust:22.04 infra/rust
#   docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core tdesk-rust:22.04 cargo build
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 \
    RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config libfuse3-dev fuse3 ca-certificates curl git clang libclang-dev \
    && rm -rf /var/lib/apt/lists/*
ARG RUST_TOOLCHAIN=stable
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain ${RUST_TOOLCHAIN} \
      --component clippy,rustfmt \
    && rustc --version && cargo --version
WORKDIR /repo/core
