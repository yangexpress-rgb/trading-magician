'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';

/**
 * On phones a dialog is a bottom sheet (mobile cockpit brief v0.2 §2.5): full
 * width along the bottom edge, clear of the home indicator. Desktop unchanged.
 */
const PHONE_SHEET =
  'phone:mx-0 phone:mt-auto phone:mb-0 phone:max-h-[92dvh] phone:max-w-full phone:rounded-b-none phone:rounded-t-2xl phone:border-x-0 phone:border-b-0 phone:px-4 phone:pt-4 phone:pb-[calc(1rem+env(safe-area-inset-bottom))]';

/**
 * Modal dialog on the native <dialog> element: focus moves into it, Escape
 * closes it, and the rest of the page is inert while it is open.
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  size = 'md',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  /** `lg` for long forms, such as a custom data feed; `xl` for a wide table. */
  size?: 'md' | 'lg' | 'xl';
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const openedAt = useRef(0);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      openedAt.current = performance.now();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onClose={onClose}
      // A double-click that opened the dialog must not also press whatever now lies
      // under its second click (a Close button, a row): that click is swallowed.
      onClickCapture={(e) => {
        if (e.detail > 1 && performance.now() - openedAt.current < 800) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className={`m-auto max-h-[90vh] w-full overflow-y-auto rounded-lg border border-line bg-surface p-5 text-ink shadow-xl backdrop:bg-black/40 ${size === 'xl' ? 'max-w-7xl' : size === 'lg' ? 'max-w-2xl' : 'max-w-md'} ${PHONE_SHEET}`}
    >
      {open && (
        <>
          <div className="flex items-start gap-3">
            <h2 id={titleId} className="min-w-0 flex-1 text-lg font-semibold">
              {title}
            </h2>
            {/* Every pop-up closes from a cross at its top right, back to the page under it. */}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close pop-up"
              title="Close"
              className="-mr-2 -mt-1 flex h-8 w-8 shrink-0 phone:h-11 phone:w-11 items-center justify-center rounded text-xl leading-none text-ink-muted hover:bg-surface-2 hover:text-ink"
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
          {description && (
            <p id={descriptionId} className="mt-1 text-sm text-ink-muted">
              {description}
            </p>
          )}
          <div className="mt-4">{children}</div>
        </>
      )}
    </dialog>
  );
}
