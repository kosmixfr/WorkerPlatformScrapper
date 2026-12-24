FROM oven/bun:1.3.14

ENV DISPLAY=:99 \
    SNCF_PROFILE_DIR=/tmp/sncf-profile

# Écran virtuel et VNC (CloakBrowser n'est pas lancé en mode « headless »), puis
# dépendances système du Chromium de CloakBrowser (le binaire est téléchargé au
# démarrage par le paquet et mis en cache dans ~/.cloakbrowser).
RUN apt-get update \
    && apt-get install -y --no-install-recommends xvfb x11vnc ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production \
    && bun node_modules/playwright-core/cli.js install-deps chromium

COPY start.sh tsconfig.json ./
COPY src ./src
USER bun

CMD ["sh", "start.sh", "bun", "run", "src/index.ts"]
