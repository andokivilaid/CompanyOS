'use client';

import { createContext, useContext, useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';

/** When this browser last showed a session, by session id. The newest 200 are kept. */
const KEY = 'kortix:session-seen:v1';
const KEPT = 200;

function readSeen(): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function writeSeen(sessionId: string, at: number): void {
  try {
    const next = Object.entries({ ...readSeen(), [sessionId]: at }).sort((a, b) => b[1] - a[1]).slice(0, KEPT);
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(next)));
  } catch {
    // No storage: no line next time.
  }
}

/** The turn the "New" line stands above: the first one that started after the last visit. None on a first visit, or when it would be the first turn. Pure. */
export function newLineTurnId(turns: readonly { id: string; at: number }[], seenAt: number | undefined): string | null {
  if (seenAt === undefined) return null;
  const index = turns.findIndex((turn) => turn.at > seenAt);
  return index > 0 ? turns[index]!.id : null;
}

/**
 * Where the reader stopped, fixed when the session opens: turns that arrive while
 * it is open are read as they come. Leaving the page, or hiding the tab, is the new visit time.
 */
export function useSessionNewLine(sessionId: string, turns: readonly { id: string; at: number }[], loaded: boolean): string | null {
  const [line, setLine] = useState<{ sessionId: string; turnId: string | null } | null>(null);
  if (loaded && turns.length > 0 && line?.sessionId !== sessionId) setLine({ sessionId, turnId: newLineTurnId(turns, readSeen()[sessionId]) });
  const opened = line?.sessionId === sessionId;
  useEffect(() => {
    if (!opened) return;
    const seen = () => writeSeen(sessionId, Date.now());
    const onHide = () => document.visibilityState === 'hidden' && seen();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', seen);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', seen);
      seen();
    };
  }, [sessionId, opened]);
  return opened ? line.turnId : null;
}

export const SessionNewLineContext = createContext<string | null>(null);

/** The "New" line above a turn, when it is the one. */
export function SessionNewLine({ turnId }: { turnId: string }) {
  const at = useContext(SessionNewLineContext);
  const t = useTranslations('botPage');
  if (at !== turnId) return null;
  return (
    <div role="separator" aria-label={t('chat.unread')} className="mt-8 -mb-4 flex items-center gap-2" data-testid="session-new-line">
      <span aria-hidden className="border-kortix-blue flex-1 border-t" />
      <span aria-hidden className="text-muted-foreground text-xs">
        {t('chat.unread')}
      </span>
    </div>
  );
}
