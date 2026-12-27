'use client';

/**
 * One row of the agent editor before the agent has loaded: the pane's own title, card and rows, so
 * the loaded pane paints over it in place. What is already known (the title, the agent's mark and
 * name) is real; only what the reads bring is a bar.
 */

import type { Bot } from '@kortix/sdk';
import type { ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { DitherFade } from '../../internal/components/dither-fade';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { SettingsSectionHeader } from '../../primitives/settings-section-header';
import { SettingsSubsectionHeader } from '../../primitives/settings-subsection-header';
import { SETTINGS_ROW_GROUP_CLASS, SettingsRowGroup } from '../../primitives/settings-row';
import { SkeletonText } from '../../primitives/skeleton';
import { cn } from '../../lib/utils';
import { AgentRulesSkeleton } from '../connectors/detail/agent-rules-skeleton';
import { SettingsListSkeleton, SkeletonBar, SkeletonButton, SkeletonSwitch } from '../shared/settings-list-skeleton';
import { TriggerListSkeleton } from '../triggers/schedule/trigger-list';
import type { AgentEditorRow } from './agent-tabs';

/** The mark of an account, a folder or a channel in a settings row. */
export const SkeletonMark = () => <SkeletonBar className="size-9" />;

/** A connection's row end: who may use it, its rules, its gear. */
export const ConnectionsSkeleton = () => (
  <SettingsListSkeleton
    rows={8}
    leading={<SkeletonMark />}
    line
    control={
      <>
        <span className="hidden w-48 shrink-0 sm:block">
          <SkeletonBar className="h-3 w-28 rounded-md" />
        </span>
        <span className="flex w-40 shrink-0 justify-end">
          <SkeletonBar className="h-3 w-20 rounded-md" />
        </span>
        <span className="flex w-8 shrink-0 justify-end">
          <SkeletonButton className="w-[29px]" />
        </span>
      </>
    }
  />
);

const PROSE = ['w-full', 'w-11/12', 'w-4/5', 'w-1/3', 'w-full', 'w-5/6', 'w-full', 'w-2/3'];

/** The instructions' text, line for line. */
export const InstructionsSkeleton = () => (
  <div aria-hidden>
    {PROSE.map((width, i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length placeholder
      <SkeletonText key={i} className="text-sm leading-7" barClassName={width} />
    ))}
  </div>
);

export function AgentPaneSkeleton({ row, bot }: { row: AgentEditorRow; bot?: Bot | null }) {
  const t = useTranslations('agentSettings.nav.rows');
  const tTabs = useTranslations('agentEditor.tabs');
  const tKortix = useTranslations('agentRole');
  const tGeneral = useTranslations('agentSettings.general');
  const tPeople = useTranslations('agentSettings.people');
  const tCapabilities = useTranslations('agentCapabilities');
  const tScope = useTranslations('agentScope');
  const tI18n = useTranslations('hardcodedUi.i18nComplete');
  const titled = (body: ReactNode, action?: ReactNode, search = false) => (
    <div className={search ? 'space-y-5' : 'space-y-6'}>
      <SettingsSectionHeader title={row === 'tools' ? tCapabilities('toolsTitle') : t(row)} action={action} className="pb-1" />
      {search ? <SkeletonButton className="w-full" /> : null}
      {body}
    </div>
  );
  const modes = <SkeletonButton className="w-36" />;
  const pane = () => {
    switch (row) {
      case 'general':
        return (
          <div className="flex flex-col gap-4">
            <div className="bg-secondary relative isolate flex flex-col items-center gap-1 overflow-hidden rounded-xl px-6 py-10 sm:-mx-4 sm:py-20">
              <DitherFade />
              {bot ? <BotMarkTile bot={bot} size={28} tile={72} interactive={false} /> : <SkeletonBar className="size-[72px]" />}
              <span className="text-foreground flex h-9 items-center text-base font-medium">{bot ? bot.name : <SkeletonBar className="h-4 w-32 rounded-md" />}</span>
            </div>
            {bot?.builtin ? null : (
              <div className="space-y-3">
                <SettingsSubsectionHeader title={tTabs('properties')} />
                <SettingsRowGroup>
                  {(
                    [
                      [tGeneral('description'), 'w-52', false],
                      [tTabs('messageColor'), 'w-28', false],
                      [tTabs('enabled'), null, true],
                      [tGeneral('inSidebar'), null, true],
                      [tI18n.raw('text9e471951a1b4'), 'w-52', true],
                      [tTabs('network'), 'text', false],
                    ] as const
                  ).map(([label, width, line]) => (
                    <div key={label} className="flex items-center justify-between gap-6 px-4 py-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-foreground text-sm font-medium">{label}</p>
                        {line ? <SkeletonText className="text-xs leading-normal" barClassName="w-52" /> : null}
                      </div>
                      {width === 'text' ? <SkeletonText className="text-sm" barClassName="w-24" /> : width ? <SkeletonButton className={width} /> : <SkeletonSwitch />}
                    </div>
                  ))}
                </SettingsRowGroup>
              </div>
            )}
          </div>
        );
      case 'instructions':
        return titled(
          <div className={cn(SETTINGS_ROW_GROUP_CLASS, 'p-4')}>
            <InstructionsSkeleton />
          </div>,
        );
      case 'model':
        return titled(<SettingsListSkeleton rows={3} line control={<SkeletonButton className="w-40" />} />);
      case 'identity':
      case 'channels':
        return titled(<SettingsListSkeleton rows={6} leading={<SkeletonMark />} line control={<SkeletonButton />} />);
      case 'people':
        return (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-foreground text-sm font-medium">{tPeople('accessTitle')}</h3>
              <SkeletonButton className="w-28" />
            </div>
            <SettingsListSkeleton rows={2} leading={<SkeletonBar className="size-8" />} line control={<SkeletonButton />} />
          </div>
        );
      case 'connections':
        return titled(<ConnectionsSkeleton />, <SkeletonButton className="w-28" />);
      case 'files':
        return titled(<SettingsListSkeleton rows={1} leading={<SkeletonMark />} line control={<SkeletonSwitch />} />, <SkeletonButton className="w-28" />);
      case 'apps':
        return titled(<SettingsListSkeleton rows={4} dense line leading={<SkeletonBar className="size-4 rounded-sm" />} control={<SkeletonSwitch />} />, modes);
      case 'secrets':
        return titled(
          <div className="border-border divide-border/60 divide-y overflow-hidden rounded-lg border">
            <div className="bg-muted/50 h-10" />
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex h-12 items-center gap-6 px-4">
                <SkeletonText className="flex-1 text-sm" barClassName="w-36" />
                <SkeletonButton />
                <SkeletonText className="w-40 text-xs" barClassName="w-28" />
                <SkeletonSwitch />
              </div>
            ))}
          </div>,
          modes,
          true,
        );
      case 'triggers':
        return (
          <div className="space-y-5 pt-3">
            <div className="flex items-center justify-between gap-3">
              <p className="text-muted-foreground text-sm">{tScope('triggersDescription')}</p>
              <SkeletonButton className="w-28" />
            </div>
            <TriggerListSkeleton />
          </div>
        );
      case 'skills':
        return titled(<SettingsListSkeleton rows={10} dense control={<SkeletonSwitch />} />, modes, true);
      case 'extensions':
        return titled(<SettingsListSkeleton rows={6} dense line control={<SkeletonSwitch />} />, undefined, true);
      case 'tools':
        return titled(<SettingsListSkeleton rows={10} dense line control={<SkeletonSwitch />} />, modes, true);
      case 'kortix':
      case 'rules':
        return (
          <div className="space-y-8">
            <div className="space-y-3">
              <SettingsSubsectionHeader title={tKortix('sectionTitle')} />
              <SettingsListSkeleton rows={2} line control={<SkeletonButton className="w-36" />} />
            </div>
            <div className="space-y-3">
              <SettingsSubsectionHeader title={tKortix('rulesTitle')} />
              <AgentRulesSkeleton agentLabel={bot?.name ?? ''} />
            </div>
          </div>
        );
      default:
        return titled(<SettingsListSkeleton rows={4} line control={<SkeletonSwitch />} />);
    }
  };
  return (
    <div className={cn('mx-auto w-full', row !== 'triggers' && 'max-w-3xl')} aria-busy>
      {pane()}
    </div>
  );
}
