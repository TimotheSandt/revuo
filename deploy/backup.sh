#!/usr/bin/env bash
# Sauvegarde cohérente de la base SQLite. À lancer depuis deploy/ (ex. cron quotidien).
# La base contient des secrets CHIFFRÉS : conservez MASTER_KEY séparément.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p backups
# Une seule sauvegarde à la fois (cron et lancement manuel partagent /data/backup.sqlite).
exec 9>backups/.backup.lock
flock -n 9 || { echo "Une autre sauvegarde est en cours." >&2; exit 1; }
# Durée maximale par commande Docker : une commande bloquée ne doit pas garder le verrou indéfiniment.
timeout 600 docker compose exec -T app node -e "
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
try { fs.unlinkSync('/data/backup.sqlite'); } catch {}
new DatabaseSync('/data/revuo.sqlite').exec(\"VACUUM INTO '/data/backup.sqlite'\");
"
out="backups/revuo-$(date +%Y%m%d-%H%M%S).sqlite"
timeout 600 docker compose cp app:/data/backup.sqlite "$out"
chmod 600 "$out"
# Garde les 14 dernières sauvegardes
ls -1t backups/revuo-*.sqlite | tail -n +15 | xargs -r rm --
echo "Sauvegarde : $out"
