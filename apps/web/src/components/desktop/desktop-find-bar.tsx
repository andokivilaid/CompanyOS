'use client';

import { Button } from '@kortix/ui/button';
import Hint from '@kortix/ui/hint';
import { Input } from '@kortix/ui/input';
import { KeyHint } from '@kortix/ui/key-hint';
import { CaretDownIcon, CaretUpIcon, XIcon } from '@phosphor-icons/react';
import { clearMatches, FIND_HIGHLIGHT_CSS, paintMatches } from '@kortix/ui/workspace/spaces/thread-find';
import { floatingZ } from '@kortix/ui/lib/z-stack';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';
import { FIND_LIMIT, findVisible, firstInContent, stepFrom } from './find-in-page';

/** The part of the page a search covers: the dialog on top, else everything. */
function searchRoot(): HTMLElement {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1) ?? document.body;
}

/**
 * Edit ▸ Find… (⌘F, desktop app): search the text on the page. A browser has
 * its own; the desktop window does not. A page with its own search (a doc, a
 * sheet, a transcript) takes the keys first, and the menu row reaches this one
 * only when no such page is open.
 */
export function DesktopFindBar() {
  const t = useTranslations('desktopApp.find');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState({ count: 0, at: 0 });
  const ranges = useRef<Range[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const state = useRef({ open, at: 0 });
  state.current = { open, at: found.at };

  const show = useCallback((list: Range[], at: number) => {
    ranges.current = list;
    setFound({ count: list.length, at });
    if (list.length > 0) paintMatches(list, at);
    else clearMatches();
  }, []);

  const step = useCallback(
    (by: 1 | -1, text: string) => {
      // The page may have changed since the last step: search it again, and go on from the same place.
      const before = ranges.current[state.current.at];
      const list = findVisible(searchRoot(), text);
      const known = before?.startContainer.isConnected ? before : undefined;
      show(list, stepFrom(list, known, by, (one, other) => one.compareBoundaryPoints(Range.START_TO_START, other)));
    },
    [show],
  );

  const close = useCallback(() => {
    setOpen(false);
    clearMatches();
  }, []);

  const queryRef = useRef(query);
  queryRef.current = query;
  useEffect(() => {
    const onCommand = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command === 'find') {
        setOpen(true);
        requestAnimationFrame(() => input.current?.select());
      } else if (command === 'find-next' || command === 'find-previous') {
        if (!queryRef.current) setOpen(true);
        else step(command === 'find-next' ? 1 : -1, queryRef.current);
      }
    };
    window.addEventListener('kortix-desktop-command', onCommand);
    return () => window.removeEventListener('kortix-desktop-command', onCommand);
  }, [step]);

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      const list = findVisible(searchRoot(), query);
      show(list, firstInContent(list));
    }, 80);
    return () => clearTimeout(timer);
  }, [open, query, show]);
  useEffect(() => clearMatches, []);

  if (!open) return null;
  const count =
    found.count === 0 ? t('none') : t('count', { at: found.at + 1, count: found.count === FIND_LIMIT ? `${FIND_LIMIT}+` : `${found.count}` });
  return (
    <search
      data-kx-find-bar=""
      style={{ zIndex: floatingZ(1) }}
      className="bg-popover text-foreground smooth-shadow-ring-sm fixed top-12 right-4 flex items-center gap-1 rounded-xl p-1 [-webkit-app-region:no-drag]"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          close();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          step(event.shiftKey ? -1 : 1, query);
        }
      }}
    >
      <style>{FIND_HIGHLIGHT_CSS}</style>
      <Input
        ref={input}
        autoFocus
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t('placeholder')}
        aria-label={t('placeholder')}
        className="w-56 border-0 bg-transparent shadow-none focus-visible:ring-0"
      />
      <span aria-live="polite" className="text-muted-foreground min-w-14 px-1 text-right text-xs tabular-nums">
        {query ? count : ''}
      </span>
      <Hint side="bottom" label={<KeyHint label={t('previous')} keys={['mod', 'shift', 'G']} />}>
        <Button variant="ghost" size="icon" aria-label={t('previous')} disabled={found.count === 0} onClick={() => step(-1, query)}>
          <CaretUpIcon />
        </Button>
      </Hint>
      <Hint side="bottom" label={<KeyHint label={t('next')} keys={['mod', 'G']} />}>
        <Button variant="ghost" size="icon" aria-label={t('next')} disabled={found.count === 0} onClick={() => step(1, query)}>
          <CaretDownIcon />
        </Button>
      </Hint>
      <Hint side="bottom" label={<KeyHint label={t('close')} keys={['Esc']} />}>
        <Button variant="ghost" size="icon" aria-label={t('close')} onClick={close}>
          <XIcon />
        </Button>
      </Hint>
    </search>
  );
}
