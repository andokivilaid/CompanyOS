'use client';

/**
 * Skills, Tools and Extensions: ONE component each, in two modes (Marko,
 * 2026-10-27: "no double components, one component with either mode,
 * agent-based or project-wide").
 *
 *  - **Project** (Project admin): the project's catalog. The project's own
 *    items first, then what Kortix ships in a quiet fold. Skills adds New,
 *    each skill's files, and Remove.
 *  - **Agent** (the agent page's Access tab): the same list, plus the
 *    All · Specific · None row and one switch per row writing the agent's
 *    grant (`skills`, `tools`, `extensions`) into the page's draft. One item
 *    off under All is `{ exclude: [id] }`, never an expanded list.
 *
 * The catalog is the project's (`GET /projects/:id/capabilities`): the same
 * list in both modes, so the two can never disagree.
 */

import {
  type AgentCapabilityGrant,
  type ProjectCapabilities,
  capabilityGranted,
  getProjectDetail,
  setCapabilityGranted,
} from '@kortix/sdk';
import { contract, qk, useProjectAccountId } from '@kortix/sdk/react';
import { MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useCallback, useDeferredValue, useMemo, useState } from 'react';

import { useTranslations as useI18nTranslations } from '../../i18n';
import { useProjectCapabilities } from '../../internal/hooks/projects/use-agent-config';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { adminPath } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../primitives/input-group';
import { SettingsListSkeleton, SkeletonSwitch } from './settings-list-skeleton';
import { UiLink as Link } from '../../providers/ui-provider';
import { cn } from '../../internal/lib/utils';
import { BuiltinSkillModal } from '../skills/builtin-skill-modal';
import { CatalogCard } from './catalog/catalog-card';
import { CatalogGridSkeleton } from './catalog/catalog-grid';
import { useLoadReveal } from './capability-skeleton';
import { GRID_CLASSNAME } from './catalog/catalog-grid-tokens';
import { AccessGroup, type AccessItem, AccessList, BuiltinGroup } from './access-list';
import type { AgentDraft } from '../sections/view/agent-editor';
import { EditorList } from '../sections/view/agent-editor-primitives';
import { NewSkillModal } from '../skills/new-skill-modal';
import { newConfigPrompt, useConfigureThread } from '../use-configure-thread';
import { type AgentGrant, type GrantMode, GrantModeTabs } from './agent-resource-scope';
import { CapabilityPageShell, useCapabilityShellEmbed } from './capability-page-shell';
import { detailSelection } from './detail-selection';
import { EntityDetailModal } from './entity/entity-modal';
import { NewEntityMenu } from './new-entity-menu';
import { type ToolRule, toolRule } from './tool-rules';

export type CapabilityView = 'skills' | 'tools' | 'extensions';

/** What an omitted grant means: every tool, no v3 skill or extension. */
const OMITTED: Record<CapabilityView, 'all' | 'none'> = { tools: 'all', skills: 'none', extensions: 'none' };

/** Built-in tools in the order an agent reaches for them. */
const BUILTIN_TOOL_GROUPS = ['workspace', 'interaction', 'kortix'] as const;

/** Agent mode: whose grant the switches write, and the page's draft that holds it. */
export interface CapabilityAgent {
  name: string;
  editor: AgentDraft;
}

/**
 * The All · Specific · None select over a capability grant. `{ exclude }`
 * reads as All. Specific keeps every id that is on now, so a built-in row
 * that was on stays on.
 */
export function capabilityModeGrant(
  value: AgentCapabilityGrant | undefined,
  ids: readonly string[],
  omitted: 'all' | 'none',
  onChange: (next: AgentCapabilityGrant) => void,
): AgentGrant {
  const current = value ?? omitted;
  const mode: GrantMode = Array.isArray(current) ? (current.length > 0 ? 'specific' : 'none') : current === 'none' ? 'none' : 'all';
  return {
    value: Array.isArray(current) || typeof current === 'string' ? current : 'all',
    mode,
    isGranted: (id) => capabilityGranted(value, id, omitted),
    toggle: (id) => onChange(setCapabilityGranted(value, id, !capabilityGranted(value, id, omitted), omitted)),
    setMode: (next) => {
      if (next === 'all') return onChange('all');
      if (next === 'none') return onChange('none');
      const on = ids.filter((id) => capabilityGranted(value, id, omitted));
      onChange(on.length > 0 ? on : 'none');
    },
  };
}

