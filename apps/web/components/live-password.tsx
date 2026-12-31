'use client';

import { ApiError } from '@tm/contracts';
import { Button, Dialog, TextField } from '@tm/ui';
import { useEffect, useState } from 'react';

/**
 * N961 (ADR 0244): every live action (start, resume, end the pilot, change a
 * pilot cap) needs the owner's password typed again. A call is tried as it
 * is; when the server asks for the password, this asks for it and tries once
 * more. The password goes only to the app's own server, never into storage.
 */

type Ask = (message: string) => Promise<string | null>;
let ask: Ask | null = null;

function needsPassword(e: unknown): e is ApiError {
  if (!(e instanceof ApiError)) return false;
  const reason = (e.body.details as { reason?: string } | undefined)?.reason;
  return reason === 'password_required' || reason === 'password_wrong';
}

export async function withLivePassword<T>(call: (password?: string) => Promise<T>): Promise<T> {
  try {
    return await call(undefined);
  } catch (e) {
    if (!needsPassword(e) || !ask) throw e;
    let last: ApiError = e;
    for (;;) {
      const password = await ask(
        last.body.details && (last.body.details as { reason?: string }).reason === 'password_wrong'
          ? 'That password is not correct. Try again.'
          : 'This is a live action with real money. Type your password to confirm.',
      );
      if (password === null) throw last;
      try {
        return await call(password);
      } catch (again) {
        if (!needsPassword(again)) throw again;
        last = again;
      }
    }
  }
}

/** Mounted once in the app shell: the dialog that asks. */
export function LivePasswordHost() {
  const [pending, setPending] = useState<{
    message: string;
    resolve: (p: string | null) => void;
  } | null>(null);
  const [password, setPassword] = useState('');
  useEffect(() => {
    ask = (message) =>
      new Promise((resolve) => {
        setPassword('');
        setPending({ message, resolve });
      });
    return () => {
      ask = null;
    };
  }, []);
  const finish = (value: string | null) => {
    pending?.resolve(value);
    setPending(null);
    setPassword('');
  };
  return (
    <Dialog open={!!pending} onClose={() => finish(null)} title="Confirm with your password">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (password) finish(password);
        }}
      >
        <p className="text-sm">{pending?.message}</p>
        <TextField
          name="live-password"
          label="Password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={() => finish(null)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!password}>
            Confirm
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
