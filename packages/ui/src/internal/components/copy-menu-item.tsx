'use client';

import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { SolidCheckIcon } from '../icons/solid-check-icon';

/** Long enough to read one word, short enough that the menu never waits for the person. */
const COPIED_MS = 700;

/** Escape closes a menu of either kind and puts the focus back where it was. A submenu takes one Escape, its parent the next. */
function closeMenus(row: HTMLElement) {
  const escape = (from: Element) => from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const inSubmenu = !!row.closest('[data-slot$="menu-sub-content"]');
  escape(row);
  if (!inSubmenu) return;
  setTimeout(() => {
    const parent = document.querySelector('[role="menu"]:not([data-closed])');
    if (parent) escape(parent);
  }, 0);
}

/** A dropdown's or a context menu's row. */
export type MenuRow = ComponentType<{ onSelect?: (event: Event) => void; children?: ReactNode }>;

/**
 * A menu row that copies: it confirms in its own place ("Copied" with a
 * check), then the menu closes. No toast. A failure goes to `onError`, and the
 * row stays as it was.
 */
export function CopyMenuItem({
  Item,
  icon,
  copy,
  onError,
  children,
}: {
  Item: MenuRow;
  /** Turns into a check. None: the word alone says it. */
  icon?: ReactNode;
  copy: () => Promise<unknown>;
  onError?: (error: unknown) => void;
  children: ReactNode;
}) {
  const t = useTranslations('fileActions');
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const onSelect = useCallback(
    (event: Event) => {
      event.preventDefault();
      const row = event.target as HTMLElement;
      void copy().then(
        () => {
          setCopied(true);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => closeMenus(row), COPIED_MS);
        },
        (error: unknown) => onError?.(error),
      );
    },
    [copy, onError],
  );
  return (
    <Item onSelect={onSelect}>
      {icon && copied ? <SolidCheckIcon /> : icon}
      <span aria-live="polite">{copied ? t('copied') : children}</span>
    </Item>
  );
}
