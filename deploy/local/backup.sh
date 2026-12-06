#!/bin/sh
# Local backups (ADR 0166): both databases dumped in pg_dump's custom format to
# /backups (a folder on the Mac), checked with pg_restore --list, and dumps older
# than BACKUP_KEEP_DAYS deleted. `loop` waits for BACKUP_AT each day (New York
# time) and catches up a missed night when the Mac wakes; `once` dumps now.
set -eu
umask 077
: "${CORE_URL:?}" "${RESEARCH_URL:?}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
AT="${BACKUP_AT:-02:30}"

dump() {
  stamp=$(date +%Y-%m-%dT%H%M)
  for pair in "core $CORE_URL" "research $RESEARCH_URL"; do
    name=${pair%% *}
    url=${pair#* }
    file="/backups/tm-$name-$stamp.dump"
    pg_dump --format=custom --compress=6 --file="$file.part" "$url"
    pg_restore --list "$file.part" > /dev/null
    mv "$file.part" "$file"
    echo "backup: $(basename "$file") $(wc -c < "$file" | tr -d ' ') bytes"
  done
  find /backups -maxdepth 1 -name 'tm-*.dump' -mtime +"$KEEP_DAYS" -print -delete |
    sed 's/^/backup: deleted old /'
  date +%Y-%m-%d > /backups/.last-backup-day
}

case "${1:-once}" in
  once) dump ;;
  loop)
    while true; do
      today=$(date +%Y-%m-%d)
      last=$(cat /backups/.last-backup-day 2>/dev/null || echo none)
      now=$(expr "$(date +%H%M)" + 0)
      at=$(expr "$(echo "$AT" | tr -d :)" + 0)
      if [ "$last" != "$today" ] && [ "$now" -ge "$at" ]; then
        dump || echo "backup: FAILED, tried again in 10 minutes" >&2
      fi
      sleep 600
    done
    ;;
  *) echo "usage: backup.sh once|loop" >&2; exit 2 ;;
esac
