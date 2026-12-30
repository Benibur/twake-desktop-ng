# tdesk-build: reproducible Linux packaging of Twake Desktop NG (twake-sync + Electron app -> deb, rpm, AppImage).
# Ubuntu 22.04 = oldest supported Linux (glibc 2.35, ADR 006): what is built here runs on every newer distro.
# Used by `bin/build linux` (rootless Docker, nothing installed on the host) and by the CI job "linux-packages".
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 \
    RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:/usr/local/node/bin:$PATH \
    COREPACK_HOME=/usr/local/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# Rust core (FUSE headers for the fuser crate) and packaging tools: rpm (rpmbuild, for electron-builder's
# rpm target), fakeroot and dpkg for deb. fpm and the AppImage tools are downloaded by electron-builder.
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config libfuse3-dev fuse3 ca-certificates curl git xz-utils clang libclang-dev \
      rpm fakeroot dpkg-dev file \
    && rm -rf /var/lib/apt/lists/*
ARG RUST_TOOLCHAIN=stable
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain ${RUST_TOOLCHAIN} \
    && rustc --version && cargo --version
# Node 24 (official build, checksum verified) + pnpm through corepack, pinned like the repo's packageManager.
ARG NODE_VERSION=24.21.0
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o /tmp/node.tar.xz \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" | grep " node-v${NODE_VERSION}-linux-x64.tar.xz\$" \
       | cut -d' ' -f1 | sed 's#$#  /tmp/node.tar.xz#' | sha256sum -c - \
    && mkdir -p /usr/local/node && tar -xJf /tmp/node.tar.xz -C /usr/local/node --strip-components=1 && rm /tmp/node.tar.xz \
    && corepack enable --install-directory /usr/local/node/bin pnpm && corepack prepare pnpm@12.4.2 --activate \
    && pnpm --version && chmod -R a+rwX /usr/local/corepack
WORKDIR /work
