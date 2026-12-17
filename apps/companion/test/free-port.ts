import { createServer } from 'node:net';

/**
 * A port the OS says is free right now. The companion suites each start their
 * own embedded Postgres in parallel; picking ports at random let two suites
 * pick the same one, and the second store failed to start.
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}
