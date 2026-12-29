'use client';

import type { Bot } from '@kortix/sdk';

import { useLocale, useTranslations } from '../../i18n';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { relativeTime } from '../../internal/lib/relative-time';
import { uiRoutes } from '../../lib/routes';
import { InlineMeta } from '../../primitives/inline-meta';
import { UiLink as Link } from '../../providers/ui-provider';
import { useBotOpenIntent } from './bot-sidebar-list';
import { BotRowState } from './bot-status';

/**
 * One Agent on the Agents page, in the shape of a library card: a soft well
 * with the Agent's mark, then two plain lines under it, the name and one line
 * of facts ("Tasks 2 · 7m ago · what it does"). The whole card is one link to
 * the chat. The row signal (needs you, result ready, working) sits in the
 * well's corner.
 */
export function BotHomeCard({ projectId, bot, tasks = 0 }: { projectId: string; bot: Bot; /** Its open tasks; 0 shows no count. */ tasks?: number }) {
  const t = useTranslations('bots.home');
  const locale = useLocale();
  // Hover or focus starts the Bot's reads (never its chat's POST).
  const intent = useBotOpenIntent(projectId, bot.bot_id);
  const href = uiRoutes().bots?.(projectId, bot.bot_id);
  if (!href) return null;
  const lastAt = bot.last_message?.at ?? null;
  // While it works, the step it is on stands in place of what it does.
  const step = bot.current_work?.step ?? null;
  const stepLine = step && bot.current_work!.steps_total > 1 ? t('step', { title: step, number: bot.current_work!.step_number, total: bot.current_work!.steps_total }) : step;
  const facts = [tasks > 0 ? `${t('sessions')} ${tasks}` : null, lastAt ? relativeTime(lastAt, locale) : null, stepLine ?? (bot.description?.trim() || null)].filter(Boolean);
  return (
    <article className="group relative flex min-w-0 flex-col gap-3">
      <div className="bg-secondary group-hover:bg-hover group-focus-within:bg-hover duration-fast relative flex aspect-[16/9] items-center justify-center overflow-hidden rounded-2xl transition-colors">
        <BotMarkTile bot={bot} size={42} />
        <span className="absolute end-3 top-3 flex">
          <BotRowState projectId={projectId} bot={bot} />
        </span>
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 px-1">
        <Link
          {...intent}
          href={href}
          prefetch
          className="text-foreground focus-visible:after:ring-ring truncate text-sm font-medium outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2"
        >
          {bot.name}
        </Link>
        {/* InlineMeta wraps each fact in a box that may shrink. Only the last one may:
            a shrunk count or age paints its text over the fact after it. */}
        {facts.length > 0 ? (
          <InlineMeta className="flex-nowrap overflow-hidden tabular-nums [&>*:not(:last-child)]:shrink-0">
            {facts.map((fact, i) => (
              <span key={i} className={i < facts.length - 1 ? 'whitespace-nowrap' : 'truncate'}>
                {fact}
              </span>
            ))}
          </InlineMeta>
        ) : null}
      </div>
    </article>
  );
}
