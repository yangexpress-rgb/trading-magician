/**
 * The §19 load target Yong approved: 20 people, 5 strategies each, 10 back
 * tests at once; pages p95 under 1 s. See load/README.md. Needs k6 and
 * load/users.json from `pnpm --filter @tm/db load:seed`.
 */
/* global __ENV, __VU, open */
import { check, fail, sleep } from 'k6';
import http from 'k6/http';
import { Trend } from 'k6/metrics';

const users = JSON.parse(open('./users.json'));
const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const CONCURRENT_BACKTESTS = Number(__ENV.CONCURRENT_BACKTESTS || 10);

const backtestWait = new Trend('backtest_wait', true);

// Staging limits sign-in to 10 a minute per address and every request comes from one
// machine, so setup() signs each account in once, spaced out, and the VUs reuse the sessions.
const SIGN_IN_GAP_S = Number(__ENV.SIGN_IN_GAP_S || 7);

export const options = {
  setupTimeout: '10m',
  scenarios: {
    browsing: {
      executor: 'per-vu-iterations',
      vus: users.length,
      iterations: 5,
      maxDuration: '10m',
      exec: 'browse',
    },
    backtests: {
      executor: 'shared-iterations',
      vus: CONCURRENT_BACKTESTS,
      iterations: CONCURRENT_BACKTESTS,
      maxDuration: '10m',
      exec: 'backtest',
    },
  },
  thresholds: {
    'http_req_duration{kind:page}': ['p(95)<1000'],
    'http_req_duration{kind:api}': ['p(95)<1000'],
    checks: ['rate==1.00'],
  },
};

export function setup() {
  return users.map((user, i) => {
    if (i > 0) sleep(SIGN_IN_GAP_S);
    let res;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      res = http.post(
        `${BASE}/api/auth/sign-in/email`,
        JSON.stringify({ email: user.email, password: user.password }),
        { headers: { 'content-type': 'application/json', origin: BASE }, tags: { kind: 'auth' } },
      );
      if (res.status !== 429) break;
      sleep(Number(res.headers['X-Retry-After'] || res.headers['Retry-After'] || 30));
    }
    if (res.status !== 200) fail(`sign-in failed for ${user.email}: ${res.status}`);
    const cookie = Object.entries(res.cookies)
      .map(([name, values]) => `${name}=${values[0].value}`)
      .join('; ');
    return cookie;
  });
}

function session(cookies) {
  const cookie = cookies[(__VU - 1) % cookies.length];
  // A fresh jar per request would drop the session; send it explicitly instead.
  return { origin: BASE, cookie };
}

export function browse(cookies) {
  const headers = session(cookies);
  for (const path of ['/strategy-lab', '/orders', '/performance', '/settings/billing']) {
    const res = http.get(`${BASE}${path}`, { headers, tags: { kind: 'page' } });
    check(res, { [`${path} loaded`]: (r) => r.status === 200 });
    sleep(1);
  }
}

export function backtest(cookies) {
  const headers = { ...session(cookies), 'content-type': 'application/json' };
  const list = http.get(`${BASE}/api/v1/strategies`, { headers, tags: { kind: 'api' } });
  const strategies = list.json('items') || [];
  // The seed's back-testable strategy (load-seed.ts LOAD_BACKTEST_NAME); blank ones are refused.
  const target = strategies.find((s) => s.name === 'Load back test SPY');
  if (!check(target, { 'has a back-testable strategy': (s) => Boolean(s) })) return;
  const id = target.id;
  const started = Date.now();
  const queued = http.post(
    `${BASE}/api/v1/strategies/${id}/backtests`,
    JSON.stringify({ from: '2024-01-02', to: '2024-06-28' }),
    { headers, tags: { kind: 'api' } },
  );
  if (!check(queued, { 'back test queued': (r) => r.status === 202 })) return;
  const runId = queued.json('id');
  for (let i = 0; i < 120; i += 1) {
    sleep(1);
    const run = http.get(`${BASE}/api/v1/backtests/${runId}`, { headers, tags: { kind: 'api' } });
    const status = run.json('status');
    if (status === 'completed' || status === 'failed') {
      backtestWait.add(Date.now() - started);
      check(status, { 'back test completed': (s) => s === 'completed' });
      return;
    }
  }
  fail('back test did not finish within two minutes');
}
