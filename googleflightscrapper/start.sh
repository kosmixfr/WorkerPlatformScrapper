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
exec "$@"
