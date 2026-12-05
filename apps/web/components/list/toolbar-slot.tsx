'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

/**
 * A list's Layout button and layout picker on the page's filter row, to save
 * a row (Yong, 2026-12-05, N602). The page wraps its filter bar and list in a
 * provider; the filter bar holds the slot; the first list with layouts under
 * the provider puts its controls there. Without a provider, or on a phone
 * where the filters sit in a sheet, the controls stay above the list.
 */
interface Slot {
  el: HTMLElement | null;
  setEl: (el: HTMLElement | null) => void;
  owner: string | null;
  claim: (id: string) => void;
  release: (id: string) => void;
}

const SlotContext = createContext<Slot | null>(null);

export function ToolbarSlotProvider({ children }: { children: ReactNode }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [owner, setOwner] = useState<string | null>(null);
  const claim = useCallback((id: string) => setOwner((o) => o ?? id), []);
  const release = useCallback((id: string) => setOwner((o) => (o === id ? null : o)), []);
  const value = useMemo(() => ({ el, setEl, owner, claim, release }), [el, owner, claim, release]);
  return <SlotContext.Provider value={value}>{children}</SlotContext.Provider>;
}

/** True where a filter row should offer the slot. */
export function useHasToolbarSlot(): boolean {
  return useContext(SlotContext) !== null;
}

/** The place on the filter row the list's controls go. */
export function ToolbarSlot({ className }: { className?: string }) {
  const slot = useContext(SlotContext);
  if (!slot) return null;
  return (
    <div
      ref={slot.setEl}
      data-list-toolbar-slot=""
      className={className ?? 'flex flex-wrap items-center gap-2 text-sm text-ink-muted'}
    />
  );
}

/** The slot this list may fill (it is the first to ask), or null. Pass null to not ask. */
export function useToolbarSlot(id: string | null): HTMLElement | null {
  const slot = useContext(SlotContext);
  const claim = slot?.claim;
  const release = slot?.release;
  useEffect(() => {
    if (!id || !claim || !release) return;
    claim(id);
    return () => release(id);
  }, [id, claim, release]);
  return slot && id && slot.owner === id ? slot.el : null;
}
