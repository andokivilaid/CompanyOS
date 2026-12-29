'use client';

import type { BotMessage } from '@kortix/sdk';
import type { BotMessagesView } from '@kortix/sdk/react';
import { ArrowBendUpLeftIcon, FileIcon, MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';

import { Close } from '../../icons/close';
import { useLocale, useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import { FLOATING_PANEL_SURFACE } from '../../primitives/menu-recipe';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import type { MinimapItem } from '../../session/thread/chat-minimap-items';
import { dmKey } from './bot-conversation-dm';
import { parseReply } from './bot-conversation-items';
import { chatFiles, chatMatches } from './chat-search';

/** The most of a selection a reply quotes (characters), as on the session page. */
const SELECTION_MAX = 500;

/** The text the reader selected in the chat, and the message it is in. */
interface ChatSelection {
  x: number;
  y: number;
  text: string;
  /** `data-item-key` of the message. */
  key: string;
}

/**
 * Select words of a message and a Reply button stands over them: the next send
 * quotes those words, not the whole message. The button goes with the
 * selection, a scroll or a click elsewhere. `areaRef` holds the messages.
 */
export function SelectionReply({ areaRef, onReply, label }: { areaRef: RefObject<HTMLElement | null>; onReply: (key: string, text: string) => void; /** The button's word; "Reply" without one. */ label?: string }) {
  const t = useTranslations('botPage.chat');
  const [selection, setSelection] = useState<ChatSelection | null>(null);
  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const read = () =>
      // The click that ends a selection clears an old one a frame later.
      requestAnimationFrame(() => {
        const picked = window.getSelection();
        const text = picked?.toString().trim() ?? '';
        const node = picked?.anchorNode;
        const from = node instanceof Element ? node : (node?.parentElement ?? null);
        const message = from?.closest<HTMLElement>('[data-item-key]');
        if (text.length < 2 || !picked?.rangeCount || !message || !area.contains(message) || from?.closest('input, textarea, [contenteditable=true]')) return setSelection(null);
        const rect = picked.getRangeAt(0).getBoundingClientRect();
        const box = area.getBoundingClientRect();
        setSelection({ x: rect.left + rect.width / 2 - box.left, y: Math.max(rect.top - box.top - 6, 34), text: text.slice(0, SELECTION_MAX), key: message.dataset.itemKey! });
      });
    const clear = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('[data-selection-reply]')) return;
      setSelection(null);
    };
    area.addEventListener('pointerup', read);
    area.addEventListener('pointerdown', clear);
    // Capture: the list inside the area scrolls, not the area.
    area.addEventListener('scroll', clear, { capture: true, passive: true });
    return () => {
      area.removeEventListener('pointerup', read);
      area.removeEventListener('pointerdown', clear);
      area.removeEventListener('scroll', clear, { capture: true });
    };
  }, [areaRef]);
  if (!selection) return null;
  return (
    <div data-selection-reply className="absolute z-30 -translate-x-1/2 -translate-y-full" style={{ left: selection.x, top: selection.y }}>
      <Button
        onClick={() => {
          onReply(selection.key, selection.text);
          setSelection(null);
          window.getSelection()?.removeAllRanges();
        }}
      >
        <ArrowBendUpLeftIcon />
        {label ?? t('reply')}
      </Button>
    </div>
  );
}

/** How long the day stays after the reader stops scrolling (ms). */
const DAY_HOLD_MS = 1_200;

/**
 * While the reader scrolls through older messages, their day stays at the top
 * and fades once they stop. It reads the time lines of the chat
 * (`[data-time-line]`): the last one above the top edge.
 */
export function ScrollDay({ scroller }: { scroller: RefObject<HTMLElement | null> }) {
  const locale = useLocale();
  const t = useTranslations('botPage.chat');
  const [day, setDay] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;
    const read = () => {
      frame = 0;
      const top = el.getBoundingClientRect().top + 72;
      const above = [...el.querySelectorAll<HTMLElement>('[data-time-line]')].findLast((line) => line.getBoundingClientRect().bottom < top);
      const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
      setShown(!!above && !atEnd);
      if (above) setDay(above.dataset.timeLine!);
      clearTimeout(timer);
      timer = setTimeout(() => setShown(false), DAY_HOLD_MS);
    };
    // Only a scroll by hand: the list's own follow of a growing answer names no day.
    let byHand = 0;
    const hand = () => {
      byHand = Date.now();
    };
    const onScroll = () => {
      if (Date.now() - byHand < 1_000 && !frame) frame = requestAnimationFrame(read);
    };
    el.addEventListener('wheel', hand, { passive: true });
    el.addEventListener('touchmove', hand, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      el.removeEventListener('wheel', hand);
      el.removeEventListener('touchmove', hand);
      el.removeEventListener('scroll', onScroll);
    };
  }, [scroller]);
  const words = useMemo(() => {
    if (!day) return '';
    const date = new Date(day);
    const today = new Date();
    const days = Math.round((new Date(today.toDateString()).getTime() - new Date(date.toDateString()).getTime()) / 86_400_000);
    if (days === 0) return t('dayToday');
    if (days === 1) return t('dayYesterday');
    return new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) }).format(date);
  }, [day, locale, t]);
  return (
    <div aria-hidden className={cn('pointer-events-none absolute inset-x-0 top-14 z-10 flex justify-center transition-opacity duration-(--duration-normal) ease-out', shown ? 'opacity-100' : 'opacity-0')}>
      <span className="bg-background text-muted-foreground rounded-full border px-2.5 py-0.5 text-xs">{words}</span>
    </div>
  );
}

