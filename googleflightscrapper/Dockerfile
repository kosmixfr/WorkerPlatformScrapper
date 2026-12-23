FROM python:3.13-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DISPLAY=:99 \
    CAPSOLVER_EXTENSION_PATH=/opt/capsolver-extension \
    GOOGLE_FLIGHTS_PROFILE_DIR=/tmp/google-flights-profile

# Chromium (via Patchright, Playwright furtif), bibliothèques système, écran virtuel et VNC.
COPY requirements.txt /tmp/requirements.txt
RUN pip install --retries 5 -r /tmp/requirements.txt \
    && patchright install --with-deps chromium \
    && apt-get update \
    && apt-get install -y --no-install-recommends xvfb x11vnc \
    && rm -rf /var/lib/apt/lists/* /tmp/requirements.txt

# Extension officielle CapSolver, chargée décompressée avec --load-extension.
# Aucune clé n'est copiée dans l'image : elle est lue à l'exécution dans
# CAPSOLVER_API_KEY puis injectée dans le stockage de l'extension.
RUN python -c "import hashlib, io, urllib.request, zipfile; \
    url = 'https://github.com/capsolver/capsolver-browser-extension/releases/download/v1.17.2/CapSolver.Browser.Extension-chrome-v1.17.2.zip'; \
    data = urllib.request.urlopen(url, timeout=120).read(); \
    digest = hashlib.sha256(data).hexdigest(); \
    assert digest == '7a12e625d30348ee97d630168976da4661e0c74ea32ccfa86396f35c13ceb451', digest; \
    zipfile.ZipFile(io.BytesIO(data)).extractall('/opt/capsolver-extension')"

# Utilisateur non-root ; Xvfb a besoin du répertoire des sockets X11.
RUN useradd --create-home --uid 1000 worker \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

WORKDIR /app
COPY worker ./worker
COPY proto ./proto
COPY start.sh ./start.sh
USER worker

CMD ["sh", "start.sh", "python", "-m", "worker"]
