'use client';

import { useTranslations as useI18nTranslations } from '../../../i18n';
/**
 * The last two open sections of the agent editor: what the agent may reach
 * (Access) and where it runs (Workspace).
 *
 * These were the "Kortix layer" — named for the file they land in
 * (`kortix.yaml`) rather than the question they answer. Same writes, same
 * platform enforcement; the heading now says what it governs.
 */

import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import { capabilityTabHref } from '../../../internal/lib/capability-tab-routes';
import { Badge } from '../../../primitives/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import { cn } from '../../../internal/lib/utils';
import type { AgentConfigBlock, AgentGrantSetV2, WorkspaceEnvironment } from '@kortix/sdk';
import { useKortixRouteProjectId } from '@kortix/sdk/react';
import { CaretDownIcon, CubeIcon } from '@phosphor-icons/react';
import { UiLink as Link } from '../../../providers/ui-provider';
import { EditorSection, SettingRow, useEditorSectionStyle } from './agent-editor-primitives';
import { pruneRequiredConnectors } from './connectors-personal';
import { plainGrant } from '../../shared/agent-resource-scope';
import { type GrantOption, GrantSetField, KortixPermissionsField } from './grant-mode-field';

type SetKortix = <K extends keyof AgentConfigBlock>(key: K, value: AgentConfigBlock[K]) => void;

/**
 * Marks one granted connector as required before session start.
 *
 * A word, not a padlock. The old control was a lock glyph whose only
 * explanation lived in a tooltip, so the state was invisible until you hovered
 * it — and a lock reads as "secured", which is not what this means.
 */
export function RequiredConnectorToggle({
  active,
  onToggle,
}: {
  active: boolean;
  onToggle: () => void;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  return (
    <Hint
      label={active ? tI18nComplete.raw('text49c8975f345b') : tI18nComplete.raw('texta54220c82b33')}
    >
      <Button
        type="button"
        variant={active ? 'secondary' : 'ghost'}
        aria-pressed={active}
        aria-label={
          active ? tI18nComplete.raw('textd16c94c19673') : tI18nComplete.raw('text63336c8a8e83')
        }
        onClick={onToggle}
        className={cn('shrink-0', !active && 'text-muted-foreground')}
      >
        {tI18nComplete.raw('text4850b174b713')}
      </Button>
    </Hint>
  );
}

/**
 * The section action of a grant page: one `secondary` button to the
 * project-wide page for the same thing. A grant page picks from what the
 * project has; adding, editing or removing one happens on its own Customize
 * tab. The grant mode row already states All / Pick / None, so the header
 * carries no summary chip.
 */
export function ManageButton({
  tab,
  href,
  label,
}: {
  tab?: 'skills' | 'connectors' | 'secrets';
  /** A page `tab` cannot name, such as Apps. */
  href?: (projectId: string) => string | null;
  /** Names the destination when "Manage" would not. */
  label?: string;
}) {
  const tEditor = useI18nTranslations('agentEditor');
  const projectId = useKortixRouteProjectId();
  const target = projectId
    ? href
      ? href(projectId)
      : tab
        ? capabilityTabHref(projectId, tab)
        : null
    : null;
  if (!target) return null;
  return (
    <Button asChild variant="secondary">
      <Link href={target} prefetch>
        {label ?? tEditor('manage')}
      </Link>
    </Button>
  );
}

interface GrantSectionProps {
  draft: AgentConfigBlock;
  set: SetKortix;
  options: GrantOption[];
}

/*
 * Each grant set is its own page on the agent editor's rail (Marko,
 * 2026-09-03). A page holds one card: the question in the header, the live
 * answer as a chip, the All · Pick · None control and the pick list below.
 */

export function SkillsSection({ draft, set, options }: GrantSectionProps) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  return (
    <EditorSection
      title={tI18nComplete.raw('text66d0f523a379')}
      description={tI18nComplete.raw('textb27e54100c96')}
      trailing={<ManageButton tab="skills" />}
      lead
      bare
    >
      <GrantSetField
        value={plainGrant(draft.skills)}
        onChange={(v: AgentGrantSetV2) => set('skills', v)}
        options={options}
        emptyLabel={tI18nComplete.raw('text66e36043ff7c')}
      />
    </EditorSection>
  );
}

