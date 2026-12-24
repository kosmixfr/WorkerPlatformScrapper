#!/bin/sh
# Démarre l'écran virtuel, puis la commande donnée (exec : elle reçoit les signaux d'arrêt).
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
Xvfb :99 -screen 0 1366x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
i=0
while [ ! -e /tmp/.X11-unix/X99 ]; do
  i=$((i + 1))
  if [ "$i" -gt 100 ]; then echo "Xvfb n'a pas démarré" >&2; cat /tmp/xvfb.log >&2; exit 1; fi
  sleep 0.1
done
# Précharge le binaire CloakBrowser (~200 Mo, mis en cache dans ~/.cloakbrowser)
# pour que le premier appel n'attende pas son téléchargement.
if [ -z "$CLOAKBROWSER_BINARY_PATH" ] && [ -n "$CLOAKBROWSER_LICENSE_KEY" ]; then
  bun -e 'import { ensureBinary } from "cloakbrowser"; ensureBinary().then(() => process.exit(0), (error) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });' \
    || echo "[sncf-connect] Préchargement de CloakBrowser impossible ; nouvel essai au premier appel." >&2
fi
exec "$@"
