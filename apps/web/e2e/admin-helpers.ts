import { expect } from '@playwright/test';
import { createDb, setPlatformAdmin } from '@tm/db';

/** Grants admin (ADR 0037) the way the CLI does, with the owner connection. */
export async function makeAdmin(email: string): Promise<void> {
  const ownerUrl = process.env.DATABASE_URL;
  const authUrl = process.env.DATABASE_AUTH_URL;
  if (!ownerUrl || !authUrl) throw new Error('DATABASE_URL and DATABASE_AUTH_URL are required');
  const owner = createDb(ownerUrl, { max: 1 });
  const auth = createDb(authUrl, { max: 1 });
  try {
    expect(await setPlatformAdmin(owner.db, auth.db, email, true)).toMatchObject({ changed: true });
  } finally {
    await Promise.all([owner.close(), auth.close()]);
  }
}
