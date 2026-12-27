'use client';

/**
 * The access an agent has to one account: the workspace's rules, Read access,
 * Full access, or its own rules (Customize…: Allow, Ask or Block per tool). To
 * give an account it is a split button ("+ Read access" and a menu); for a
 * given account it is a menu that names the current level.
 */

import { CaretDownIcon, CheckIcon, EyeIcon, type Icon, LightningIcon, PlusIcon, ShieldCheckIcon, SlidersHorizontalIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import Loading from '../../primitives/loading';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { humanizeToolName } from '../connectors/tools/tool-groups';
import type { AccessLevel } from './access-level';

type Preset = Exclude<AccessLevel, 'custom'> | 'base';

/** One choice: its glyph, its name in title ink, and one quiet line on what it does. */
function LevelItem({ icon: Glyph, label, help, checked, onSelect }: { icon: Icon; label: string; help: string; checked: boolean; onSelect: () => void }) {
  return (
    <DropdownMenuItem onSelect={onSelect} className="items-start gap-2.5 py-2">
      {/* Centred in the title's own line (`h-lh`), not at the row's top: the title is the line it names. */}
      <span aria-hidden className="text-foreground flex h-lh shrink-0 items-center">
        {/* Measured 0.8px above the title's optical centre with the line box centred (all four glyphs, 15px). */}
        <Glyph className="size-4 translate-y-[0.8px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-foreground block font-medium">{label}</span>
        <span className="text-muted-foreground block text-xs text-pretty">{help}</span>
      </span>
      {checked ? (
        <span className="flex h-lh shrink-0 items-center">
          <CheckIcon className="size-4 translate-y-[0.8px]" />
        </span>
      ) : null}
    </DropdownMenuItem>
  );
}

function LevelItems({ value, onPick, onCustomize }: { value: AccessLevel | 'base' | null; onPick: (level: Preset) => void; onCustomize: () => void }) {
  const t = useTranslations('agentConnections');
  const tSets = useTranslations('connectorPolicySets');
  return (
    <>
      <LevelItem icon={ShieldCheckIcon} label={tSets('baseRules')} help={t('levelDefaultHelp')} checked={value === 'base'} onSelect={() => onPick('base')} />
      <LevelItem icon={EyeIcon} label={t('readAccess')} help={t('levelReadHelp')} checked={value === 'read'} onSelect={() => onPick('read')} />
      <LevelItem icon={LightningIcon} label={t('fullAccess')} help={t('levelFullHelp')} checked={value === 'full'} onSelect={() => onPick('full')} />
      <DropdownMenuSeparator />
      <LevelItem icon={SlidersHorizontalIcon} label={t('customize')} help={t('levelCustomHelp')} checked={value === 'custom'} onSelect={onCustomize} />
    </>
  );
}

/** "+ Read access ▾": gives the account at once, or at the level picked. */
export function GiveAccessButton({
  label,
  onPick,
  onCustomize,
  disabled,
  saving = false,
}: {
  /** The account, for the accessible name. */
  label: string;
  onPick: (level: Preset) => void;
  onCustomize: () => void;
  disabled?: boolean;
  /** This account is being given: a spinner takes the plus's place. */
  saving?: boolean;
}) {
  const t = useTranslations('agentConnections');
  return (
    <ButtonGroup>
      <Button variant="outline" disabled={disabled || saving} aria-busy={saving || undefined} onClick={() => onPick('read')} aria-label={t('giveReadAccess', { account: label })}>
        {saving ? <Loading className="size-3.5 shrink-0" /> : <PlusIcon className="size-3.5 shrink-0" />}
        {t('readAccess')}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon" disabled={disabled || saving} aria-label={t('moreLevels', { account: label })}>
            <CaretDownIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-80">
          <LevelItems value={null} onPick={onPick} onCustomize={onCustomize} />
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
}

/** The level of a given account, as a menu that changes it. */
export function AccessLevelMenu({
  value,
  ruleSet,
  label,
  onPick,
  onCustomize,
  disabled,
  saving = false,
}: {
  value: AccessLevel | null;
  /** A rule set that is not a level (named by hand in kortix.yaml): shown by its name. */
  ruleSet?: string | null;
  /** The account, for the accessible name. */
  label: string;
  onPick: (level: Preset) => void;
  onCustomize: () => void;
  disabled?: boolean;
  /** The level shown is being saved: a spinner takes the caret's place. */
  saving?: boolean;
}) {
  const t = useTranslations('agentConnections');
  const tSets = useTranslations('connectorPolicySets');
  const current =
    value === 'read'
      ? t('readAccess')
      : value === 'full'
        ? t('fullAccess')
        : value === 'custom'
          ? t('ownRules')
          : ruleSet
            ? humanizeToolName(ruleSet)
            : tSets('baseRules');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" disabled={disabled || saving} aria-busy={saving || undefined} aria-label={t('accessFor', { account: label, level: current })} className="text-muted-foreground hover:text-foreground">
          {current}
          {saving ? <Loading className="size-3.5 shrink-0" /> : <CaretDownIcon className="size-3.5 shrink-0" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        <LevelItems value={value ?? (ruleSet ? null : 'base')} onPick={onPick} onCustomize={onCustomize} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