/** One row per catalog item, in the order the view draws them: the project's, then Kortix's. */
function catalogRows(
  view: CapabilityView,
  catalog: ProjectCapabilities,
  t: ReturnType<typeof useI18nTranslations>,
  agentMode: boolean,
): { project: AccessItem[]; builtin: AccessItem[]; ids: string[] } {
  if (view === 'skills') {
    const item = (skill: ProjectCapabilities['skills'][number]): AccessItem => ({ id: skill.id, description: skill.description, disabled: !skill.available });
    return {
      project: catalog.skills.filter((s) => s.group === 'project').map(item),
      builtin: catalog.skills.filter((s) => s.group === 'builtin').map(item),
      // Specific names only skills a session can load: a flagged skill whose flag is off is not one.
      ids: catalog.skills.filter((s) => s.available).map((s) => s.id),
    };
  }
  if (view === 'tools') {
    const item = (tool: ProjectCapabilities['tools'][number]): AccessItem => ({
      id: tool.id,
      description:
        tool.group === 'project'
          ? t('projectTool', { path: tool.source ?? '' })
          : tool.source
            ? `${tool.description ?? ''} ${t('replacedBy', { path: tool.source })}`
            : tool.description,
    });
    return {
      project: catalog.tools.filter((tool) => tool.group === 'project').map(item),
      builtin: BUILTIN_TOOL_GROUPS.flatMap((group) => catalog.tools.filter((tool) => tool.group === group).map(item)),
      ids: catalog.tools.map((tool) => tool.id),
    };
  }
  const item = (ext: ProjectCapabilities['extensions'][number]): AccessItem => ({
    id: ext.id,
    // "Follows the agent tool switch" only where that switch is on screen. The context record's
    // switch is its own row (the agent's `context` setting), so it follows nothing.
    description:
      ext.controlled_by && ext.controlled_by !== 'context' && agentMode ? `${ext.description ?? ''} ${t('followsTool', { tool: ext.controlled_by })}` : ext.description,
    status: ext.required ? <span className="text-muted-foreground text-xs">{t('alwaysOn')}</span> : undefined,
  });
  // A required platform extension (permission rules on script calls, the show
  // tool's part, the turn's date) is plumbing, not a choice: it is not listed.
  return {
    project: catalog.extensions.filter((ext) => ext.group === 'project').map(item),
    builtin: catalog.extensions.filter((ext) => ext.group === 'platform' && !ext.required).map(item),
    ids: catalog.extensions.filter((ext) => ext.group === 'project').map((ext) => ext.id),
  };
}

/**
 * Agent mode: give each row its switch. A tool switch carries its aliases,
 * and codemode also clears `codemode: off`. A platform extension follows its
 * tool's switch; a required one has none.
 */
function withSwitches(
  view: CapabilityView,
  rows: AccessItem[],
  toolsById: ReadonlyMap<string, ProjectCapabilities['tools'][number]>,
  extensionsById: ReadonlyMap<string, ProjectCapabilities['extensions'][number]>,
  editor: AgentDraft,
): AccessItem[] {
  const toolSwitch = (id: string, aliases: string[]): Pick<AccessItem, 'checked' | 'onCheckedChange'> => {
    const value = editor.draft.tools;
    const codemodeOff = id === 'codemode' && editor.draft.codemode === 'off';
    return {
      checked: !codemodeOff && capabilityGranted(value, id, OMITTED.tools),
      onCheckedChange: (on) => {
        editor.set('tools', setCapabilityGranted(value, [id, ...aliases], on, OMITTED.tools));
        if (on && codemodeOff) editor.set('codemode', undefined);
      },
    };
  };
  return rows.map((row) => {
    if (view === 'tools') {
      const tool = toolsById.get(row.id);
      return { ...row, ...toolSwitch(row.id, tool?.aliases ?? []) };
    }
    if (view === 'extensions') {
      const ext = extensionsById.get(row.id);
      if (!ext || ext.required) return row;
      // The context record is the agent's `context` field: on is the default (`record`), off is `summary`.
      if (ext.group === 'platform' && ext.controlled_by === 'context') {
        return { ...row, checked: editor.draft.context !== 'summary', onCheckedChange: (on) => editor.set('context', on ? 'record' : 'summary') };
      }
      if (ext.group === 'platform') {
        const tool = ext.controlled_by ? toolsById.get(ext.controlled_by) : undefined;
        return tool ? { ...row, ...toolSwitch(tool.id, tool.aliases) } : row;
      }
    }
    const key = view === 'skills' ? 'skills' : 'extensions';
    const value = editor.draft[key];
    return {
      ...row,
      checked: !row.disabled && capabilityGranted(value, row.id, OMITTED[view]),
      onCheckedChange: (on) => editor.set(key, setCapabilityGranted(value, row.id, on, OMITTED[view])),
    };
  });
}

