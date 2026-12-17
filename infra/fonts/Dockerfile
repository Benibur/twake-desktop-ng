# tdesk-fonts: toolchain to build ONLYOFFICE's font index generator (allfontsgen, ONLYOFFICE/core) natively and
# run it on our free font set (infra/fonts/build.sh, started by `bin/build fonts`). Only the toolchain lives in
# the image; sources (core, ICU, core-fonts) are fetched at pinned revisions by build.sh into a Docker volume.
FROM ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
SHELL ["/bin/bash", "-c"]
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git libboost-dev make patch pkg-config python-is-python3 python3 \
      qt6-base-dev qtchooser zip unzip file fontconfig \
    && rm -rf /var/lib/apt/lists/*
RUN qtchooser -install qt6 "$(command -v qmake6)"
ENV QT_SELECT=qt6
WORKDIR /work
