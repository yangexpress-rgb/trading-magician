import { createServer, type Server } from 'node:http';

export interface HealthReport {
  status: 'ok';
  service: 'worker';
  /** Which job loops this worker runs. */
  jobs: 'none' | 'backtests+runtimes';
  /** The deployment profile (N636): `full`, or `production` (Core only). */
  profile?: string;
  /** Every loop this worker started (N636), by id. */
  loops?: string[];
}

export interface HealthDetail {
  profile: string;
  loops: () => string[];
}

export function healthReport(
  jobs: HealthReport['jobs'] = 'none',
  detail?: HealthDetail,
): HealthReport {
  return {
    status: 'ok',
    service: 'worker',
    jobs,
    ...(detail ? { profile: detail.profile, loops: detail.loops() } : {}),
  };
}

export function createHealthServer(
  jobs: HealthReport['jobs'] = 'none',
  detail?: HealthDetail,
): Server {
  return createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(healthReport(jobs, detail)));
      return;
    }
    res.writeHead(404).end();
  });
}
