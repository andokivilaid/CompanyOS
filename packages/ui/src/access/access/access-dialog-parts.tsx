'use client';

// What every access dialog is drawn with: the shell (title, body, Cancel and
// one action), and the expiry field.

import { CalendarBlankIcon } from '@phosphor-icons/react';
import { format } from 'date-fns';
import { useState, type ComponentType, type ReactNode } from 'react';

import { useTranslations as useI18nTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import { Calendar } from '../../primitives/calendar';
import Loading from '../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { triggerVariants } from '../../primitives/trigger-variants';

/** `YYYY-MM-DD` (the draft's storage) → a local Date, or undefined. */
function parseDateValue(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/** The expiry field: the Kortix `Calendar` in a popover, not the browser's
 *  native date input. Empty reads "Never"; past days can't be picked. */
export function ExpiryPicker({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const [open, setOpen] = useState(false);
  const selected = parseDateValue(value);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          disabled={disabled}
          className={cn(
            triggerVariants({ size: 'lg' }),
            'w-full justify-start gap-2 font-normal',
            !selected && 'text-muted-foreground',
          )}
        >
          <CalendarBlankIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
          {selected ? format(selected, 'PPP') : tI18nComplete.raw('text6300ef800bb8')}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-0">
        <Calendar
          mode="single"
          selected={selected}
          defaultMonth={selected}
          disabled={{ before: today }}
          onSelect={(date) => {
            onChange(date ? format(date, 'yyyy-MM-dd') : '');
            setOpen(false);
          }}
        />
        {selected ? (
          <div className="border-t p-2">
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={() => {
                onChange('');
                setOpen(false);
              }}
            >
              {tI18nComplete.raw('text83b12c2216ef')}
            </Button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/**
 * The two shells `PrincipalAccessDialog` renders its one body in. The modal
 * blocks a close while a save is in flight; the sheet is the body of the
 * account hub's `useAccountHubSheet`, which owns open and close.
 */
export interface AccessChrome {
  Root: ComponentType<{ open: boolean; onOpenChange: (open: boolean) => void; children?: ReactNode }>;
  Content: ComponentType<{ children?: ReactNode }>;
  Header: ComponentType<{ children?: ReactNode }>;
  Title: ComponentType<{ children?: ReactNode }>;
  Description: ComponentType<{ children?: ReactNode }>;
  Body: ComponentType<{ children?: ReactNode }>;
  Footer: ComponentType<{ children?: ReactNode }>;
}

export const MODAL_CHROME: AccessChrome = {
  Root: Modal,
  Content: ({ children }: { children?: ReactNode }) => (
    <ModalContent className="lg:max-w-md">{children}</ModalContent>
  ),
  Header: ModalHeader,
  Title: ModalTitle,
  Description: ModalDescription,
  Body: ({ children }: { children?: ReactNode }) => (
    // The modal already spaces body and footer (`space-y-4`), so the body
    // keeps no 20px bottom padding of its own. The 4px it keeps at top and
    // bottom is room for a field's 3px focus ring: the scroll box clips
    // anything past its padding edge.
    <ModalBody className="max-h-[60vh] space-y-4 overflow-y-auto pt-1 pb-1">{children}</ModalBody>
  ),
  // Cancel and the action sit together at the right, the same pair every
  // other dialog ends with.
  Footer: ({ children }: { children?: ReactNode }) => (
    <ModalFooter className="gap-2 sm:justify-end sm:space-x-0">{children}</ModalFooter>
  ),
};

const Passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;

/** Inside the account hub's sheet: the host draws the title row and the
 *  scrolling body, so this draws only the fields and a footer that sticks to
 *  the bottom of that scroll. */
export const SHEET_CHROME: AccessChrome = {
  Root: Passthrough,
  // Fills the sheet body's height so `mt-auto` can push the footer to the
  // bottom edge even when the form is short.
  Content: ({ children }: { children?: ReactNode }) => (
    <div className="flex min-h-full flex-col">{children}</div>
  ),
  Header: () => null,
  Title: Passthrough,
  Description: Passthrough,
  Body: ({ children }: { children?: ReactNode }) => <div className="space-y-4">{children}</div>,
  Footer: ({ children }: { children?: ReactNode }) => (
    <div className="bg-surface sticky -bottom-5 -mx-4 -mb-5 mt-auto flex items-center justify-between gap-2 border-t px-4 py-3">
      {children}
    </div>
  ),
};

/**
 * The access modal: "Who can use {name}", one body, Cancel and Save. A close
 * while a save is in flight is a no-op.
 */
export function AccessModal({
  open,
  onOpenChange,
  title,
  children,
  onSave,
  canSave,
  saving,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  children: ReactNode;
  onSave: () => void;
  canSave: boolean;
  saving: boolean;
}) {
  const t = useI18nTranslations('accessSharing');
  const tCommon = useI18nTranslations('common');
  const chrome = MODAL_CHROME;
  return (
    <chrome.Root open={open} onOpenChange={(next) => (saving ? undefined : onOpenChange(next))}>
      <chrome.Content>
        <chrome.Header>
          <chrome.Title>{title}</chrome.Title>
        </chrome.Header>
        <chrome.Body>{children}</chrome.Body>
        <chrome.Footer>
          <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
            {tCommon('cancel')}
          </Button>
          <Button type="button" disabled={!canSave || saving} aria-busy={saving} onClick={onSave}>
            {saving ? <Loading /> : null}
            {t('save')}
          </Button>
        </chrome.Footer>
      </chrome.Content>
    </chrome.Root>
  );
}
