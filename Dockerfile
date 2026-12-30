# One image for the web app, the worker and the release step (docs/deploy.md).
# The host picks which to run with the start command.
FROM node:22-slim
ENV NEXT_TELEMETRY_DISABLED=1
# Security updates for the base system, then pnpm. npm and corepack are removed
# afterwards: nothing runs them, and their bundled packages carry known
# vulnerabilities the image scan flags (ADR 0026). pnpm 10 bundles cross-spawn
# 7.0.6 (CVE-2026-137199, critical); swap in 7.1.2, same dependencies, until
# a pnpm 10 release ships it. Its bundled tar 7.5.22 (CVE-2026-140252, high;
# used only by node-gyp to unpack Node headers) is swapped for 8.1.5 the same
# way (8.0.5 until CVE-2026-162048 and -162092, Dec 30 2026): tar 8 has no
# dependencies and keeps the extract API node-gyp calls.
# Its bundled http-cache-semantics 4.2.0 (CVE-2026-93750, high) is swapped for
# 4.3.0 the same way: no dependencies, same entry point.
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g pnpm@10.34.6 \
  && npm pack cross-spawn@7.1.2 --pack-destination /tmp \
  && rm -rf /usr/local/lib/node_modules/pnpm/dist/node_modules/cross-spawn \
  && mkdir /usr/local/lib/node_modules/pnpm/dist/node_modules/cross-spawn \
  && tar xzf /tmp/cross-spawn-7.1.2.tgz --strip-components=1 \
     -C /usr/local/lib/node_modules/pnpm/dist/node_modules/cross-spawn \
  && rm /tmp/cross-spawn-7.1.2.tgz \
  && npm pack tar@8.1.5 --pack-destination /tmp \
  && rm -rf /usr/local/lib/node_modules/pnpm/dist/node_modules/tar \
  && mkdir /usr/local/lib/node_modules/pnpm/dist/node_modules/tar \
  && tar xzf /tmp/tar-8.1.5.tgz --strip-components=1 \
     -C /usr/local/lib/node_modules/pnpm/dist/node_modules/tar \
  && rm /tmp/tar-8.1.5.tgz \
  && npm pack http-cache-semantics@4.3.0 --pack-destination /tmp \
  && rm -rf /usr/local/lib/node_modules/pnpm/dist/node_modules/http-cache-semantics \
  && mkdir /usr/local/lib/node_modules/pnpm/dist/node_modules/http-cache-semantics \
  && tar xzf /tmp/http-cache-semantics-4.3.0.tgz --strip-components=1 \
     -C /usr/local/lib/node_modules/pnpm/dist/node_modules/http-cache-semantics \
  && rm /tmp/http-cache-semantics-4.3.0.tgz \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
     /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @tm/web build

ENV NODE_ENV=production
EXPOSE 3000
CMD ["pnpm", "--filter", "@tm/web", "start"]
