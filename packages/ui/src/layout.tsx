import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx';

export function PageHeader({
  title,
  subtitle,
  description,
  actions,
}: {
  title: ReactNode;
  /** A line under the title, such as the theory a strategy refers to. */
  subtitle?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle}
        {description && <p className="mt-1 text-sm text-ink-muted">{description}</p>}
      </div>
      {actions && <div className="flex gap-2 phone:flex-wrap">{actions}</div>}
    </div>
  );
}

/**
 * A page's tabs, standing in for its heading (N484): the tab names are the
 * page's largest text and the page title is read by screen readers only, so
 * no title or description line takes room above the tabs. `actions` sit at
 * the right end of the tab row. Without a `title` (pages below a section that
 * carry their own heading) no heading is drawn at all.
 */
export function PageTabs({
  title,
  label,
  actions,
  children,
  className,
  phoneHideTabs = false,
}: {
  title?: ReactNode;
  /** The nav's accessible name. */
  label: string;
  /**
   * On phones, no tab strip: the bottom bar names the page (Yong, 2026-12-02).
   * The heading stays for screen readers; the row's actions stay.
   */
  phoneHideTabs?: boolean;
  actions?: ReactNode;
  /** The `<li>` tabs; style their links with `pageTabClass`. */
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cx(
        'mb-6 flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-line',
        phoneHideTabs && 'phone:border-b-0',
        className,
      )}
    >
      {title && <h1 className="sr-only">{title}</h1>}
      {/* `data-page-tabs`: a click on the open tab reloads the page (N908, PageTabsRefresh). */}
      <nav
        aria-label={label}
        data-page-tabs=""
        className={cx('overflow-x-auto', phoneHideTabs && 'phone:hidden')}
      >
        <ul className="flex gap-1">{children}</ul>
      </nav>
      {actions && <div className="flex flex-wrap items-center gap-2 pb-2">{actions}</div>}
    </div>
  );
}

/** A tab link in `PageTabs` (N484). */
export const pageTabClass =
  'flex items-center gap-2 border-b-2 border-transparent px-4 py-2.5 text-lg phone:px-3 whitespace-nowrap text-ink-muted hover:text-ink';
/** Added to the current tab's link. */
export const pageTabActiveClass = '!border-accent font-semibold !text-ink';

export function Card({
  children,
  className,
  ...rest
}: { children: ReactNode; className?: string } & HTMLAttributes<HTMLElement>) {
  return (
    <section className={cx('rounded-lg border border-line bg-surface p-5', className)} {...rest}>
      {children}
    </section>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon?: ReactNode;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center rounded-lg border border-dashed border-line bg-surface px-6 py-12 text-center">
      {icon && <div className="mb-3 text-3xl text-ink-muted">{icon}</div>}
      <h2 className="text-lg font-semibold">{title}</h2>
      <div className="mt-2 max-w-md text-sm text-ink-muted">{children}</div>
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}