export function ConnectorsSection({ draft, set, options }: GrantSectionProps) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  return (
    <EditorSection
      title={tI18nComplete.raw('textc3d2e79ebdd0')}
      description={tI18nComplete.raw('text00f5aae9f9d3')}
      trailing={<ManageButton tab="connectors" />}
      lead
      bare
    >
      <div className="space-y-3">
        <GrantSetField
          value={draft.connectors}
          onChange={(v: AgentGrantSetV2) => {
            set('connectors', v);
            const pruned = pruneRequiredConnectors(draft.connectors_required, v);
            if (pruned?.length !== draft.connectors_required?.length) {
              set('connectors_required', pruned);
            }
          }}
          options={options}
          emptyLabel={tI18nComplete.raw('text389fb5217392')}
          rowAccessory={(id, isSelected) =>
            isSelected ? (
              <RequiredConnectorToggle
                active={draft.connectors_required?.includes(id) === true}
                onToggle={() => {
                  const current = draft.connectors_required ?? [];
                  const next = current.includes(id)
                    ? current.filter((a) => a !== id)
                    : [...current, id];
                  set('connectors_required', next.length ? next : undefined);
                }}
              />
            ) : null
          }
        />
        {draft.connectors === 'all' && draft.connectors_required?.length ? (
          <p className="text-muted-foreground text-xs">
            {tI18nComplete.raw('textf39fe0fefce2')}{' '}
            <span className="font-mono">{draft.connectors_required.join(', ')}</span>
            {tI18nComplete.raw('text954401fb96d1')}
          </p>
        ) : null}
      </div>
    </EditorSection>
  );
}

export function SecretsSection({ draft, set, options }: GrantSectionProps) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  return (
    <EditorSection
      title={tI18nComplete.raw('textd8707d411d99')}
      description={tI18nComplete.raw('text7f619d9e30a8')}
      trailing={<ManageButton tab="secrets" />}
      lead
      bare
    >
      <GrantSetField
        value={draft.secrets}
        onChange={(v: AgentGrantSetV2) => set('secrets', v)}
        options={options}
        emptyLabel={tI18nComplete.raw('text82a37b8c2266')}
      />
    </EditorSection>
  );
}

/**
 * A grant over a project registry: the registered commands it may run, the
 * registered extensions a session of it loads. One card, the same All · Pick · None
 * control as Skills.
 */
export function RegistryGrantSection({
  grant,
  draft,
  set,
  options,
  lead = true,
}: GrantSectionProps & {
  grant: 'commands' | 'extensions';
  /** False: a later section of a pane (Commands under Skills), with the quieter heading. */
  lead?: boolean;
}) {
  const t = useI18nTranslations('agents.grants');
  return (
    <EditorSection
      title={t(`${grant}.title`)}
      description={t(`${grant}.description`)}
      lead={lead}
      bare
    >
      <GrantSetField
        value={plainGrant(draft[grant])}
        onChange={(v: AgentGrantSetV2) => set(grant, v)}
        options={options}
        emptyLabel={t(`${grant}.empty`)}
      />
    </EditorSection>
  );
}

/** Kortix permissions (`kortix_permissions` in kortix.yaml): which project
 *  operations the agent may perform, through any surface. A block read from a
 *  pre-rename server may still carry `kortix_cli`; an edit writes the canonical
 *  key and drops the alias so the two can never disagree. */
export function ProjectActionsSection({ draft, set }: Omit<GrantSectionProps, 'options'>) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const permissions = draft.kortix_permissions ?? draft.kortix_cli;
  return (
    <EditorSection
      title={tI18nComplete.raw('text8f12a6e05e6d')}
      description={tI18nComplete.raw('text15365eb45e29')}
      lead
      bare
    >
      <KortixPermissionsField
        value={permissions}
        onChange={(v: AgentGrantSetV2) => {
          set('kortix_cli', undefined);
          set('kortix_permissions', v);
        }}
      />
    </EditorSection>
  );
}

/** One line for an environment's network: what a session can reach. */
function networkSummary(
  network: WorkspaceEnvironment['network'] | null,
  tTabs: ReturnType<typeof useI18nTranslations>,
): string {
  if (!network || network.mode === 'open') return tTabs('networkOpen');
  if (network.mode === 'deny') return tTabs('networkExcept', { ranges: (network.deny ?? []).join(', ') });
  const allow = network.allow ?? [];
  if (allow.length === 0) return tTabs('networkNone');
  const shown = allow.length > 4 ? `${allow.slice(0, 4).join(', ')} +${allow.length - 4}` : allow.join(', ');
  return tTabs('networkOnly', { hosts: shown });
}

/** The Kortix image: what `environment: default`, and an agent with no environment and no `default_environment`, runs in. */
const KORTIX_IMAGE = 'default';

export interface EnvironmentRowsProps {
  draft: AgentConfigBlock;
  set: SetKortix;
  /** The `environments` kortix.yaml declares. */
  environments: WorkspaceEnvironment[];
  /** kortix.yaml `default_environment`, or null (the Kortix image). */
  defaultEnvironment: string | null;
}

export function WorkspaceSection(props: EnvironmentRowsProps) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  return (
    <EditorSection
      title={tI18nComplete.raw('text87bb59ba2f92')}
      description={tI18nComplete.raw('text76a5e5a39b4a')}
      lead
    >
      <EnvironmentRows {...props} />
    </EditorSection>
  );
}

