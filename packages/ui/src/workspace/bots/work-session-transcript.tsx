'use client';

import { getSessionLogPage, type SessionLogMessage } from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useTranslations } from '../../i18n';
import Loading from '../../primitives/loading';
import { useSessionIds } from '../../providers/session-ids';
import { useUiViewerId } from '../../providers/ui-provider';
import { conversationItems, conversationRows } from './bot-conversation-items';
import { NO_UNREAD, RowView } from './bot-conversation-rows';

/** How often the transcript re-reads: the session may still work. */
const LIVE_MS = 5_000;
const NO_KEYS: ReadonlySet<string> = new Set();
/** Log pages read for one transcript, at most: 4 × 500 messages. */
const LOG_PAGES = 4;
const LOG_LIMIT = 500;

/** Every stored message of the session, oldest first, from the API's store: no box wakes for it. */
async function readSessionLog(projectId: string, sessionId: string): Promise<SessionLogMessage[]> {
  const pages: SessionLogMessage[][] = [];
  let before: number | undefined;
  for (let i = 0; i < LOG_PAGES; i++) {
    const page = await getSessionLogPage(projectId, sessionId, { limit: LOG_LIMIT, ...(before === undefined ? {} : { before_seq: before }) });
    if (!page || page.messages.length === 0) break;
    pages.unshift(page.messages);
    if (!page.has_more) break;
    before = page.messages[0]!.seq;
  }
  return pages.flat();
}

/**
 * A session the Agent started (My Kortix's "Started" line, its task chips), in
 * the chat's right panel: the brief and the answers, drawn with the chat's own
 * rows. Read from the stored log (`readSessionLog`), never `/start`: opening it
 * wakes no box.
 */
export function WorkSessionTranscript({ sessionId }: { sessionId: string }) {
  const t = useTranslations('botPage.chat');
  const { projectId } = useSessionIds();
  const viewerId = useUiViewerId();
  const log = useQuery({
    queryKey: ['bot-work-session', projectId, sessionId],
    queryFn: () => readSessionLog(projectId as string, sessionId),
    enabled: !!projectId,
    refetchInterval: LIVE_MS,
    refetchIntervalInBackground: false,
    retry: 1,
  });
  const rows = useMemo(() => conversationRows(conversationItems(log.data ?? []), viewerId), [log.data, viewerId]);
  if (log.isLoading) return <Loading className="m-auto" />;
  if (rows.length === 0) return <p className="text-muted-foreground p-4 text-sm">{t('workNoMessages')}</p>;
  return (
    <div data-agent-links="chat" className="flex h-full flex-col gap-3 overflow-y-auto p-4">
      {rows.map((row) => (
        <RowView key={row.key} row={row} enter={NO_KEYS} workHref="" sessionId={sessionId} typing={false} unread={NO_UNREAD} unsent={null} />
      ))}
    </div>
  );
}
