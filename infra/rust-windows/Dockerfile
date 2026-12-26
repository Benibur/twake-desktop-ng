# tdesk-rust-windows: cross-compiles the Twake Desktop NG core for Windows x86_64 from Linux,
# GNU target (x86_64-pc-windows-gnu + mingw-w64): no MSVC toolchain, no Microsoft license to accept.
# Usage (rootless Docker, nothing installed on the host):
#   docker build -t tdesk-rust-windows:1 infra/rust-windows
#   docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core \
#     tdesk-rust-windows:1 cargo build --release --target x86_64-pc-windows-gnu -p twake-vfs-windows
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 \
    RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config ca-certificates curl git cmake nasm clang libclang-dev \
      gcc-mingw-w64-x86-64 g++-mingw-w64-x86-64 binutils-mingw-w64-x86-64 \
    && rm -rf /var/lib/apt/lists/*
# POSIX threads flavour of mingw (C11 threads/atomics in bundled C code).
RUN update-alternatives --set x86_64-w64-mingw32-gcc /usr/bin/x86_64-w64-mingw32-gcc-posix \
    && update-alternatives --set x86_64-w64-mingw32-g++ /usr/bin/x86_64-w64-mingw32-g++-posix
ARG RUST_TOOLCHAIN=stable
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain ${RUST_TOOLCHAIN} \
      --component clippy,rustfmt --target x86_64-pc-windows-gnu \
    && rustc --version && cargo --version
ENV CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc \
    CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-gcc \
    CXX_x86_64_pc_windows_gnu=x86_64-w64-mingw32-g++ \
    AR_x86_64_pc_windows_gnu=x86_64-w64-mingw32-ar
WORKDIR /repo/core
