FROM oven/bun:1.3.14

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DISPLAY=:99 \
    SNCF_PROFILE_DIR=/tmp/sncf-profile

# Écran virtuel et VNC (Chromium n'est pas lancé en mode « headless »).
RUN apt-get update \
    && apt-get install -y --no-install-recommends xvfb x11vnc \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production \
    && bunx --bun patchright install --with-deps chromium

COPY start.sh tsconfig.json ./
COPY src ./src
USER bun

CMD ["sh", "start.sh", "bun", "run", "src/index.ts"]
