# tdesk-qemu: QEMU/KVM runner for the Twake Desktop NG test VMs (rootless Docker, crun + /dev/kvm).
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      qemu-system-x86 qemu-utils ovmf swtpm swtpm-tools genisoimage socat iproute2 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENTRYPOINT []
