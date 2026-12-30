'use client';

import { deriveTurnSources, getSessionLogPage } from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import { ErrorState } from '../../primitives/error-state';
import { Button } from '../../primitives/button';
import { Skeleton } from '../../primitives/skeleton';
import { SourceList } from '../../session/turn/turn-sources';

/** The newest messages of the session's log read for its sources: a long one names its last pages first. */
const LOG_LIMIT = 200;

/** The web pages a session searched or read, read from its log when somebody asks. */
export function SessionSources({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const t = useTranslations('botPage.chat');
  const tBot = useTranslations('botPage');
  const sources = useQuery({
    queryKey: ['agent-session-sources', projectId, sessionId],
    queryFn: async () => {
      const page = await getSessionLogPage(projectId, sessionId, { limit: LOG_LIMIT });
      return deriveTurnSources((page?.messages ?? []).flatMap((message) => message.blocks.flatMap((block) => (block.type === 'tool_call' ? [block] : []))));
    },
  });
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
      {sources.isPending ? (
        <div aria-busy className="flex flex-col gap-3 px-2.5 py-2">
          {['w-2/3', 'w-4/5', 'w-1/2'].map((width) => (
            <Skeleton key={width} className={`h-4 py-0 ${width}`} />
          ))}
        </div>
      ) : sources.isError ? (
        <ErrorState
          size="sm"
          title={t('sourcesFailed')}
          action={
            <Button variant="outline" onClick={() => void sources.refetch()}>
              {tBot('tryAgain')}
            </Button>
          }
        />
      ) : sources.data.length > 0 ? (
        <SourceList sources={sources.data} />
      ) : (
        <p className="text-muted-foreground px-2.5 py-2 text-sm">{t('sourcesNone')}</p>
      )}
    </div>
  );
}
