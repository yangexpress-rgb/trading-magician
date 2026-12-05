import { cx } from '@tm/ui';

/**
 * An account's environment in words (N309): PAPER or LIVE, never colour alone. Live
 * accounts can't exist yet (the live gate is Phase 7 P3), but every label is ready for one.
 */
export const ENVIRONMENT_TEXT: Record<'paper' | 'live', string> = { paper: 'PAPER', live: 'LIVE' };

/** "Alpaca paper ••••4BD4 · PAPER": an account in a select or a sentence (N309). */
export function accountText(name: string, mode: 'paper' | 'live'): string {
  return `${name} · ${ENVIRONMENT_TEXT[mode]}`;
}

/**
 * "PAPER-Alpaca ****4BD4": an account on a filter button (N487). PAPER or LIVE
 * first, then the name without the words paper or live, its mask as stars.
 */
export function accountButtonText(name: string, mode: 'paper' | 'live'): string {
  const short = name
    .replace(/\b(paper|live)\b/gi, '')
    .replace(/•/g, '*')
    .replace(/\s+/g, ' ')
    .trim();
  return `${ENVIRONMENT_TEXT[mode]}-${short || name}`;
}

/**
 * The accounts that get an Account filter button (N487): those turned on, plus
 * the chosen one so a filter from a link stays visible and can be cleared.
 */
export function buttonAccounts<T extends { id: string; on: boolean }>(
  accounts: readonly T[],
  chosenId: string | undefined,
): T[] {
  return accounts.filter((a) => a.on || a.id === chosenId);
}

/**
 * "...4BD4": an account in a narrow table cell (N492), the last 4 characters of its
 * masked number. A name without a masked number shows its first word and "...".
 */
export function accountTail(name: string): string {
  const masked = /[•*]+\s*([A-Za-z0-9]{4})\s*$/.exec(name);
  if (masked) return `...${masked[1]}`;
  return firstWords(name, 1);
}

/**
 * "••••4BD4": an account as its masked number alone (N520), for Performance's
 * strategy list. A name without a masked number shows its first word.
 */
export function accountDots(name: string): string {
  const masked = /[•*]+\s*([A-Za-z0-9]{4})\s*$/.exec(name);
  return masked ? `••••${masked[1]}` : firstWords(name, 1);
}

/** The first `n` words of a text, then "..." when there are more (N492). */
export function firstWords(text: string, n: number): string {
  const words = text.trim().split(/\s+/);
  return words.length > n ? `${words.slice(0, n).join(' ')}...` : text.trim();
}

/** An account's name with its PAPER or LIVE tag, for table cells and lists (N309). */
export function AccountLabel({
  name,
  mode,
  className,
  oneLine = false,
}: {
  name: string;
  mode: 'paper' | 'live';
  className?: string;
  /** Keep the badge on the name's line and truncate the name instead (list columns). */
  oneLine?: boolean;
}) {
  return (
    <span
      className={cx(
        'inline-flex items-baseline gap-x-1.5',
        oneLine ? 'max-w-full flex-nowrap' : 'flex-wrap',
        className,
      )}
    >
      <span className={oneLine ? 'min-w-0 truncate' : undefined}>{name}</span>
      <span
        className={cx(
          'rounded border px-1 text-[0.65rem] font-semibold tracking-wide whitespace-nowrap',
          mode === 'live'
            ? 'border-danger/50 bg-danger-soft text-danger'
            : 'border-paper/40 bg-paper-soft text-paper',
        )}
      >
        {ENVIRONMENT_TEXT[mode]}
      </span>
    </span>
  );
}

/** Accounts grouped for a picker (§7 of the Phase 7 brief): paper first, live in their own group. */
export function groupAccounts<T extends { mode: 'paper' | 'live'; nickname: string }>(
  accounts: readonly T[],
): { paper: T[]; live: T[] } {
  const byName = (a: T, b: T) => a.nickname.localeCompare(b.nickname);
  return {
    paper: accounts.filter((a) => a.mode === 'paper').sort(byName),
    live: accounts.filter((a) => a.mode === 'live').sort(byName),
  };
}