/**
 * The agent's sandbox environment (`environment`) and that environment's
 * network, as two rows. The Workspace section holds them; the simple editor
 * (`kortix_v2_ux` on) puts them in General's Properties.
 */
export function EnvironmentRows({ draft, set, environments, defaultEnvironment }: EnvironmentRowsProps) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tTabs = useI18nTranslations('agentEditor.tabs');
  // The one agent editor (`kortix_v2_ux` on) names no config file.
  const flush = useEditorSectionStyle() === 'flush';
  const chosen = draft.environment ?? null;
  const pinned = chosen && chosen !== KORTIX_IMAGE ? environments.find((e) => e.name === chosen) : undefined;
  const projectDefault = defaultEnvironment ? environments.find((e) => e.name === defaultEnvironment) : undefined;
  // A name kortix.yaml no longer declares still shows as itself, so a stale
  // value never snaps to "Workspace default" and rewrites the manifest on save.
  const stale = chosen && chosen !== KORTIX_IMAGE && !pinned ? chosen : null;
  // What the agent's sessions run in now: the pin, else the workspace default.
  const effective = chosen === KORTIX_IMAGE ? null : (pinned ?? (chosen ? undefined : projectDefault));
  const label = (env: WorkspaceEnvironment | undefined) => env?.display_name ?? tTabs('environmentKortixImage');
  const help = chosen
    ? stale
      ? tTabs('environmentStale')
      : tI18nComplete.raw('text0703d9121fd7')
    : projectDefault
      ? tI18nComplete('textfccaa4c0a0be', { value0: projectDefault.display_name })
      : tI18nComplete.raw('text64f405e80a8d');
  const pick = (value: string | null) => {
    set('sandbox', undefined);
    set('environment', value ?? undefined);
  };
  return (
    <>
      {/* A link to the old Workspace row (`?tab=workspace`) scrolls here. */}
      <SettingRow label={tI18nComplete.raw('text9e471951a1b4')} help={help} focus="workspace">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              aria-label={tI18nComplete.raw('text9e471951a1b4')}
              className="w-full justify-between gap-2 font-normal"
            >
              <span className="flex min-w-0 items-center gap-2">
                <CubeIcon className="text-muted-foreground size-3.5 shrink-0" />
                <span className={cn('truncate', stale && 'text-kortix-orange font-mono')}>
                  {stale ?? (chosen === KORTIX_IMAGE ? label(undefined) : pinned ? label(pinned) : tI18nComplete.raw('texte8cb80e5c5cb'))}
                </span>
              </span>
              <CaretDownIcon className="text-muted-foreground size-3.5 shrink-0" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-80">
            <DropdownMenuLabel>{tI18nComplete.raw('text9e471951a1b4')}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <EnvironmentItem
              title={tI18nComplete.raw('texte8cb80e5c5cb')}
              subtitle={tI18nComplete.raw('textb23625948eee')}
              detail={projectDefault ? label(projectDefault) : label(undefined)}
              selected={chosen === null}
              onSelect={() => pick(null)}
            />
            <DropdownMenuSeparator />
            <EnvironmentItem
              title={tTabs('environmentKortixImage')}
              subtitle={tTabs('environmentKortixImageHelp')}
              selected={chosen === KORTIX_IMAGE}
              onSelect={() => pick(KORTIX_IMAGE)}
            />
            {environments.map((env) => (
              <EnvironmentItem
                key={env.name}
                title={env.display_name}
                subtitle={`${env.display_name !== env.name ? `${env.name} · ` : ''}${env.builds_image ? tTabs('environmentOwnImage') : tTabs('environmentKortixImage')}`}
                detail={networkSummary(env.network, tTabs)}
                selected={chosen === env.name}
                onSelect={() => pick(env.name)}
              />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </SettingRow>

      {/* The environment's `network` (kortix.yaml). The provider enforces it; it reads, never edits, here. */}
      <SettingRow label={tTabs('network')} help={flush ? undefined : tTabs('networkHelp', { name: effective?.name ?? '<name>' })}>
        <span className="text-muted-foreground text-sm text-pretty sm:text-right">
          {networkSummary(effective === undefined ? null : (effective?.network ?? null), tTabs)}
        </span>
      </SettingRow>
    </>
  );
}

function EnvironmentItem({
  title,
  subtitle,
  detail,
  selected,
  onSelect,
}: {
  title: string;
  subtitle: string;
  detail?: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  return (
    <DropdownMenuItem className="items-start" onSelect={onSelect}>
      <CubeIcon className="text-muted-foreground mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">{title}</span>
          {selected && (
            <Badge variant="outline" size="xs">
              {tI18nComplete.raw('textd7cbbb688b2e')}
            </Badge>
          )}
        </div>
        <div className="text-muted-foreground truncate text-xs">{subtitle}</div>
        {detail ? <div className="text-muted-foreground mt-0.5 text-xs">{detail}</div> : null}
      </div>
    </DropdownMenuItem>
  );
}
