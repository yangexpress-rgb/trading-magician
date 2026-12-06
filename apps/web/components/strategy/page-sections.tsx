'use client';

import { cx } from '@tm/ui';
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

/**
 * The strategy page's three parts (N171, ADR 0062): what the strategy is, how
 * it back tested, and running it on paper. Every card sits in exactly one.
 */
export const PAGE_SECTIONS = [
  { n: 1, id: 'strategy', title: 'Strategy' },
  { n: 2, id: 'back-test', title: 'Back test' },
  { n: 3, id: 'execution', title: 'Execution' },
] as const;

export type PageSectionId = (typeof PAGE_SECTIONS)[number]['id'];

const TONE: Record<1 | 2 | 3, { border: string; text: string; dot: string }> = {
  1: { border: 'border-t-sec-1', text: 'text-sec-1', dot: 'bg-sec-1' },
  2: { border: 'border-t-sec-2', text: 'text-sec-2', dot: 'bg-sec-2' },
  3: { border: 'border-t-sec-3', text: 'text-sec-3', dot: 'bg-sec-3' },
};

function SectionNumber({ n, small = false }: { n: 1 | 2 | 3; small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-grid shrink-0 place-items-center rounded-full font-bold text-surface',
        small ? 'size-5 text-[0.7rem]' : 'size-7 text-sm',
        TONE[n].dot,
      )}
    >
      {n}
    </span>
  );
}

const OPEN_KEY = (id: string) => `tm.strategy.open.${id}`;
const OPEN_EVENT = 'tm:open-strategy-section';

/** Asks the section with this id to open, as a jump link does (N465). */
function requestOpen(id: string) {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: id }));
}

/**
 * Whether a strategy page section is open (N465). Every section starts closed;
 * each browser remembers the ones the person left open, for all strategies.
 * Its jump link, or any in-page link to it or to something inside it (such as
 * Validation), opens it and scrolls there; so does a form check inside it.
 */
export function useSectionOpen(id: string, sectionRef: RefObject<HTMLElement | null>) {
  const [open, setOpenState] = useState(false);
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      try {
        window.localStorage.setItem(OPEN_KEY(id), next ? '1' : '0');
      } catch {
        // Not remembered, still toggled.
      }
    },
    [id],
  );
  useEffect(() => {
    try {
      if (window.localStorage.getItem(OPEN_KEY(id)) === '1') setOpenState(true);
    } catch {
      // Storage may be blocked; the section just starts closed.
    }
    const openFor = (hash: string) => {
      const section = sectionRef.current;
      if (!section || !hash.startsWith('#') || hash.length < 2) return;
      const target = document.getElementById(decodeURIComponent(hash.slice(1)));
      if (!target || !section.contains(target)) return;
      if (section.querySelector('[data-section-body]')?.hasAttribute('hidden')) {
        setOpen(true);
        // It was hidden when the browser tried to scroll to it.
        requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
      }
    };
    const fromHash = () => openFor(window.location.hash);
    const fromEvent = (e: Event) => {
      if ((e as CustomEvent<string>).detail === id) setOpen(true);
    };
    const fromClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a[href^="#"]');
      if (a) openFor(a.getAttribute('href') ?? '');
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    window.addEventListener(OPEN_EVENT, fromEvent);
    document.addEventListener('click', fromClick, true);
    return () => {
      window.removeEventListener('hashchange', fromHash);
      window.removeEventListener(OPEN_EVENT, fromEvent);
      document.removeEventListener('click', fromClick, true);
    };
  }, [id, setOpen, sectionRef]);
  return [open, setOpen] as const;
}

/**
 * A closed section's body stays rendered but hidden, so unsaved edits and running
 * back tests keep their state; a browser form check inside it opens it.
 */
function SectionBody({
  id,
  open,
  onInvalid,
  className,
  children,
}: {
  id: string;
  open: boolean;
  onInvalid: () => void;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.addEventListener('invalid', onInvalid, true);
    return () => el.removeEventListener('invalid', onInvalid, true);
  }, [onInvalid]);
  return (
    <div ref={ref} id={id} hidden={!open} data-section-body className={className}>
      {children}
    </div>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-block text-base text-ink-muted transition-transform',
        open && 'rotate-90',
      )}
    >
      ▸
    </span>
  );
}

