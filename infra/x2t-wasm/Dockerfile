# tdesk-x2t-wasm: toolchain to build x2t (ONLYOFFICE's document converter, ONLYOFFICE/core) to WebAssembly.
# Only the toolchain lives in the image (Ubuntu 22.04, qmake from Qt 6, emsdk pinned); the sources (core,
# build_tools, third-party libraries) are fetched at pinned revisions and compiled by build.sh, run by
# `bin/build x2t` in a container with a CPU limit, with its work tree in a Docker volume (incremental rebuilds).
# Approach and patches derived from CryptPad's onlyoffice-x2t-wasm v9.3.0+0 (the last release built from
# ONLYOFFICE/core rather than Euro-Office), AGPL-3.0: see app/README-office.md § 4 bis.
FROM ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
SHELL ["/bin/bash", "-c"]
RUN apt-get update && apt-get install -y --no-install-recommends \
      autoconf automake brotli build-essential ca-certificates cmake git lbzip2 libtool make patch \
      pkg-config python-is-python3 python3 qt6-base-dev qtchooser wget curl xz-utils zip unzip file \
    && rm -rf /var/lib/apt/lists/*
# emsdk 4.0.11 (the version CryptPad builds with), pinned to the tag's commit.
ARG EMSDK_VERSION=4.0.11
ARG EMSDK_COMMIT=d49219d03a41cd12f95a33ba84273c20d41fd350
RUN git clone https://github.com/emscripten-core/emsdk.git /emsdk \
    && cd /emsdk && git checkout -q "$EMSDK_COMMIT" \
    && ./emsdk install "$EMSDK_VERSION" && ./emsdk activate "$EMSDK_VERSION" \
    && rm -rf /emsdk/downloads/* \
    && chmod -R a+rwX /emsdk
RUN qtchooser -install qt6 "$(command -v qmake6)"
ENV QT_SELECT=qt6
WORKDIR /work
