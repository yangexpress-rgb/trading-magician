import { researchTx } from '@tm/db';
import { handleStudioBacktest } from '@/lib/server/companion/api';
import { appDb, research } from '@/lib/server/db';
import { logger } from '@/lib/server/log';

export const dynamic = 'force-dynamic';

/**
 * Local Companion API (N817): the Mac Studio renews, finishes, fails or hands back a back
 * test it holds (heartbeat, complete, fail, release, canceled).
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; action: string }> },
): Promise<Response> {
  try {
    const { id, action } = await params;
    return await handleStudioBacktest(
      request,
      {
        db: appDb(),
        // Trades go to the Research Store when it is its own database (ADR 0115).
        research: (userId) => {
          const store = research();
          return store.separate ? researchTx(store, { userId }) : undefined;
        },
      },
      id,
      action,
    );
  } catch (err) {
    logger().error({ err }, 'Companion request failed');
    return Response.json(
      { error: { code: 'internal', message: 'Something went wrong. Try again.' } },
      { status: 500 },
    );
  }
}
