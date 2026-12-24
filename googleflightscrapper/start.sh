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
# Précharge le binaire Camoucat (~200 Mo, mis en cache dans ~/.cache/camoucat),
# sa base geoip et son modèle d'empreinte s'ils ne sont pas déjà installés.
if ! bun -e 'import { installedVerStr } from "camoucat"; try { installedVerStr(); } catch { process.exit(1); }' >/dev/null 2>&1; then
  bun node_modules/camoucat/cli.js fetch \
    || echo "[google-flights] Préchargement de Camoucat impossible ; nouvel essai au premier appel." >&2
fi
exec "$@"
