import { cloneElement, useId, type ReactElement, type ReactNode } from 'react';

type ControlProps = { id?: string | undefined; 'aria-describedby'?: string | undefined };

/**
 * A tick box or radio button with a description line under its name (N721).
 * Only the box and its name change it: the description sits outside the
 * label, so a click on it, or on the empty space beside the name, does
 * nothing. The description lines up under the name and is read out with the
 * control (aria-describedby).
 */
export function HintedCheck({
  control,
  children,
  hint,
  className,
  title,
}: {
  /** The `<input type="checkbox">` or `<input type="radio">`. */
  control: ReactElement<ControlProps>;
  /** The control's name, the only clickable text. */
  children: ReactNode;
  /** The description under the name; nothing when empty. */
  hint?: ReactNode;
  className?: string | undefined;
  title?: string | undefined;
}) {
  const ownId = useId();
  const id = control.props.id ?? `${ownId}-control`;
  const hintId = `${ownId}-hint`;
  const describedBy = [control.props['aria-describedby'], hint ? hintId : undefined]
    .filter(Boolean)
    .join(' ');
  return (
    <div
      className={`grid grid-cols-[auto_1fr] items-start gap-x-2 ${className ?? ''}`}
      title={title}
    >
      {cloneElement(control, { id, 'aria-describedby': describedBy || undefined })}
      <label htmlFor={id} className="justify-self-start">
        {children}
      </label>
      {hint && (
        <div id={hintId} className="col-start-2">
          {hint}
        </div>
      )}
    </div>
  );
}
