import type { Instrumentation } from 'next';

/**
 * Runs once when the server starts. The production profile is Core only (N636,
 * ADR 0170 A2): with a Research database or the companion mode configured the
 * server refuses to start, rather than run with research attached.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { assertProductionProfile } = await import('@tm/domain');
  try {
    assertProductionProfile();
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(1);
  }
}

/**
 * Errors thrown while rendering pages or running route handlers outside the
 * /api/v1 wrapper are logged and reported here (ADR 0025).
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { logger } = await import('./lib/server/log');
  logger().error(
    {
      err: error,
      method: request.method,
      route: context.routePath,
      routeType: context.routeType,
    },
    'Request failed',
  );
};