/** The marks of the rail: one per message of the person, by its `data-item-key`. Pure. */
export function railItems(messages: readonly BotMessage[]): MinimapItem[] {
  return messages.flatMap((message) => {
    if (message.author !== 'person') return [];
    const text = parseReply(message.text).text.replace(/\s+/g, ' ').trim() || (message.files?.[0]?.path.split('/').pop() ?? '');
    if (!text) return [];
    return [{ id: dmKey(message.message_id), text: text.slice(0, 80), segments: [{ text: text.slice(0, 320) }], attachments: [] }];
  });
}

/** Asks the open Agent chat for its search: the header's menu cannot reach into the chat. */
const FIND_EVENT = 'kortix:agent-chat-find';
export type ChatFindTab = 'messages' | 'files';
export const openChatFind = (tab: ChatFindTab) => window.dispatchEvent(new CustomEvent(FIND_EVENT, { detail: tab }));

/** Asks the open Agent chat for a message about words picked in an open file. */
const ASK_EVENT = 'kortix:agent-chat-ask';
interface FileQuote {
  /** The file's name. */
  name: string;
  text: string;
}
export const askAboutFile = (quote: FileQuote) => window.dispatchEvent(new CustomEvent(ASK_EVENT, { detail: quote }));

/** The words picked in an open file, as they arrive. */
export function useFileQuotes(onQuote: (quote: FileQuote) => void) {
  const latest = useRef(onQuote);
  useEffect(() => {
    latest.current = onQuote;
  }, [onQuote]);
  useEffect(() => {
    const ask = (event: Event) => latest.current((event as CustomEvent<FileQuote>).detail);
    window.addEventListener(ASK_EVENT, ask);
    return () => window.removeEventListener(ASK_EVENT, ask);
  }, []);
}

/** The search the header asked for; null while it is closed. */
export function useChatFind(): [ChatFindTab | null, (tab: ChatFindTab | null) => void] {
  const [tab, setTab] = useState<ChatFindTab | null>(null);
  useEffect(() => {
    const open = (event: Event) => setTab((event as CustomEvent<ChatFindTab>).detail);
    window.addEventListener(FIND_EVENT, open);
    return () => window.removeEventListener(FIND_EVENT, open);
  }, []);
  return [tab, setTab];
}

/** The most results drawn at once. */
const RESULTS_MAX = 50;

/**
 * Find in this chat: the words of every message, or every file the Agent
 * handed over, newest first. While it is open the older pages load one after
 * the other, so a message nobody scrolled to is found too. A result scrolls to
 * its message.
 */
export function ChatFind({ dm, tab, onTab, onClose, onShow }: { dm: BotMessagesView; tab: ChatFindTab; onTab: (tab: ChatFindTab) => void; onClose: () => void; onShow: (messageId: string) => void }) {
  const t = useTranslations('botPage.chat.find');
  const locale = useLocale();
  const [query, setQuery] = useState('');
  const { hasOlder, isLoadingOlder, loadOlder, messages } = dm;
  const reading = hasOlder && (tab === 'files' || query.trim().length > 1);
  // A page that fails ends the reading: the list says what it holds.
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!reading || isLoadingOlder || failed) return;
    loadOlder().catch(() => setFailed(true));
  }, [reading, isLoadingOlder, failed, loadOlder, messages.length]);
  const found = useMemo(() => (tab === 'files' ? chatFiles(messages, query) : chatMatches(messages, query)), [tab, messages, query]);
  const day = useMemo(() => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }), [locale]);
  const close = useCallback(() => onClose(), [onClose]);
  let body: ReactNode;
  if (found.length > 0)
    body = (
      <ul className="max-h-80 overflow-y-auto p-1">
        {found.slice(0, RESULTS_MAX).map((hit) => (
          <li key={hit.key}>
            <button
              type="button"
              onClick={() => onShow(hit.messageId)}
              className="hover:bg-hover focus-visible:ring-ring flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset"
            >
              {hit.file ? <FileIcon aria-hidden className="text-muted-foreground size-4 shrink-0" /> : null}
              <span className="min-w-0 flex-1 truncate" title={hit.text}>
                {hit.before}
                {hit.match ? <mark className="bg-kortix-yellow/30 text-foreground rounded-xs">{hit.match}</mark> : null}
                {hit.after}
              </span>
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{day.format(new Date(hit.at))}</span>
            </button>
          </li>
        ))}
      </ul>
    );
  else if (!reading && (tab === 'files' || query.trim().length > 1)) body = <p className="text-muted-foreground px-3 py-3 text-sm">{t(tab === 'files' ? 'noFiles' : 'none')}</p>;
  return (
    <section
      aria-label={t('title')}
      data-testid="chat-find"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      className={cn(FLOATING_PANEL_SURFACE, 'absolute top-14 right-4 z-20 flex w-96 max-w-[calc(100%-2rem)] flex-col p-0')}
    >
      <div className="flex items-center gap-1.5 p-1.5">
        <InputGroupSearch className="min-w-0 flex-1">
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput size="sm" autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t(tab === 'files' ? 'filesPlaceholder' : 'placeholder')} aria-label={t('title')} />
        </InputGroupSearch>
        <Tabs value={tab} onValueChange={(next) => onTab(next as ChatFindTab)}>
          <TabsList size="sm">
            <TabsTrigger value="messages">{t('messages')}</TabsTrigger>
            <TabsTrigger value="files">{t('files')}</TabsTrigger>
          </TabsList>
        </Tabs>
        <Button variant="ghost" size="icon" className="text-muted-foreground" aria-label={t('close')} onClick={close}>
          <Close />
        </Button>
      </div>
      {body ? <div className="border-t">{body}</div> : null}
      {reading && !failed ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 border-t px-3 py-2 text-xs">
          <Loading className="size-3.5" />
          {t('reading')}
        </p>
      ) : null}
    </section>
  );
}
