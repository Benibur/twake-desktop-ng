# tdesk-nautilus: Nautilus 46 (Ubuntu 24.04) + python3-nautilus under Xvfb, to check the Twake Desktop NG
# Nautilus extension (emblems, context menu) against a real twake-sync mount, without the shared VM.
# Usage: tests/nautilus/run.sh (builds this image as tdesk-nautilus:24.04).
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive LANG=fr_FR.UTF-8 LC_ALL=fr_FR.UTF-8 TZ=Europe/Paris
RUN apt-get update && apt-get install -y --no-install-recommends \
      nautilus python3-nautilus xvfb xauth dbus-x11 x11-utils xdotool imagemagick \
      fuse3 attr ca-certificates locales yaru-theme-icon adwaita-icon-theme fonts-ubuntu fonts-dejavu-core \
      at-spi2-core gvfs librsvg2-common \
    && sed -i 's/# fr_FR.UTF-8/fr_FR.UTF-8/' /etc/locale.gen && locale-gen \
    && rm -rf /var/lib/apt/lists/*
