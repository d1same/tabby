FROM node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    TABBY_DATA_DIR=/data \
    TABBY_DISPLAY_RESOLUTION=1600x960 \
    TABBY_GATEWAY_PORT=8080

# Install Xvfb, PulseAudio, Openbox, Supervisord, VA-API drivers, Electron runtime libraries, and full Emoji + Latin fonts
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb \
    pulseaudio \
    pulseaudio-utils \
    libasound2-plugins \
    libva2 \
    mesa-va-drivers \
    openbox \
    supervisor \
    dbus-x11 \
    xclip \
    xauth \
    x11-xserver-utils \
    curl \
    ca-certificates \
    fonts-noto-core \
    fonts-noto-color-emoji \
    fonts-liberation \
    libgtk-3-0 \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libgbm1 \
    libasound2 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libxss1 \
    libxtst6 \
    libxshmfence1 \
    vainfo \
    && ( [ "$(dpkg --print-architecture)" != "amd64" ] || apt-get install -y --no-install-recommends intel-media-va-driver i965-va-driver || true ) \
    && ARCH="$(dpkg --print-architecture)" \
    && DEB="selkies-2.2.1-debianbookworm-${ARCH}.deb" \
    && case "${ARCH}" in \
         amd64) EXPECTED_SHA256="c4f3330e9774afd8975a812df4f701cd3cf5f58c7481dfbe12b4cbda49f3a753" ;; \
         arm64) EXPECTED_SHA256="dfa4517d5eef9ae10105360af58ca7d1c65a72c09e704554542a6e13013ab7e5" ;; \
         *) echo "Unsupported architecture: ${ARCH}" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "https://github.com/selkies-project/selkies/releases/download/2.2.1/${DEB}" -o "/tmp/${DEB}" \
    && echo "${EXPECTED_SHA256}  /tmp/${DEB}" | sha256sum -c - \
    && apt-get install -y --no-install-recommends "/tmp/${DEB}" \
    && rm -f "/tmp/${DEB}" \
    && rm -rf /var/lib/apt/lists/*

# Route ALSA audio to PulseAudio so Electron apps stream audio & mic over Selkies Opus
RUN printf 'pcm.!default {\n  type pulse\n}\nctl.!default {\n  type pulse\n}\n' > /etc/asound.conf

# Create non-root tabby user (with video/render groups for /dev/dri VA-API), X11, and PulseAudio runtime dirs
RUN groupadd -f render && \
    groupadd -f video && \
    useradd -m -s /bin/bash -u 1001 -G video,render tabby && \
    mkdir -p /app /data /tmp/.X11-unix /tmp/pulse /tmp/runtime-tabby && \
    chmod 1777 /tmp/.X11-unix && \
    chmod 700 /tmp/pulse /tmp/runtime-tabby && \
    chown -R tabby:tabby /app /data /tmp/pulse /tmp/runtime-tabby

WORKDIR /app

# Copy workspace manifests & lockfile first for reproducible Docker layer caching
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/tabby-gateway/package.json ./apps/tabby-gateway/
COPY apps/tabby-core/package.json ./apps/tabby-core/
COPY apps/tabby-desktop/package.json ./apps/tabby-desktop/

RUN --mount=type=cache,target=/root/.npm \
    npm ci --workspace=@tabby/shared --workspace=@tabby/gateway --workspace=@tabby/core --prefer-offline --no-audit --no-fund && \
    if [ -f /app/node_modules/electron/install.js ] && [ ! -f /app/node_modules/electron/dist/electron ]; then \
      node /app/node_modules/electron/install.js; \
    fi

# Copy source code and build Docker artifacts
COPY packages ./packages
COPY apps/tabby-gateway ./apps/tabby-gateway
COPY apps/tabby-core ./apps/tabby-core
COPY docker ./docker

RUN npm run build:docker && \
    mkdir -p /data/profiles /data/config /data/shared-files/Uploads /data/shared-files/Downloads && \
    chmod +x /app/docker/entrypoint.sh /app/docker/start-selkies.sh /app/docker/start-tabby-core.sh /app/docker/start-xvfb.sh && \
    chown -R root:root /app && chmod -R go-w /app && \
    chown -R tabby:tabby /data

USER tabby

EXPOSE 8080 59000/udp

VOLUME ["/data/profiles", "/data/config", "/data/shared-files"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${TABBY_GATEWAY_PORT:-8080}/api/health" || exit 1

ENTRYPOINT ["/app/docker/entrypoint.sh"]
