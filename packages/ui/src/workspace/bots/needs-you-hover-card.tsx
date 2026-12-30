'use client';

import type { NeedsYouItem } from '@kortix/sdk';
import { useAnswerSessionAsk, useSessionAsks } from '@kortix/sdk/react';
import { useCallback, type ReactElement } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { quickOptions } from '../../internal/lib/quick-options';
import { relativeTime } from '../../internal/lib/relative-time';
import { openChangeRequestHere } from '../../internal/stores/change-request-store';
import { useSessionHoverStore } from '../../internal/stores/session-hover-store';
import { Button } from '../../primitives/button';
import { InlineMeta } from '../../primitives/inline-meta';
import { errorToast } from '../../primitives/toast';
import { useUiRouter } from '../../providers/ui-provider';
import { ChangeRequestAsk } from '../../session/prompts/session-change-request-prompt';
import { OutputAsk } from '../../session/prompts/session-review-prompt';
import { SidebarCard } from '../sidebar/session-brief-hover-card';
import { finishedWork } from './bot-ask-plan';

/**
 * What waits on the person, on hover of its row: what it is, and the way to settle it. A change
 * request carries Dismiss, Reply and Merge; an output its own verdict; a question its answers. Needs a
 * `ProjectFilesProvider`, an `UndoMergeHost` and a `SessionBriefCardHost` around the list: the card leaves with its row on a merge.
 */
export function NeedsYouHoverCard({ projectId, item, href, children }: { projectId: string; item: NeedsYouItem; href: string | null; children: ReactElement }) {
  const id = `needs:${item.id}`;
  const dismiss = useSessionHoverStore((state) => state.dismiss);
  const hold = useSessionHoverStore((state) => state.hold);
  // A reply being written keeps the card, wherever the pointer goes.
  const onWriting = useCallback((writing: boolean) => hold(id, writing), [hold, id]);
  return (
    <SidebarCard
      id={id}
      className="w-80"
      content={
        <div data-testid="needs-you-hover-card">
          <CardBody projectId={projectId} item={item} href={href} onWriting={onWriting} onDone={dismiss} />
        </div>
      }
    >
      {children}
    </SidebarCard>
  );
}

function CardBody({ projectId, item, href, onWriting, onDone }: { projectId: string; item: NeedsYouItem; href: string | null; onWriting: (writing: boolean) => void; onDone: () => void }) {
  const locale = useLocale();
  const router = useUiRouter();
  const { outputs, requests } = finishedWork([item]);
  const goThere = () => {
    onDone();
    if (href) router.push(href);
  };
  return (
    <>
      <div className="flex flex-col gap-1 px-4 pt-3">
        <p className="text-foreground line-clamp-3 text-sm font-medium text-pretty wrap-anywhere">{item.title}</p>
        <InlineMeta className="tabular-nums">
          {item.agent_name ? <span>{agentDisplayName(item.agent_name)}</span> : null}
          <span>{relativeTime(item.created_at, locale)}</span>
        </InlineMeta>
      </div>
        {requests[0] ? (
          <ChangeRequestAsk
            projectId={projectId}
            request={requests[0]}
            reply
            onWriting={onWriting}
            onOpen={() => {
              onDone();
              if (!openChangeRequestHere(projectId, requests[0]!.cr_id) && href) router.push(href);
            }}
          />
        ) : outputs[0] ? (
          <OutputAsk projectId={projectId} output={outputs[0]} onOpen={goThere} />
        ) : (
          <QuickAsk projectId={projectId} item={item} onOpen={href ? goThere : undefined} onDone={onDone} />
        )}
    </>
  );
}

/** A question with its answers one press away; anything else says what it is and opens. */
function QuickAsk({ projectId, item, onOpen, onDone }: { projectId: string; item: NeedsYouItem; onOpen?: () => void; onDone: () => void }) {
  const t = useTranslations('botPage.chat');
  const tSub = useTranslations('multiAgent.subagent');
  const isQuestion = item.kind === 'question';
  const asks = useSessionAsks(projectId, { enabled: isQuestion });
  const ask = asks.data?.asks.find((one) => `ask:${one.id}` === item.id);
  const answer = useAnswerSessionAsk(projectId);
  const options = quickOptions(ask);
  // The row's title is one line of it: the whole question, when it says more.
  const whole = ask?.question?.questions[0]?.question ?? item.detail;
  return (
    <>
      <div className="flex flex-col gap-2 px-4 pt-2 pb-3">
        {whole && whole !== item.title ? <p className="text-muted-foreground line-clamp-4 text-sm text-pretty wrap-anywhere">{whole}</p> : null}
        {options.length > 0 ? (
          <div className="flex flex-col gap-1">
            {options.map((label) => (
              <Button
                key={label}
                variant="secondary"
                className="w-full justify-start"
                disabled={answer.isPending}
                onClick={() =>
                  answer.mutate(
                    { askId: ask!.id, answer: { answers: [[label]] } },
                    {
                      onSuccess: onDone,
                      onError: (error) => errorToast(tSub('sendFailed'), { description: error instanceof Error ? error.message : undefined }),
                    },
                  )
                }
              >
                <span className="truncate">{label}</span>
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {onOpen ? (
        <div className="flex justify-end border-t px-2 py-2">
          <Button variant={options.length > 0 ? 'ghost' : 'default'} onClick={onOpen}>
            {isQuestion ? t('reply') : t('openAsk')}
          </Button>
        </div>
      ) : null}
    </>
  );
}
