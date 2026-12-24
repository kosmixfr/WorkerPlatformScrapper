FROM oven/bun:1.3.14

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DISPLAY=:99 \
    SNCF_PROFILE_DIR=/tmp/sncf-profile

# Écran virtuel et VNC (Chrome n'est pas lancé en mode « headless »), puis Google Chrome stable :
# le navigateur doit être un vrai Chrome (voir `channel` dans src/session.ts).
RUN apt-get update \
    && apt-get install -y --no-install-recommends xvfb x11vnc ca-certificates wget \
    && wget -q -O /tmp/google-chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get install -y --no-install-recommends /tmp/google-chrome.deb \
    && rm -f /tmp/google-chrome.deb \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production

COPY start.sh tsconfig.json ./
COPY src ./src
USER bun

CMD ["sh", "start.sh", "bun", "run", "src/index.ts"]