const VIEW_COPY: Record<CapabilityView, { titleKey: string; access: string }> = {
  skills: { titleKey: 'skillsTitle', access: 'skillsAccess' },
  tools: { titleKey: 'toolsTitle', access: 'toolsAccess' },
  extensions: { titleKey: 'extensionsTitle', access: 'extensionsAccess' },
};

/** Skills, Tools or Extensions, project-wide or for one agent. */
export function CapabilityLibrary({
  projectId,
  view,
  agent,
  footer,
}: {
  projectId: string;
  view: CapabilityView;
  /** Absent: the project's catalog (Project admin). Present: this agent's grant over it. */
  agent?: CapabilityAgent;
  /** Below the list: Tools' approval rules on an agent's page. */
  footer?: ReactNode;
}) {
  const t = useI18nTranslations('agentCapabilities');
  const tTabs = useI18nTranslations('agentEditor.tabs');
  const embed = useCapabilityShellEmbed();
  const query = useProjectCapabilities(projectId);
  const reveal = useLoadReveal(query.isLoading);
  const catalog = query.data;
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  // A built-in skill's card opens it here (it is not a file in the project).
  const [builtinSkill, setBuiltinSkill] = useState<string | null>(null);
  const skills = useSkillManagement(projectId, view === 'skills');

  const { toolsById, extensionsById } = useMemo(() => {
    const tools = new Map<string, ProjectCapabilities['tools'][number]>();
    const extensions = new Map<string, ProjectCapabilities['extensions'][number]>();
    if (catalog) {
      for (const tool of catalog.tools) tools.set(tool.id, tool);
      for (const ext of catalog.extensions) extensions.set(ext.id, ext);
    }
    return { toolsById: tools, extensionsById: extensions };
  }, [catalog]);

  const rows = useMemo(() => (catalog ? catalogRows(view, catalog, t, !!agent) : null), [catalog, view, t, agent]);
  const openSkill = skills.open;
  const { project: filteredProject, builtin: filteredBuiltin } = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    const match = (row: AccessItem) =>
      !q || row.id.toLowerCase().includes(q) || String(row.description ?? '').toLowerCase().includes(q);
    let nextProject = rows?.project.filter(match) ?? [];
    let nextBuiltin = rows?.builtin.filter(match) ?? [];
    if (view === 'skills') {
      // A flagged built-in skill whose flag is off says so, with the way to turn it on.
      nextBuiltin = nextBuiltin.map((row) =>
        row.disabled
          ? {
              ...row,
              description: (
                <>
                  {t('flagOff')}{' '}
                  <Link href={adminPath(projectId, 'feature-flags')} className="text-foreground underline underline-offset-2">
                    {t('flagSettings')}
                  </Link>
                </>
              ),
            }
          : row,
      );
      nextProject = nextProject.map((row) => ({ ...row, onOpen: openSkill(row.id) }));
    }
    return { project: nextProject, builtin: nextBuiltin };
  }, [rows, deferredSearch, view, t, projectId, openSkill]);

  const agentEditor = agent?.editor;
  const { project, builtin } = useMemo(() => {
    if (!agentEditor || !catalog) return { project: filteredProject, builtin: filteredBuiltin };
    // An agent's list names each item in the body font. Skills show the name only:
    // their routing text is written for the model, not for the person switching
    // them. A skill whose flag is off keeps the line that says so.
    const agentRow = (row: AccessItem): AccessItem => ({
      ...row,
      title: row.title ?? row.id,
      description: view === 'skills' && !row.disabled ? undefined : row.description,
    });
    return {
      project: withSwitches(view, filteredProject, toolsById, extensionsById, agentEditor).map(agentRow),
      builtin: withSwitches(view, filteredBuiltin, toolsById, extensionsById, agentEditor).map(agentRow),
    };
  }, [agentEditor, catalog, view, filteredProject, filteredBuiltin, toolsById, extensionsById]);

  const grant =
    // The mode is the draft's, so its tabs show at once; a change waits for the names it may write.
    agent && (view !== 'extensions' || (rows?.project.length ?? 0) > 0)
      ? capabilityModeGrant(
          agent.editor.draft[view],
          rows?.ids ?? [],
          OMITTED[view],
          (next) => (rows ? agent.editor.set(view, next) : undefined),
        )
      : null;

  const empty = view === 'skills' ? t('emptyProjectSkills') : view === 'tools' ? t('emptyProjectTools') : t('emptyProjectExtensions');
  // The agent page's rail layout: one card of every row, the project's first;
  // each tool carries its approval rule, an off one a dash.
  const railCard = !!agent && !!embed?.titled;
  const ruleLabel = (rule: ToolRule | undefined) =>
    rule === 'allow' ? tTabs('ruleAllow') : rule === 'ask' ? tTabs('ruleAsk') : rule === 'deny' ? tTabs('ruleDeny') : rule === 'custom' ? tTabs('ruleCustom') : '';
  const cardRows = railCard
    ? [...project, ...builtin].map((row) =>
        view === 'tools' && agent
          ? { ...row, control: row.checked ? ruleLabel(toolRule(agent.editor.oc.tool_permissions, row.id)) : '—' }
          : row,
      )
    : [];
  // The agent's own view: the project's items, then Kortix's, folded.
  const agentSections = (
    <>
      <AccessGroup title={t('groups.project')} items={project} empty={search ? t('noMatch') : empty} />
      <BuiltinGroup items={builtin} defaultOpen={project.length === 0 || !!search.trim()} />
    </>
  );

  // Project admin: one card grid in all three views (Jay, 2026-11-03). The
  // project's own items lead under "Project"; Kortix's built-ins follow under
  // their own headings (Tools' under the API's real groups). No filter: the
  // headings already split the two.
  const cardGrid = (key: string, title: string, items: AccessItem[], openBuiltin: boolean) => (
    <section key={key} className="space-y-3">
      <h3 className="text-foreground text-sm font-medium">{title}</h3>
      <div className={GRID_CLASSNAME}>
        {items.map((row) => (
          <CatalogCard
            key={row.id}
            title={row.title ?? row.id}
            description={row.disabled && openBuiltin ? t('flagOff') : typeof row.description === 'string' ? row.description : undefined}
            badges={row.status}
            className={cn(row.disabled && 'opacity-60')}
            onClick={openBuiltin && view === 'skills' ? () => setBuiltinSkill(row.id) : row.onOpen}
          />
        ))}
      </div>
    </section>
  );
  const builtinGroups = useMemo(() => {
    if (view !== 'tools') return [{ group: 'kortix', items: builtin }];
    const byGroup = new Map<string, AccessItem[]>();
    for (const group of BUILTIN_TOOL_GROUPS) byGroup.set(group, []);
    for (const row of builtin) {
      const group = toolsById.get(row.id)?.group;
      if (group) byGroup.get(group)?.push(row);
    }
    return BUILTIN_TOOL_GROUPS.map((group) => ({
      group: group as string,
      items: byGroup.get(group) ?? [],
    }));
  }, [view, builtin, toolsById]);
  const shownProject = project;
  const shownBuiltin = builtinGroups.filter((g) => g.items.length > 0);
  const projectSections: ReactNode = (
    <>
      {shownProject.length > 0 ? cardGrid('project', t('groups.project'), shownProject, false) : null}
      {shownBuiltin.map((g) => cardGrid(g.group, t(`groups.${g.group}`), g.items, true))}
      {shownProject.length === 0 && shownBuiltin.length === 0 ? (
        <p className="text-muted-foreground text-sm text-pretty">{search ? t('noMatch') : empty}</p>
      ) : null}
    </>
  );

  const body = catalog && railCard ? (
    <div className={reveal} data-testid={`capability-library-${view}`} data-grant={JSON.stringify(agent?.editor.draft[view] ?? null)}>
      {cardRows.length > 0 ? (
        <AccessList items={cardRows} />
      ) : (
        <p className="text-muted-foreground text-sm text-pretty">{search ? t('noMatch') : empty}</p>
      )}
    </div>
  ) : catalog ? (
    <div className={cn('space-y-6', !agent && reveal)} data-testid={`capability-library-${view}`} data-grant={agent ? JSON.stringify(agent.editor.draft[view] ?? null) : undefined}>
      {agent ? agentSections : projectSections}
    </div>
  ) : query.isError ? (
    <ErrorState
      size="sm"
      // Workspace Skills names its own list; an agent's page loads all three at once.
      title={!agent && view === 'skills' ? t('skillsLoadError') : t('loadError')}
      action={
        <Button variant="outline" onClick={() => void query.refetch()}>
          {t('retry')}
        </Button>
      }
    />
  ) : !agent ? (
    // Project admin loads into the same card grid it renders.
    <CatalogGridSkeleton count={6} />
  ) : (
    <SettingsListSkeleton rows={view === 'extensions' ? 6 : 12} dense line={view !== 'skills'} control={<SkeletonSwitch />} />
  );

  return (
    <CapabilityPageShell
      title={t(VIEW_COPY[view].titleKey)}
      description={agent ? t(`${view}Description`) : t(`${view}ProjectDescription`)}
      action={skills.createButton}
      search={
        <InputGroupSearch>
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput
            placeholder={t(`${view}Search`)}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {search ? <InputGroupSearchClear onClick={() => setSearch('')} /> : null}
        </InputGroupSearch>
      }
      filters={
        agent ? (
          grant ? <GrantModeTabs grant={grant} label={t(VIEW_COPY[view].access)} agentName={agent.name} /> : undefined
        ) : undefined
      }
    >
      {body}
      {footer}
      {skills.modals}
      {view === 'skills' && !agent ? (
        <BuiltinSkillModal
          projectId={projectId}
          name={builtinSkill}
          description={(() => {
            const d = rows?.builtin.find((row) => row.id === builtinSkill)?.description;
            return typeof d === 'string' ? d : null;
          })()}
          onOpenChange={(open) => !open && setBuiltinSkill(null)}
        />
      ) : null}
    </CapabilityPageShell>
  );
}

