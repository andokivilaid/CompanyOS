'use client';

import type { Bot } from '@kortix/sdk';
import { useArtifacts, useBotTasks, useFeatureFlag } from '@kortix/sdk/react';
import { CheckCircleIcon } from '@phosphor-icons/react';
import type { ReactElement } from 'react';

import { ArtifactGalleryThumb } from '../../artifacts/artifact-session';
import { useLocale } from '../../i18n';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { relativeTime } from '../../internal/lib/relative-time';
import { InlineMeta } from '../../primitives/inline-meta';
import { artifactKindOf, KIND_GLYPH } from '../../primitives/kind-glyphs';
import { UiLink } from '../../providers/ui-provider';
import { SidebarCard } from '../sidebar/session-brief-hover-card';
import { plainPreview } from './bot-sidebar-list';
import { agentArtifacts } from './bot-panel-artifacts';
import { useBotRowPreview } from './bot-status';

/** Finished tasks the card names. */
const DONE_ROWS = 3;

/** An Agent on hover of its row: its latest reply, what it finished, and the last thing it made. */
export function AgentHoverCard({ projectId, bot, state, children }: { projectId: string; bot: Bot; /** Its state in words; null at rest. */ state: string | null; children: ReactElement }) {
  return (
    <SidebarCard
      id={`agent:${bot.bot_id}`}
      className="w-80"
      content={
        <div data-testid="agent-hover-card">
          <AgentCardBody projectId={projectId} bot={bot} state={state} />
        </div>
      }
    >
      {children}
    </SidebarCard>
  );
}

function AgentCardBody({ projectId, bot, state }: { projectId: string; bot: Bot; state: string | null }) {
  const locale = useLocale();
  const reply = useBotRowPreview(bot);
  const artifactsOn = useFeatureFlag(projectId, 'artifacts').enabled;
  const artifacts = useArtifacts(artifactsOn ? projectId : null, { scope: 'all' });
  const done = useBotTasks(projectId, { botId: bot.bot_id, view: 'done' });
  const latest = agentArtifacts(artifacts.data ?? [], bot.agent_name ?? bot.bot_id, new Set(bot.chat_session_id ? [bot.chat_session_id] : []))[0];
  const tasks = (done.data?.tasks ?? []).slice(0, DONE_ROWS);
  const Glyph = latest ? KIND_GLYPH[artifactKindOf(latest)] : null;
  return (
    <>
      <div className="flex flex-col gap-3 p-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <BotMarkTile bot={bot} size={21} tile={28} />
          <div className="flex min-w-0 flex-1 flex-col">
            <p className="text-foreground truncate text-sm font-medium">{bot.name}</p>
            <InlineMeta className="flex-nowrap tabular-nums empty:hidden">
              {state ? <span className="truncate">{state}</span> : null}
              {bot.last_message ? <span className="shrink-0">{relativeTime(bot.last_message.at, locale)}</span> : null}
            </InlineMeta>
          </div>
        </div>
        {reply ? <p className="text-foreground line-clamp-4 text-sm text-pretty wrap-anywhere">{plainPreview(reply)}</p> : null}
        {tasks.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {tasks.map((task) => (
              <li key={task.task_id} className="text-muted-foreground flex min-w-0 items-center gap-2 text-sm">
                <CheckCircleIcon weight="fill" className="text-kortix-green size-4 shrink-0" />
                <span className="truncate">{task.title}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {latest && Glyph ? (
        <UiLink
          href={`/workspaces/${projectId}/artifacts/${latest.artifact_id}`}
          className="hover:bg-hover focus-visible:ring-ring duration-fast flex flex-col border-t transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          <span className="bg-muted pointer-events-none relative block aspect-video w-full overflow-hidden border-b">
            <ArtifactGalleryThumb url={`/workspaces/${projectId}/artifacts/${latest.artifact_id}`} />
          </span>
          <span className="flex min-w-0 items-center gap-2 px-4 py-2.5 text-sm">
            <Glyph className="text-muted-foreground size-4 shrink-0" />
            <span className="truncate">{latest.title}</span>
          </span>
        </UiLink>
      ) : null}
    </>
  );
}
