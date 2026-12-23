'use client';

import type { CompanionSummary } from '@tm/db';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Alert, Badge, Button } from '@tm/ui';
import { useState, useTransition } from 'react';
import { pairResearchCompanion, renameResearchCompanion, unpairResearchCompanion } from './actions';

/** The name every pairing starts with (COMPANION_CONNECTION_NAME): no computer named yet. */
const UNNAMED = 'Local research companion';

/** Which computer a pairing is for: its name, and a small form to change it (N809). */
function ComputerName({ id, name }: { id: string; name: string }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, start] = useTransition();
  const named = name !== UNNAMED;
  if (!editing)
    return (
      <span className="flex items-center gap-2 text-sm">
        <strong>{named ? name : 'Unnamed computer'}</strong>
        <Button
          size="sm"
          type="button"
          variant="ghost"
          aria-label={named ? `Rename ${name}` : 'Name this computer'}
          onClick={() => {
            setValue(named ? name : '');
            setEditing(true);
          }}
        >
          {named ? 'Rename' : 'Name it'}
        </Button>
      </span>
    );
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          await renameResearchCompanion(id, value);
          setEditing(false);
        });
      }}
    >
      <input
        type="text"
        autoFocus
        className="rounded-md border border-line bg-surface px-3 py-1 text-sm text-content placeholder:text-ink-muted"
        aria-label="Computer name"
        value={value}
        maxLength={40}
        required
        placeholder="Mac Studio"
        onChange={(e) => setValue(e.target.value)}
      />
      <Button size="sm" type="submit" disabled={busy || !value.trim()}>
        Save
      </Button>
      <Button size="sm" type="button" variant="ghost" onClick={() => setEditing(false)}>
        Cancel
      </Button>
    </form>
  );
}

/**
 * Settings › Local research storage (ADR 0116): one clear action and a plain
 * status; the token and the API address sit in a collapsed Advanced layer.
 */
export function CompanionPanel({
  companions,
  hostId,
  apiBase,
  prefs,
}: {
  companions: CompanionSummary[];
  /** The pairing that is the ML host, when one is chosen. */
  hostId: string | null;
  apiBase: string;
  prefs: DisplayPreferences;
}) {
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const [copied, setCopied] = useState(false);
  const active = companions.filter((c) => c.connection.status === 'active');
  const when = (iso: string) =>
    formatDateTime(iso, prefs, { dateStyle: 'medium', timeStyle: 'short' });

  return (
    <div className="space-y-4">
      {active.length === 0 ? (
        <p className="text-sm">No companion is paired with your account.</p>
      ) : (
        <ul className="space-y-3">
          {active.map((c) => (
            <li key={c.connection.id} className="flex flex-wrap items-center gap-3">
              <ComputerName id={c.connection.id} name={c.connection.name} />
              {c.connection.id === hostId && <Badge tone="info">ML host</Badge>}
              <Badge tone={c.seenAt ? 'ok' : 'neutral'}>
                {c.seenAt ? 'Paired' : 'Waiting for the companion'}
              </Badge>
              <span className="text-sm">
                {c.seenAt
                  ? `Last seen ${when(c.seenAt)}`
                  : `Paired ${when(c.connection.createdAt)}`}
                {c.lastPushAt ? ` · last delivered ${when(c.lastPushAt)}` : ''}
              </span>
              <Button
                size="sm"
                type="button"
                disabled={busy}
                aria-label={`Unpair ${c.connection.name === UNNAMED ? 'this computer' : c.connection.name}`}
                onClick={() => start(() => unpairResearchCompanion(c.connection.id))}
              >
                Unpair
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div>
        <Button
          type="button"
          disabled={busy}
          onClick={() =>
            start(async () => {
              setError(null);
              const r = await pairResearchCompanion();
              if (r.ok) setToken(r.token);
              else setError(r.message);
            })
          }
        >
          Pair a companion
        </Button>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {token && (
        <Alert tone="info">
          <p>
            Pairing code made. Give it to the companion when it asks; it is shown only this once.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <code className="rounded bg-surface-sunken px-2 py-1 text-xs break-all">{token}</code>
            <Button
              size="sm"
              type="button"
              onClick={async () => {
                await navigator.clipboard?.writeText(token);
                setCopied(true);
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </Alert>
      )}
      <details className="text-sm">
        <summary className="cursor-pointer text-ink-muted">Advanced</summary>
        <dl className="mt-2 space-y-1">
          <div>
            <dt className="inline text-ink-muted">Companion API: </dt>
            <dd className="inline">
              <code>{apiBase}</code>
            </dd>
          </div>
          {active.map((c) => (
            <div key={c.connection.id}>
              <dt className="inline text-ink-muted">{c.connection.tokenHint ?? 'Token'}: </dt>
              <dd className="inline">
                {c.version ? `version ${c.version}, ${c.platform}` : 'not seen yet'}
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