const noopOpenSkill = () => undefined;

/** Skills' own controls, in both modes: New (chat or form), each skill's files, Remove. */
export function useSkillManagement(projectId: string, on: boolean) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const accountId = useProjectAccountId(projectId);
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SKILL_WRITE, { accountId }).allowed === true;
  const configure = useConfigureThread(projectId);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const open = useCallback((name: string) => () => setSelectedName(name), []);
  const detailQuery = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    enabled: on,
    ...contract('config'),
  });
  const skills = detailQuery.data?.config.skills ?? [];
  const detail = detailSelection({
    selection: selectedName,
    record: skills.find((skill) => skill.name === selectedName),
    isSuccess: detailQuery.isSuccess,
  });
  // The config came back without this skill: it really was removed or renamed.
  if (detail.isMissing) setSelectedName(null);
  if (!on) return { createButton: undefined, modals: null, open: noopOpenSkill };
  return {
    open,
    createButton: canWrite ? (
      <NewEntityMenu
        label={tI18nComplete('text18fdd549b2ed')}
        pending={configure.pending}
        onChat={() => configure.compose(newConfigPrompt('skill'))}
        manual={{
          label: tI18nComplete.raw('texta38668224f1a'),
          description: tI18nComplete.raw('textedac6130dac7'),
          onSelect: () => setFormOpen(true),
        }}
      />
    ) : undefined,
    modals: (
      <>
        {configure.composer}
        <EntityDetailModal
          projectId={projectId}
          entity={detail.record}
          kind="skill"
          removable
          open={detail.open}
          isResolving={detail.isResolving}
          onOpenChange={(next) => {
            if (!next) setSelectedName(null);
          }}
        />
        <NewSkillModal projectId={projectId} open={formOpen} onOpenChange={setFormOpen} />
      </>
    ),
  };
}
