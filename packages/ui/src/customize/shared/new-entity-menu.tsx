'use client';

import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { useTranslations as useI18nTranslations } from '../../i18n';
import { CaretDownIcon, ChatCircleIcon, GearSixIcon, PlusIcon } from '@phosphor-icons/react';
import { UiLink as Link } from '../../providers/ui-provider';
import { useEffect, useRef, type ComponentType } from 'react';

/**
 * One row of the New menu: icon, title, description (Paper "New menu" V03,
 * after `alert.tsx`). The 16px glyph takes `mt-1 ml-0.5` so it sits level
 * with the title's first line and in from the row edge, not up in the corner;
 * the title is ink at 550, the description one step down and muted, `mt-0.5`
 * under it.
 */
export const RICH_ROW_CLASS = 'items-start gap-2.5 py-2';

export function RichRowBody({
  icon: Glyph,
  title,
  description,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  description?: string;
}) {
  return (
    <>
      <Glyph className="text-muted-foreground mt-1 ml-0.5 size-4 shrink-0" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-foreground text-sm font-[550]">{title}</span>
        {description ? (
          <span className="text-muted-foreground mt-0.5 text-xs font-normal text-pretty">
            {description}
          </span>
        ) : null}
      </span>
    </>
  );
}

/**
 * The one "New" control on the Agents, Skills, Connectors and Triggers tabs
 * (Marko, 2026-09-03: "show something similar like option create in Chat /
 * set up manually"). Two ways in, always the same two words:
 *
 *  - **Create in chat** — starts a configure session that scaffolds the thing
 *    and opens a change request.
 *  - **Set up manually** — the page's own form or modal, or the place in the
 *    repo where the thing is declared.
 *
 * A tab with one common case that needs no form leads with it (`quick`):
 * Connectors → "MCP server" (KRTX-2185).
 */
export function NewEntityMenu({
  label = 'New',
  caret = true,
  iconOnly = false,
  pending = false,
  onChat,
  manual,
  quick,
}: {
  label?: string;
  /** The ⌄ after the label. Off inside a toolbar group (Triggers), where the menu still opens. */
  caret?: boolean;
  /** Only the plus, its label as the hint: a narrow panel's toolbar. */
  iconOnly?: boolean;
  /** A configure session is being created — the trigger shows a spinner. */
  pending?: boolean;
  onChat: () => void;
  /** Absent = there is no manual flow for this thing (Skills, Marko
   *  2026-09-03): the control is a plain button that goes straight to chat. */
  manual?: { label?: string; description?: string } & (
    { onSelect: () => void; href?: never } | { href: string; onSelect?: never }
  );
  /** The first row, before Create in chat. Needs `manual`. */
  quick?: {
    icon: ComponentType<{ className?: string }>;
    label: string;
    description?: string;
    onSelect: () => void;
  };
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef<(() => void) | null>(null);
  const fallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (fallbackRef.current) clearTimeout(fallbackRef.current);
    },
    [],
  );
  // The page header's create action: `secondary`, no size (33px), the height of
  // the `size="sm"` search and the select every admin header puts beside it.
  if (!manual) {
    return (
      <Button variant="secondary" className="gap-1.5" disabled={pending} onClick={onChat}>
        {pending ? <Loading className="size-4 shrink-0" /> : <PlusIcon className="size-4" />}
        {label}
      </Button>
    );
  }
  // A row that opens a dialog or panel runs after the menu has closed and
  // focus is back on the New button. Run from the row itself, the dialog
  // remembers the row as its return target; the menu unmounts the row, so
  // Cancel or Escape dropped focus to <body>. Run here, the dialog records the
  // New button and returns focus to it.
  const runPending = () => {
    const open = pendingRef.current;
    pendingRef.current = null;
    open?.();
  };
  const afterClose = (open: (() => void) | undefined) => {
    pendingRef.current = open ?? null;
    // The close hook runs on the frame the menu closes. If it never runs, the
    // row still opens its dialog, with the old focus behavior.
    if (fallbackRef.current) clearTimeout(fallbackRef.current);
    fallbackRef.current = setTimeout(() => {
      fallbackRef.current = null;
      if (pendingRef.current === open) runPending();
    }, 250);
  };
  const onCloseAutoFocus = (event: Event) => {
    if (!pendingRef.current) return;
    event.preventDefault();
    triggerRef.current?.focus({ preventScroll: true });
    runPending();
  };
  const manualLabel = manual.label ?? 'Set up manually';
  const manualBody = (
    <RichRowBody icon={GearSixIcon} title={manualLabel} description={manual.description} />
  );
  const glyph = pending ? <Loading className="size-4 shrink-0" /> : <PlusIcon className="size-4" />;
  const trigger = (
    <DropdownMenuTrigger ref={triggerRef} asChild>
      {iconOnly ? (
        <Button variant="ghost" size="icon" aria-label={label} disabled={pending} className="text-muted-foreground hover:text-foreground">
          {glyph}
        </Button>
      ) : (
        <Button variant="secondary" className="gap-1.5" disabled={pending}>
          {glyph}
          {label}
          {caret ? <CaretDownIcon className="text-muted-foreground size-3.5 shrink-0" /> : null}
        </Button>
      )}
    </DropdownMenuTrigger>
  );
  return (
    <DropdownMenu>
      {iconOnly ? (
        <Hint side="bottom" label={label}>
          {trigger}
        </Hint>
      ) : (
        trigger
      )}
      <DropdownMenuContent align="end" className="w-76" onCloseAutoFocus={onCloseAutoFocus}>
        {quick ? (
          <DropdownMenuItem className={RICH_ROW_CLASS} onSelect={() => afterClose(quick.onSelect)}>
            <RichRowBody icon={quick.icon} title={quick.label} description={quick.description} />
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem className={RICH_ROW_CLASS} onSelect={onChat}>
          <RichRowBody
            icon={ChatCircleIcon}
            title={tI18nComplete.raw('textb1895f6ddd9d')}
            description={tI18nComplete.raw('text31e3ed0f6798')}
          />
        </DropdownMenuItem>
        {manual.href ? (
          <DropdownMenuItem asChild className={RICH_ROW_CLASS}>
            <Link href={manual.href} prefetch>
              {manualBody}
            </Link>
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem className={RICH_ROW_CLASS} onSelect={() => afterClose(manual.onSelect)}>
            {manualBody}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