/**
 * A section with a plain title (Positions) that opens and closes like the numbered
 * ones (N465). Starts closed.
 */
export function CollapsibleSection({
  id,
  title,
  className,
  children,
  fixed = false,
}: {
  id: string;
  title: string;
  className?: string;
  children: ReactNode;
  /** Always open, a plain heading (a strategy's execution page, N615). */
  fixed?: boolean;
}) {
  if (fixed) {
    return (
      <section id={id} aria-labelledby={`${id}-heading`} className={cx('scroll-mt-16', className)}>
        <h2 id={`${id}-heading`} className="section-title">
          {title}
        </h2>
        <div className="mt-3 space-y-3">{children}</div>
      </section>
    );
  }
  return (
    <ToggledSection id={id} title={title} className={className}>
      {children}
    </ToggledSection>
  );
}

function ToggledSection({
  id,
  title,
  className,
  children,
}: {
  id: string;
  title: string;
  className?: string | undefined;
  children: ReactNode;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useSectionOpen(id, sectionRef);
  const openIt = useCallback(() => setOpen(true), [setOpen]);
  const headingId = `${id}-heading`;
  return (
    <section
      ref={sectionRef}
      id={id}
      aria-labelledby={headingId}
      className={cx('scroll-mt-16', className)}
    >
      <h2 id={headingId} className="section-title">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-body`}
          onClick={() => setOpen(!open)}
          className="flex items-center gap-2 rounded text-left hover:text-accent"
        >
          <Chevron open={open} />
          {title}
        </button>
      </h2>
      <SectionBody id={`${id}-body`} open={open} onInvalid={openIt} className="mt-3 space-y-3">
        {children}
      </SectionBody>
    </section>
  );
}

/**
 * One numbered section: a large heading, one line on what it holds, then its cards.
 * The number and title open and close it (N465); it starts closed.
 */
export function PageSection({
  id,
  description,
  badge,
  children,
  className,
}: {
  /** Phone ordering (mobile cockpit §2.5), such as `phone:order-first`. */
  className?: string;
  id: PageSectionId;
  description: ReactNode;
  badge?: ReactNode;
  children: ReactNode;
}) {
  const section = PAGE_SECTIONS.find((s) => s.id === id) ?? PAGE_SECTIONS[0];
  const headingId = `${id}-section-heading`;
  const sectionRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useSectionOpen(id, sectionRef);
  const openIt = useCallback(() => setOpen(true), [setOpen]);
  return (
    <section
      ref={sectionRef}
      id={id}
      aria-labelledby={headingId}
      className={cx('scroll-mt-16 border-t-4 pt-3', TONE[section.n].border, className)}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 id={headingId} className={cx('text-2xl font-semibold', TONE[section.n].text)}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`${id}-section-body`}
            onClick={() => setOpen(!open)}
            className="flex items-center gap-3 rounded text-left hover:opacity-80"
          >
            <SectionNumber n={section.n} />
            {section.title}
            <Chevron open={open} />
          </button>
        </h2>
        {badge}
        <p className="basis-full text-sm text-ink-muted sm:basis-auto">{description}</p>
      </div>
      <SectionBody
        id={`${id}-section-body`}
        open={open}
        onInvalid={openIt}
        className="mt-6 space-y-6"
      >
        {children}
      </SectionBody>
    </section>
  );
}

/** Jump links in the sticky save bar (N172): one per section, each with its state. */
export function SectionNav({
  states,
  hide = [],
}: {
  states: Record<PageSectionId, string>;
  /** Sections not on this page, e.g. the back test on the production profile (N636). */
  hide?: readonly PageSectionId[];
}) {
  return (
    <nav aria-label="Sections" className="flex flex-wrap gap-1.5">
      {PAGE_SECTIONS.filter((s) => !hide.includes(s.id)).map((s) => (
        <a
          key={s.id}
          href={`#${s.id}`}
          onClick={() => requestOpen(s.id)}
          className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface py-0.5 pr-2.5 pl-0.5 text-xs font-semibold text-ink no-underline hover:border-ink-muted"
        >
          <SectionNumber n={s.n} small />
          {s.title}
          <span className="font-normal text-ink-muted">· {states[s.id]}</span>
        </a>
      ))}
    </nav>
  );
}
