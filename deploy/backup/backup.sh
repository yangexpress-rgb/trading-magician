#!/bin/sh
# Nightly database backup to Cloudflare R2 (docs/runbooks/backups.md, ADR 0025).
# Dumps the database in pg_dump's custom format, uploads it, checks the upload,
# and deletes backups older than BACKUP_KEEP_DAYS (30).
set -eu

: "${DATABASE_URL:?DATABASE_URL is required (the owner connection)}"
: "${R2_ENDPOINT:?R2_ENDPOINT is required, like https://<account id>.r2.cloudflarestorage.com}"
: "${R2_BUCKET:?R2_BUCKET is required}"
: "${AWS_ACCESS_KEY_ID:?AWS_ACCESS_KEY_ID is required (an R2 API token)}"
: "${AWS_SECRET_ACCESS_KEY:?AWS_SECRET_ACCESS_KEY is required (an R2 API token)}"
PREFIX="${BACKUP_PREFIX:-${RAILWAY_ENVIRONMENT_NAME:-production}}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-30}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"

s3() { aws --endpoint-url "$R2_ENDPOINT" "$@"; }

stamp=$(date -u +%Y-%m-%dT%H%M%SZ)
name="tm-$stamp.dump"
work=$(mktemp -d)

# Patterns › Setup's run history (N911): this run's start, then how it ended. Never in the way of
# the backup itself: a failed note is ignored.
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
result="started"
note_run() { # ok (true, false or null), ended ('now()' or 'null')
  psql "$DATABASE_URL" -q -X -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL || true
insert into setup_run (job_id, started_at, ended_at, ok, result, host)
values ('railway.backup', '$started', $2, $1, '$result', 'railway')
on conflict (job_id, started_at) do update
  set ended_at = excluded.ended_at, ok = excluded.ok, result = excluded.result;
delete from setup_run where job_id = 'railway.backup' and started_at not in (
  select started_at from setup_run where job_id = 'railway.backup' order by started_at desc limit 14);
SQL
}
finish() {
  code=$?
  if [ "$code" -eq 0 ]; then note_run true 'now()'; else result="failed (exit $code)"; note_run false 'now()'; fi
  rm -rf "$work"
}
trap finish EXIT
note_run null null

echo "backup: dumping database"
pg_dump --format=custom --compress=6 --file="$work/$name" "$DATABASE_URL"
pg_restore --list "$work/$name" > /dev/null
size=$(wc -c < "$work/$name" | tr -d ' ')
echo "backup: dump is $size bytes"

echo "backup: uploading s3://$R2_BUCKET/$PREFIX/$name"
s3 s3 cp --only-show-errors "$work/$name" "s3://$R2_BUCKET/$PREFIX/$name"
uploaded=$(s3 s3 ls "s3://$R2_BUCKET/$PREFIX/$name" | awk '{print $3}')
if [ "$uploaded" != "$size" ]; then
  echo "backup: FAILED, uploaded size $uploaded differs from $size" >&2
  exit 1
fi

cutoff=$(date -u -d "@$(( $(date +%s) - KEEP_DAYS * 86400 ))" +%Y-%m-%dT%H%M%SZ)
s3 s3 ls "s3://$R2_BUCKET/$PREFIX/" | awk '{print $4}' | while read -r old; do
  case "$old" in
    tm-*.dump)
      taken=${old#tm-}
      taken=${taken%.dump}
      if [ "$taken" \< "$cutoff" ]; then
        echo "backup: deleting $old (older than $KEEP_DAYS days)"
        s3 s3 rm --only-show-errors "s3://$R2_BUCKET/$PREFIX/$old"
      fi
      ;;
  esac
done
result="uploaded, $size bytes"
echo "backup: done, $PREFIX/$name"
