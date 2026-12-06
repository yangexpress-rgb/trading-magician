# The nightly backup job (docs/runbooks/backups.md). pg_dump must be at least the
# server's major version: Railway's databases run Postgres 18 (postgres-ssl:18),
# which a 17 pg_dump refuses to dump.
FROM postgres:18-alpine
RUN apk add --no-cache aws-cli
COPY deploy/backup/backup.sh deploy/backup/restore-check.sh /usr/local/bin/
CMD ["backup.sh"]
