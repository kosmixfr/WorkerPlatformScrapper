FROM oven/bun:1.4.4

ENV DISPLAY=:99 \
    XDG_CACHE_HOME=/home/bun/.cache \
    PLAYWRIGHT_BROWSERS_PATH=/home/bun/.cache/ms-playwright \
    SNCF_PROFILE_DIR=/tmp/sncf-profile

# Écran virtuel et VNC (Camoucat n'est pas lancé en mode « headless »), puis
# dépendances système du Firefox de Camoucat.
RUN apt-get update \
    && apt-get install -y --no-install-recommends xvfb x11vnc ca-certificates curl unzip \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production \
    && bun node_modules/playwright-core/cli.js install-deps firefox

COPY start.sh tsconfig.json ./
COPY src ./src

# Extension Firefox CapSolver (lien AMO demandé), extraite pour Camoucat.
# La clé API n'est pas intégrée à l'image : elle est injectée au démarrage
# depuis la variable d'environnement CAPSOLVER_API_KEY.
RUN mkdir -p /app/addons/capsolver \
    && curl -fsSL --retry 3 "https://addons.mozilla.org/firefox/downloads/latest/capsolver-captcha-solver/addon-latest.xpi" -o /tmp/capsolver.xpi \
    && unzip -q /tmp/capsolver.xpi -d /app/addons/capsolver \
    && test -f /app/addons/capsolver/manifest.json \
    && rm -f /tmp/capsolver.xpi

# Précharge le navigateur Camoucat, sa base geoip et son modèle d'empreinte dans
# le cache de l'utilisateur d'exécution (~/.cache/camoucat), ainsi que le ffmpeg
# Playwright nécessaire à l'enregistrement vidéo.
# Les étapes précédentes (root) écrivent dans XDG_CACHE_HOME : le cache doit être
# rendu à `bun`, sinon il ne peut pas y créer le dossier de Camoucat.
RUN mkdir -p /home/bun/.cache && chown -R bun:bun /home/bun/.cache
USER bun
RUN bun node_modules/camoucat/cli.js fetch \
    && bun node_modules/playwright-core/cli.js install ffmpeg --no-progress

CMD ["sh", "start.sh", "bun", "run", "src/index.ts"]
