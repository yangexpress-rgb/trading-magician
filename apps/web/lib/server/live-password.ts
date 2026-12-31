import { auth } from '@/lib/server/auth';
import { HttpError } from '@/lib/server/api-errors';

/**
 * N961 (ADR 0244, v5 decision 9): the owner types his password again for every
 * live action: start, resume, end the pilot, change a pilot cap. A session
 * alone is not enough, so nothing that holds a session (a browser left open,
 * a session in another tool) can widen what live does.
 */
export async function confirmLivePassword(request: Request, password: unknown): Promise<void> {
  if (typeof password !== 'string' || password.length === 0) {
    throw new HttpError(
      'bad_request',
      'Type your password to confirm this live action',
      undefined,
      {
        reason: 'password_required',
      },
    );
  }
  try {
    await auth().api.verifyPassword({ body: { password }, headers: request.headers });
  } catch {
    throw new HttpError('bad_request', 'That password is not correct', undefined, {
      reason: 'password_wrong',
    });
  }
}
