# tdesk-e2e: graphical Linux test environment for Twake Desktop NG (Ubuntu 22.04 = oldest supported).
# Xvfb + openbox + D-Bus session + minimal StatusNotifierWatcher + gnome-keyring, FUSE 3, tc/iproute2,
# Electron runtime libraries, Node 24. Run with: --device /dev/fuse --cap-add SYS_ADMIN --cap-add NET_ADMIN
# --security-opt apparmor=unconfined (see bin/e2e).
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 TZ=Europe/Paris
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb xauth openbox x11-utils imagemagick dbus dbus-x11 python3 python3-dbus python3-gi libglib2.0-bin \
      gnome-keyring libsecret-1-0 libnotify-bin \
      fuse3 squashfs-tools squashfuse attr iproute2 iputils-ping curl ca-certificates xz-utils \
      libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxtst6 libatk-bridge2.0-0 libdrm2 libxkbcommon0 \
      libxcomposite1 libxdamage1 libxrandr2 libpango-1.0-0 libcups2 libayatana-appindicator3-1 \
      fonts-dejavu-core fonts-noto-core \
    && rm -rf /var/lib/apt/lists/*
ARG NODE_VERSION=24.11.1
RUN curl -fsSL https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz \
      | tar -xJ -C /usr/local --strip-components=1 \
    && node --version
COPY sni-watcher.py session.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/session.sh /usr/local/bin/sni-watcher.py
WORKDIR /repo
ENTRYPOINT ["/usr/local/bin/session.sh"]
