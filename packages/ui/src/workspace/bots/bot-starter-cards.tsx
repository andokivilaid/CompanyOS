'use client';

import { useStandaloneGoals } from '../sidebar/footer/project-goals-nav';
import type { Bot } from '@kortix/sdk';
import { useFeatureFlag } from '@kortix/sdk/react';
import { AppWindowIcon, CaretRightIcon, FileTextIcon, LightbulbIcon, PencilSimpleIcon, TargetIcon, TimerIcon, type Icon } from '@phosphor-icons/react';
import { type ComponentProps, useId, useRef } from 'react';

import { useTranslations } from '../../i18n';
import { focusBotComposer } from './bot-composer';
import { starterKinds, type StarterKind } from './bot-starters';
import { botTemplateOf } from './bot-templates';

const GLYPH: Record<Exclude<StarterKind, 'role'>, Icon> = {
  goal: TargetIcon,
  document: FileTextIcon,
  app: AppWindowIcon,
  check: TimerIcon,
  ideas: LightbulbIcon,
};

/**
 * What a person can start with, on a chat with no message yet: one card, a row each,
 * and a last row that puts the cursor in the message box. A row sends
 * its message as the person (`onStart`, the composer's own send), once: the
 * chat is then no longer empty and the card leaves with it. `disabled`: the
 * chat takes no send yet.
 */
export function BotStarterCards({ bot, disabled, onStart }: { bot: Bot; disabled: boolean; onStart: (text: string) => void }) {
  const t = useTranslations('botPage.chat');
  const goals = useStandaloneGoals(bot.project_id);
  const artifacts = useFeatureFlag(bot.project_id, 'artifacts').enabled;
  const template = botTemplateOf(bot);
  // A second click can land before the chat draws the first one's message.
  const started = useRef(false);
  const titleId = useId();
  const start = (text: string) => {
    if (disabled || started.current) return;
    started.current = true;
    onStart(text);
  };
  return (
    <section aria-labelledby={titleId} className="bg-popover w-full rounded-2xl border p-1.5">
      <h2 id={titleId} className="text-foreground truncate px-2 pt-2 pb-1.5 text-sm font-medium">
        {t('intro.putToWork', { name: bot.name })}
      </h2>
      <ul>
        {starterKinds({ template, goals, artifacts }).map((kind) => {
          const role = kind === 'role' && template;
          const base = role ? `starters.role.${template.id}` : `starters.${kind}`;
          const title = t(`${base}.title`);
          return (
            <StarterRow
              key={kind}
              data-starter={kind}
              glyph={role ? template.icon : GLYPH[kind as Exclude<StarterKind, 'role'>]}
              title={title}
              line={t(`${base}.line`)}
              disabled={disabled}
              onClick={() => start(role ? t('starters.roleMessage', { title }) : t(`${base}.message`))}
            />
          );
        })}
        <StarterRow data-testid="starter-own" glyph={PencilSimpleIcon} title={t('intro.ownTitle')} line={t('intro.ownHint')} onClick={focusBotComposer} />
      </ul>
    </section>
  );
}

function StarterRow({ glyph: Glyph, title, line, ...button }: { glyph: Icon; title: string; line: string } & Omit<ComponentProps<'button'>, 'title'>) {
  return (
    <li>
      <button
        type="button"
        className="hover:bg-hover focus-visible:ring-ring flex w-full min-w-0 items-center gap-3 rounded-lg p-2 text-left transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2 disabled:pointer-events-none"
        {...button}
      >
        <span aria-hidden className="bg-background flex size-9 shrink-0 items-center justify-center rounded-lg border">
          <Glyph className="size-4.5" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-foreground text-sm leading-5 font-medium">{title}</span>
          <span className="text-muted-foreground text-xs leading-5 text-pretty">{line}</span>
        </span>
        <CaretRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
      </button>
    </li>
  );
}
