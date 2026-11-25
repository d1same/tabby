FROM node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    TABBY_DATA_DIR=/data \
    TABBY_DISPLAY_RESOLUTION=1600x960 \
    TABBY_GATEWAY_PORT=8080

# Install Xtigervnc, Openbox, Supervisord, Electron runtime libraries, and full Emoji + Latin fonts
RUN apt-get update && apt-get install -y --no-install-recommends \
    tigervnc-standalone-server \
    openbox \
    supervisor \
    dbus-x11 \
    xclip \
    autocutsel \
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
    && rm -rf /var/lib/apt/lists/*

# Silence ALSA soundcard errors inside headless Docker containers
RUN printf 'pcm.!default {\n  type null\n}\nctl.!default {\n  type null\n}\n' > /etc/asound.conf

# Create non-root tabby user and X11 socket directory
RUN useradd -m -s /bin/bash -u 1001 tabby && \
    mkdir -p /app /data /tmp/.X11-unix && \
    chmod 1777 /tmp/.X11-unix && \
    chown -R tabby:tabby /app /data

WORKDIR /app

# Copy workspace manifests first for Docker layer caching
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/tabby-gateway/package.json ./apps/tabby-gateway/
COPY apps/tabby-core/package.json ./apps/tabby-core/

RUN npm install --workspace=@tabby/shared --workspace=@tabby/gateway --workspace=@tabby/core --no-audit --no-fund && \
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
    chmod +x /app/docker/entrypoint.sh /app/docker/start-tabby-core.sh && \
    chown -R tabby:tabby /app /data

USER tabby

EXPOSE 8080

VOLUME ["/data/profiles", "/data/config", "/data/shared-files"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/api/health || exit 1

ENTRYPOINT ["/app/docker/entrypoint.sh"]
