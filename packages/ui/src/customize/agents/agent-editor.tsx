'use client';

/**
 * The one agent editor (flag `kortix_v2_ux`): one component tree, two hosts.
 *
 *  - `page`: the workspace settings agent page (`agent-page.tsx`). The URL
 *    names the row (`?tab=<row>[&view=<focus>]`); a link off the page while
 *    dirty asks first; ⌘S saves.
 *  - `dialog`: the chat's settings dialog (`agent-editor-dialog.tsx`). Local
 *    state names the row; a close while dirty asks first. Triggers and Kortix
 *    Apps render in place (Apps through the host's `AgentAppsView` slot); a
 *    host with no Apps screen links out to the page.
 *
 *   ┌ Agent     ┬ the row, one centered column            ┐
 *   │  General  │                                         │
 *   │  …        │                                         │
 *   │ Access    │                                         │
 *   │ Work      │                                         │
 *   └─────────── [ Unsaved changes · General  Discard  Save ]
 *
 * `kortix_v2_ux` on (`simple`): fifteen rows in three plain groups, Agent,
 * Access and Work (`AGENT_EDITOR_GROUPS_SIMPLE`). In Kortix holds the rules,
 * General holds the environment, Identity holds the
 * chat apps. Off: the five-group
 * nav of nineteen rows (`AGENT_EDITOR_GROUPS`). A row holds what used to be
 * several rail rows, as sections under headings; an old link names one of
 * them and lands on it (`resolveAgentEditorRow`).
 *
 * Who may write what, and through which route (`AgentEditorMode`):
 *  - `config`: `project.agent.write` on an editable project. The Save bar
 *    writes the whole `agents.<name>` block (`PUT /agents/:name/config`).
 *  - `bot`: a Personal agent's owner without that right. The Save bar writes
 *    the fields the Bot API takes (`PATCH /bots/:id`: name, description,
 *    instructions, model, color), then the agent-config read is refreshed.
 *  - `read`: values only.
 * The Bot's own switches (Browser: its capabilities; its folder; sharing) are not kortix.yaml
 * keys: they save at once through the Bot API in every mode.
 */

import { ReviewSettings } from '../../workspace/bots/review-settings';
import {
  type AgentConfigBlock,
  type AgentConfigResponse,
  type Bot,
  type BotUpdateInput,
  connectorRulesHeld,
  getAgentConfig,
  isPrimaryAgent,
  listProjectTriggers,
  modelRefToKey,
  type ProjectConfigSummary,
  readProjectFile,
} from '@kortix/sdk';
import { contract, qk, useBots, useFeatureFlag, useUpdateBot } from '@kortix/sdk/react';
import { isMyKortixAgentName } from '@kortix/shared';
import {
  AppWindowIcon,
  ChatsCircleIcon,
  CpuIcon,
  FileTextIcon,
  GlobeIcon,
  HardDriveIcon,
  IdentificationCardIcon,
  KeyIcon,
  LockSimpleIcon,
  PlugsConnectedIcon,
  ListChecksIcon,
  ShieldIcon,
  SparkleIcon,
  WrenchIcon,
  PuzzlePieceIcon,
  TerminalWindowIcon,
  CubeIcon,
  SlidersHorizontalIcon,
  SquaresFourIcon,
  SunDimIcon,
  TimerIcon,
  UsersIcon,
} from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ComponentType,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { SETTINGS_SIDEBAR_WIDTH_PX } from '../../internal/components/nav-rail';
import { useSaveShortcut } from '../../internal/hooks/use-save-shortcut';
import { useSpacesEnabled } from '../../internal/lib/space-scope';
import { agentConfigQueryKey, useUpdateAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { agentHref, capabilityTabHref } from '../../internal/lib/capability-tab-routes';
import { cn } from '../../internal/lib/utils';
import { Alert, AlertActions, AlertDescription, AlertMedia, AlertTitle } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { uiRoutes } from '../../lib/routes';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { SettingsRow, SettingsRowGroup } from '../../primitives/settings-row';
import { dismissToast, errorToast, progressToast, successToast } from '../../primitives/toast';
import { useHeldWriteToast } from '../../internal/lib/held-write-toast';
import { UiLink as Link, useUiComponents, useUiPathname, useUiRouter, useUiSearchParams, useUiShallowNavigate } from '../../providers/ui-provider';
import { isEqualBotAvatar } from '@kortix/shared/pixel-bot-avatar';
import type { BotAvatar } from '@kortix/shared';
import type { RulesDraftHost } from '../connectors/detail/connector-tools';
import { configEntitySourcePath } from '../sections/component/config-entity-source-path';
import {
  AgentConfigSections,
  registryGrantOptions,
  stableStringify,
  useAgentDraft,
  useAgentEditorOptions,
} from '../sections/view/agent-editor';
import { EnvironmentRows, RegistryGrantSection } from '../sections/view/agent-editor-access-fields';
import { EditorSection, EditorSectionStyleProvider } from '../sections/view/agent-editor-primitives';
import { ToolsSection } from '../sections/view/permission-editor';
import { useAgentGrant } from '../shared/agent-resource-scope';
import { CapabilityShellEmbedProvider } from '../shared/capability-page-shell';
import { LeaveGuardProvider, useUnsavedChangesGuard } from '../shared/leave-guard';
import { toArray } from '../shared/utils';
import { useTriggerControls } from '../triggers/schedule/trigger-controls';
import { editConfigPrompt, useConfigureThread } from '../use-configure-thread';
import { useDeleteAgent } from './use-delete-agent';
import { AgentApprovalRules } from './agent-approval-rules';
import { AgentChannels, useAgentChannelRows } from './agent-channels';
import { AgentModel } from './agent-detail-aside';
import { AgentDrivesSection } from './agent-drives-section';
import { AgentGeneral, draftTitle } from './agent-editor-general';
import {
  grantsAppRead,
  ProjectModelsLink,
  type RenderAgentApps,
  stripFrontmatter,
  useAgentUseCounts,
  useCanManageMembers,
} from './agent-editor-parts';
import { AgentBrowser } from './agent-browser';
import { AgentFolderRows, AgentIdentity, useAvailableCapabilities } from './agent-identity';
import { AgentInstructions, ExtensionsPage, SkillsPage, ToolsPage, SecretsPage, TriggersPage, AgentConnections } from './lazy-agent-panels';
import { AgentKortixView } from './agent-kortix-view';
import { AgentMemory } from './agent-memory';
import { AgentModelView } from './agent-model-view';
import { AgentRoutingSection } from './agent-routing-section';
import { grantCount } from './agent-overview';
import { LeaveDialog, SaveBar, useInPageNavigate } from './agent-page-chrome';
import { AgentPeople } from './agent-people';
import {
  AGENT_EDITOR_GROUPS,
  AGENT_EDITOR_GROUPS_SIMPLE,
  type AgentEditorMode,
  agentEditorRows,
  AGENT_EDITOR_ROWS_SIMPLE,
  type AgentEditorFocus,
  type AgentEditorGroup,
  type AgentEditorLocation,
  type AgentEditorRow,
  agentEditorHref,
  agentMemoryKey,
  changedEditorRows,
  resolveAgentEditorRow,
} from './agent-tabs';

export { agentEditorMode, agentEditorRows, type AgentEditorMode } from './agent-tabs';

type Agent = ProjectConfigSummary['agents'][number];

const conjunctionListFormatters = new Map<string, Intl.ListFormat>();
function getConjunctionListFormat(locale: string): Intl.ListFormat {
  let formatter = conjunctionListFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.ListFormat(locale, { type: 'conjunction' });
    conjunctionListFormatters.set(locale, formatter);
  }
  return formatter;
}

export type AgentEditorHost = 'page' | 'dialog';

const ROW_ICON: Record<AgentEditorRow, ComponentType<{ className?: string }>> = {
  general: SquaresFourIcon,
  instructions: FileTextIcon,
  memory: SunDimIcon,
  model: CpuIcon,
  people: UsersIcon,
  channels: ChatsCircleIcon,
  triggers: TimerIcon,
  connections: PlugsConnectedIcon,
  apps: AppWindowIcon,
  files: HardDriveIcon,
  secrets: KeyIcon,
  identity: IdentificationCardIcon,
  browser: GlobeIcon,
  kortix: ShieldIcon,
  rules: ListChecksIcon,
  skills: SparkleIcon,
  tools: WrenchIcon,
  extensions: PuzzlePieceIcon,
  commands: TerminalWindowIcon,
  workspace: CubeIcon,
};

/** The rows a page that draws only `only` keeps, in nav order. Pure. */
export function onlyRows(only: readonly AgentEditorRow[] | undefined, rows: AgentEditorRow[]): AgentEditorRow[] {
  return only ? rows.filter((row) => only.includes(row)) : rows;
}

/**
 * The Bot API write a `bot`-mode Save sends: the fields it takes that differ
 * from the saved block. Instructions stay out while the prompt file is
 * unreadable (the API answers 409). Pure.
 */
export function botUpdateFromDraft(
  baseline: AgentConfigBlock,
  draft: AgentConfigBlock,
  { instructionsUnavailable = false }: { instructionsUnavailable?: boolean } = {},
): BotUpdateInput {
  const before = baseline.behavior ?? {};
  const after = draft.behavior ?? {};
  const input: BotUpdateInput = {};
  const title = draftTitle(draft)?.trim();
  if (title !== undefined && title !== draftTitle(baseline)?.trim()) input.name = title;
  if ((after.description ?? '').trim() !== (before.description ?? '').trim()) input.description = (after.description ?? '').trim();
  if (!instructionsUnavailable && (after.prompt ?? '') !== (before.prompt ?? '')) input.instructions = after.prompt ?? '';
  if ((after.model ?? null) !== (before.model ?? null)) input.model = after.model ?? null;
  if ((after.color ?? null) !== (before.color ?? null)) input.color = after.color ?? null;
  if (!isEqualBotAvatar(before.avatar, after.avatar)) input.avatar = after.avatar ?? null;
  return input;
}

/** The avatar and the message color of a block: the two picks that save on their own. */
const lookOf = (block: AgentConfigBlock) => stableStringify([block.behavior?.avatar ?? null, block.behavior?.color ?? null]);

/** `block` with the avatar and the message color of `look`. Pure. */
export function withLook(block: AgentConfigBlock, look: { avatar?: BotAvatar; color?: string } | undefined): AgentConfigBlock {
  const behavior = { ...(block.behavior ?? {}) };
  if (look?.avatar) behavior.avatar = look.avatar;
  else delete behavior.avatar;
  if (look?.color) behavior.color = look.color;
  else delete behavior.color;
  if (!block.behavior && Object.keys(behavior).length === 0) return block;
  return { ...block, behavior } as AgentConfigBlock;
}

/**
 * The block the editor starts from when the agent-config read failed: the
 * summary's block, with the fields the Bot read carries. The prompt only when
 * the Bot read it: else the block has none, and a Bot whose prompt file is
 * unreadable keeps Instructions locked (`instructions_unavailable`). Pure.
 */
export function blockWithBotFallback(
  block: AgentConfigBlock,
  bot: Pick<Bot, 'name' | 'description' | 'instructions' | 'instructions_unavailable' | 'model' | 'color' | 'avatar'>,
): AgentConfigBlock {
  const behavior = { ...(block.behavior ?? {}) };
  if (bot.description) behavior.description = bot.description;
  if (bot.model !== undefined) {
    if (bot.model) behavior.model = bot.model;
    else delete behavior.model;
  }
  if (bot.color) behavior.color = bot.color;
  if (bot.avatar) behavior.avatar = bot.avatar;
  if (!bot.instructions_unavailable && bot.instructions) behavior.prompt = bot.instructions;
  return { ...block, title: bot.name, behavior } as AgentConfigBlock;
}

/**
 * The rows whose values come only from the agent-config read, not from the
 * Bot read: they show the read's error while it failed. Pure.
 */
export function configBackedRow(row: AgentEditorRow, bot: Pick<Bot, 'model'> | null): boolean {
  return row === 'kortix' || row === 'rules' || (row === 'model' && bot?.model === undefined);
}

/**
 * Whether the open row hands the rules draft to the Save bar. The rules live
 * in the Rules row (flag `kortix_v2_ux` off) or in the merged In Kortix row
 * (`simple`); only a kortix.yaml writer edits them. Pure.
 */
export function rulesDraftReachesSaveBar({
  mode,
  simple,
  row,
}: {
  mode: AgentEditorMode;
  simple: boolean;
  row: AgentEditorRow;
}): boolean {
  if (mode !== 'config') return false;
  return simple ? row === 'kortix' : row === 'rules';
}

/**
 * The Save bar's changed rows. Flag off: the edited rows in nav order, then
 * Rules last when only its draft changed (as before). `simple`: the rules
 * mark In Kortix, in nav order. Pure.
 */
export function saveBarRows(changed: readonly AgentEditorRow[], rulesDirty: boolean, simple: boolean): AgentEditorRow[] {
  const rulesRow: AgentEditorRow = simple ? 'kortix' : 'rules';
  if (!rulesDirty || changed.includes(rulesRow)) return [...changed];
  if (!simple) return [...changed, rulesRow];
  return AGENT_EDITOR_ROWS_SIMPLE.filter((row) => row === rulesRow || changed.includes(row));
}

/**
 * Instructions are locked in `bot` mode when the Bot cannot read its prompt
 * file, or when the agent-config read failed and the Bot read carries no
 * prompt: an empty field would read as "no instructions". Pure.
 */
export function botInstructionsLocked(
  bot: Pick<Bot, 'instructions' | 'instructions_unavailable'> | null,
  configFailed: boolean,
): boolean {
  if (!bot) return false;
  return bot.instructions_unavailable === true || (configFailed && !bot.instructions);
}

/** The agent-config read failed; `retry` reads it again. */
export interface AgentConfigError {
  retry: () => void;
}

/** A grant's value in a word: All, None, or how many it names. */
function grantWord(value: Parameters<typeof grantCount>[0], t: (key: 'all' | 'none') => string): string {
  const count = grantCount(value);
  if (count === 'all') return t('all');
  return count === 0 ? t('none') : String(count);
}

/** A screen stacked under a heading in a row: no bottom room of its own. The gutter is the room `hang` adds, for the cards that hang. */
const STACKED_EMBED = 'px-0 pt-0 pb-0 sm:px-4 md:px-4';
/** What a failed save says: the server's reason, or a plain line where that names only the file that changed meanwhile. */
function saveErrorText(error: unknown, fallback: string): string {
  const message = (error as Error)?.message;
  return !message || message.includes('changed since it was read') ? fallback : message;
}

/** Picks within this window write once, as the last pick. */
const AVATAR_SAVE_DEBOUNCE_MS = 1000;

export interface AgentEditorProps {
  host: AgentEditorHost;
  projectId: string;
  agent: Agent;
  config: ProjectConfigSummary;
  /** The agent-config read's block (or the block a reader sees). */
  initial: AgentConfigBlock;
  mode: AgentEditorMode;
  /** The agent's Bot read: set for an agent shown in the sidebar. */
  bot: Bot | null;
  /** The agent-config read failed: the editor starts from the Bot read (`blockWithBotFallback`). */
  configError?: AgentConfigError | null;
  /** The host's Kortix Apps screen (page only; the dialog links out). */
  renderApps?: RenderAgentApps;
  /** Page: the header over the nav and the pane, given the draft. */
  header?: (draft: AgentConfigBlock) => ReactNode;
  /** Dialog: the open row. The page reads the URL instead. */
  location?: AgentEditorLocation;
  onLocationChange?: (next: AgentEditorLocation) => void;
  /** Dialog: whether a close would lose an edit. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Dialog: the person deleted this agent. It closes at once, unsaved edits and all. */
  onDelete?: () => void;
  /** Dialog: asks before an embedded screen navigates away from unsaved edits. */
  confirmLeave?: (leave: () => void) => void;
  /**
   * Page: the only rows this page draws (an Agent's section, `agent-sections.ts`).
   * One row draws no nav. Unset: every row the viewer may open.
   */
  only?: readonly AgentEditorRow[];
  /** Page: where a link to a row outside `only` goes. Unset: the workspace agent page. */
  rowHref?: (row: AgentEditorRow, focus?: AgentEditorFocus) => string | null;
}

export function AgentEditor({
  host,
  projectId,
  agent,
  config,
  initial,
  mode,
  bot,
  configError = null,
  renderApps,
  header,
  location: dialogLocation,
  onLocationChange,
  onDirtyChange,
  onDelete,
  confirmLeave,
  only,
  rowHref,
}: AgentEditorProps) {
  const t = useTranslations('agentSettings');
  const tMeta = useTranslations('agentSettings.meta');
  const tTabs = useTranslations('agentEditor.tabs');
  const tCommon = useTranslations('common');
  const tCapabilities = useTranslations('agentCapabilities');
  const heldToast = useHeldWriteToast();
  const locale = useLocale();
  const queryClient = useQueryClient();
  const pathname = useUiPathname();
  const params = useUiSearchParams();
  const shallow = useUiShallowNavigate();
  const router = useUiRouter();
  // Read once: the caller keys the editor on the agent.
  const options = useAgentEditorOptions(projectId);
  const updateConfig = useUpdateAgentConfig(projectId, agent.name);
  const updateBot = useUpdateBot(projectId);
  const configure = useConfigureThread(projectId);
  const deleteAgent = useDeleteAgent(projectId);
  const [deleting, setDeleting] = useState(false);
  const drivesOn = useFeatureFlag(projectId, 'drives').enabled;
  const spacesOn = useSpacesEnabled(projectId);
  const programAgentsOn = useFeatureFlag(projectId, 'program_agents').enabled;
  // Agents (`kortix_v2_ux`): the simple nav and panes. Off: the five-group editor, unchanged.
  const simple = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  // My Kortix, when the workspace has it, takes over from a deleted default agent.
  const roster = useBots(simple ? projectId : null);
  const editor = useAgentDraft(configError && bot ? blockWithBotFallback(initial, bot) : initial, { clearsLastBehaviorKey: simple });
  const capabilities = useAvailableCapabilities(projectId);
  const canManageMembers = useCanManageMembers(projectId);
  const counts = useAgentUseCounts(projectId, agent.name, config);
  // Read with the editor, so the Triggers section opens with its rows in place.
  useQuery({ queryKey: qk.project.triggers(projectId), queryFn: () => listProjectTriggers(projectId), ...contract('config') });
  useTriggerControls(projectId);
  const channels = useAgentChannelRows(projectId, agent.name);
  const builtin = !!bot?.builtin || isMyKortixAgentName(agent.name);
  const isBot = !!bot;
  const writes = mode !== 'read';
  const { draft, set } = editor;

  const registryOptions = useMemo(
    () => registryGrantOptions({ manifest_raw: config.manifest_raw, agents: toArray(config.agents) }, agent.name),
    [config.manifest_raw, config.agents, agent.name],
  );
  const hasCommands = registryOptions.commands.length > 0;
  const memoryKey = agentMemoryKey(bot);
  // A memory page open for editing holds text of its own: it is no part of the Save bar, only of what a close would lose.
  const [memoryDraft, setMemoryDraft] = useState(false);
  const [pendingRow, setPendingRow] = useState<AgentEditorLocation | null>(null);

  const rows = useMemo(
    () =>
      onlyRows(only, agentEditorRows({
        mode,
        isBot,
        builtin,
        drivesOn,
        capabilities: capabilities.loading || capabilities.available.length > 0,
        memory: memoryKey !== null,
        // The dialog links out to the page's Apps screen.
        appsScreen: host === 'dialog' || renderApps !== undefined,
        simple,
        hasCommands,
      })),
    [mode, isBot, builtin, drivesOn, capabilities.loading, capabilities.available.length, memoryKey, host, renderApps, simple, hasCommands, only],
  );
  const location =
    host === 'page'
      ? resolveAgentEditorRow({ tab: params.get('tab'), view: params.get('view'), section: params.get('section') }, rows, { simple })
      : resolveAgentEditorRow({ tab: dialogLocation?.row ?? null, view: dialogLocation?.focus ?? null, section: null }, rows, { simple });
  const pageHref = agentHref(projectId, agent.name);
  // A row this page draws changes the query; any other row is the host's page for it.
  const hrefFor = useCallback(
    (row: AgentEditorRow, focus?: AgentEditorFocus): string => {
      if (rows.includes(row)) return agentEditorHref(host === 'page' ? pathname : pageHref, row, focus);
      return rowHref?.(row, focus) ?? agentEditorHref(pageHref, row, focus);
    },
    [rows, host, pathname, pageHref, rowHref],
  );
  // The page's leave guard (set below, once `dirty` is known): a row outside
  // `only` is another page, so unsaved edits ask first.
  const confirmLeaveRef = useRef<((leave: () => void) => void) | null>(null);
  const go = useCallback(
    (row: AgentEditorRow, focus?: AgentEditorFocus) => {
      if (host === 'page') {
        if (rows.includes(row)) shallow(agentEditorHref(pathname, row, focus));
        else {
          const leave = () => router.push(hrefFor(row, focus));
          if (confirmLeaveRef.current) confirmLeaveRef.current(leave);
          else leave();
        }
      } else if (memoryDraft) setPendingRow({ row, focus });
      else onLocationChange?.({ row, focus });
    },
    [host, memoryDraft, rows, shallow, pathname, router, hrefFor, onLocationChange],
  );

  // ── The name and the instructions ──────────────────────────────────────
  const name = draftTitle(draft)?.trim() || agentDisplayName(agent.name, agent.title);
  const sourcePath = draft.file ?? configEntitySourcePath(agent.path);
  // A reader's block may not carry the prompt: read the agent's source file.
  const fileQuery = useQuery({
    queryKey: ['entity-file-content', projectId, sourcePath],
    queryFn: () => readProjectFile(projectId, sourcePath),
    staleTime: 30_000,
    enabled: !writes && !builtin && draft.behavior?.prompt === undefined,
  });
  const prompt = writes
    ? (editor.oc.prompt ?? '')
    : (draft.behavior?.prompt ?? (fileQuery.data ? stripFrontmatter(fileQuery.data.content) : fileQuery.isError ? '' : null));
  const instructionsLocked = mode === 'bot' && botInstructionsLocked(bot, configError !== null);

  // ── Grants and the Kortix rules draft (config only) ────────────────────
  const secretsGrant = useAgentGrant(draft.secrets, (v) => set('secrets', v));
  const appsGrant = useAgentGrant(draft.apps, (v) => set('apps', v));
  // Apps in place: the page's renderer, else the host's slot (the chat's settings dialog).
  const { AgentAppsView } = useUiComponents();
  const appsView: RenderAgentApps | undefined =
    renderApps ?? (AgentAppsView ? (args) => <AgentAppsView projectId={projectId} {...args} /> : undefined);
  const skillsOptions = toArray(config.skills).map((skill) => ({
    id: skill.name,
    label: skill.name,
    description: skill.description ?? undefined,
  }));
  // The Connectors section saves at once; a change that also edits kortix.yaml
  // (a connector removed) becomes this draft's baseline.
  const onConnectionsSaved = useCallback(async () => {
    const fresh = await getAgentConfig(projectId, agent.name).catch(() => null);
    if (fresh?.block) editor.rebase(fresh.block);
  }, [projectId, agent.name, editor]);
  // The In Kortix rules (the Rules row with `kortix_v2_ux` off): their draft
  // saves with this Save bar too. Stable: the rules editor reports its draft
  // from an effect that depends on it.
  const [rulesDraft, setRulesDraft] = useState<RulesDraftHost | null>(null);
  const onRulesDraft = useCallback((next: RulesDraftHost | null) => setRulesDraft(next), []);

  // The avatar picker saves at once: only the avatar and its color go out, on
  // the saved block, and the rest of the draft stays unsaved. Writes run in
  // order, so the last pick is the one kept.
  const editorRef = useRef(editor);
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);
  // A pick writes once the picks stop for AVATAR_SAVE_DEBOUNCE_MS. Writes run
  // one at a time, and each one writes the newest pick: a burst of shuffles is
  // one commit, not one commit per click.
  const avatarWrites = useRef<Promise<unknown>>(Promise.resolve());
  const avatarPending = useRef<{ avatar: BotAvatar | undefined; color: string | undefined } | null>(null);
  const avatarTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The pick on its way out. It is not an unsaved edit: no Save bar, and the dialog closes over it.
  const [sentLook, setSentLook] = useState<string | null>(null);
  // The block last saved, for a write that runs after the dialog closed (the editor's own state is gone then).
  const saved = useRef(editor.baseline);
  useEffect(() => {
    saved.current = editor.baseline;
  }, [editor.baseline]);
  // One toast per agent says a save is running, and then that it is done. It outlives the dialog.
  const saveToastId = `agent-save-${projectId}-${agent.name}`;
  const showSaving = useCallback(() => progressToast(t('dialog.saving'), { id: saveToastId }), [t, saveToastId]);
  const showSaved = useCallback(() => successToast(t('dialog.saved'), { id: saveToastId }), [t, saveToastId]);
  // A dialog opened again while a save runs starts from the block being saved, not from the old one.
  const cacheBlock = useCallback(
    (block: AgentConfigBlock) =>
      queryClient.setQueryData<AgentConfigResponse>(agentConfigQueryKey(projectId, agent.name), (current) => (current ? { ...current, block } : current)),
    [queryClient, projectId, agent.name],
  );
  const dropCachedBlock = useCallback(
    () => queryClient.invalidateQueries({ queryKey: agentConfigQueryKey(projectId, agent.name) }),
    [queryClient, projectId, agent.name],
  );
  const flushAvatar = useCallback(
    () => {
      if (avatarTimer.current) clearTimeout(avatarTimer.current);
      avatarTimer.current = null;
      const write = async () => {
        // Read the newest pick when this write starts, not when it was queued.
        const next = avatarPending.current;
        avatarPending.current = null;
        if (!next) return;
        const { avatar, color } = next;
        const before = saved.current;
        const after = withLook(before, { avatar, color });
        cacheBlock(after);
        try {
          if (mode === 'config') {
            const response = await updateConfig.mutateAsync(after);
            saved.current = response.block ?? after;
            editorRef.current.rebase(saved.current);
            // The chat behind the dialog and the sidebar draw the avatar and the color from the Bot reads.
            void queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) });
            if (bot) void queryClient.invalidateQueries({ queryKey: qk.project.bot(projectId, bot.bot_id) });
          } else if (mode === 'bot' && bot) {
            const input = botUpdateFromDraft(before, after, { instructionsUnavailable: instructionsLocked });
            if (Object.keys(input).length > 0) await updateBot.mutateAsync({ botId: bot.bot_id, input });
            saved.current = after;
            editorRef.current.rebase(after);
            await dropCachedBlock();
          }
          // A newer pick is waiting: its own write ends the toast.
          if (!avatarPending.current) showSaved();
        } catch (error) {
          // The pick stays in the draft: the Save bar offers it again.
          setSentLook(null);
          dismissToast(saveToastId);
          void dropCachedBlock();
          if (bot) void queryClient.invalidateQueries({ queryKey: qk.project.bot(projectId, bot.bot_id) });
          errorToast(saveErrorText(error, t('dialog.saveFailed')));
        }
      };
      avatarWrites.current = avatarWrites.current.then(write, write);
    },
    [mode, updateConfig, bot, updateBot, instructionsLocked, queryClient, projectId, t, name, saveToastId, showSaved, cacheBlock, dropCachedBlock],
  );
  const saveAvatarNow = useCallback(
    (avatar: BotAvatar | undefined, color: string | undefined) => {
      avatarPending.current = { avatar, color };
      setSentLook(lookOf(withLook(saved.current, { avatar, color })));
      showSaving();
      // The chat behind the dialog wears the color at once; the save's own read settles it.
      if (bot) queryClient.setQueryData<Bot>(qk.project.bot(projectId, bot.bot_id), (current) => (current ? { ...current, color: color ?? null, avatar: avatar ?? null } : current));
      if (avatarTimer.current) clearTimeout(avatarTimer.current);
      avatarTimer.current = setTimeout(flushAvatar, AVATAR_SAVE_DEBOUNCE_MS);
    },
    [flushAvatar, bot, queryClient, projectId, showSaving],
  );
  // Closing the editor writes a pick that is still waiting.
  const flushAvatarRef = useRef(flushAvatar);
  useEffect(() => {
    flushAvatarRef.current = flushAvatar;
  }, [flushAvatar]);
  useEffect(() => () => flushAvatarRef.current(), []);

  // ── Save ───────────────────────────────────────────────────────────────
  const [savingDraft, setSavingDraft] = useState<AgentConfigBlock | null>(null);
  const saving = savingDraft !== null;
  // What still needs the Save bar: the draft without the pick that is saving on its own.
  const unsaved = useMemo(
    () => (sentLook !== null && lookOf(editor.draft) === sentLook ? withLook(editor.draft, editor.baseline.behavior) : editor.draft),
    [editor.draft, editor.baseline, sentLook],
  );
  const dirty = writes && (rulesDraft !== null || (editor.isDirty && stableStringify(unsaved) !== stableStringify(editor.baseline)));
  const pending = saving || updateConfig.isPending || updateBot.isPending;
  const onSave = useCallback(async (): Promise<boolean> => {
    if (!dirty || pending) return !dirty;
    const title = draftTitle(editor.draft);
    if (title !== undefined && !title.trim()) {
      errorToast(t('general.nameRequired'));
      return false;
    }
    setSavingDraft(editor.draft);
    // This save carries a waiting pick too: if it fails, the pick is an unsaved edit again.
    setSentLook(null);
    showSaving();
    // The draft holds the waiting avatar pick: this save writes it.
    if (avatarTimer.current) clearTimeout(avatarTimer.current);
    avatarTimer.current = null;
    avatarPending.current = null;
    // A pick made while this save runs waits for it, and builds on what it saved.
    let done = () => {};
    avatarWrites.current = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      if (editor.isDirty && mode === 'config') {
        // The field keeps what is typed, a trailing space too; kortix.yaml gets the trimmed name.
        const block = title === undefined ? editor.draft : ({ ...editor.draft, title: title.trim() } as typeof editor.draft);
        cacheBlock(block);
        const response = await updateConfig.mutateAsync(block);
        saved.current = response.block ?? block;
        editor.commit(saved.current);
      } else if (editor.isDirty && mode === 'bot' && bot) {
        const input = botUpdateFromDraft(editor.baseline, editor.draft, { instructionsUnavailable: instructionsLocked });
        if (Object.keys(input).length > 0) await updateBot.mutateAsync({ botId: bot.bot_id, input });
        saved.current = editor.draft;
        editor.commit(editor.draft);
        // The Bot write changed kortix.yaml: a later page Save must not write the old block back.
        await queryClient.invalidateQueries({ queryKey: agentConfigQueryKey(projectId, agent.name) });
      }
      if (rulesDraft) await rulesDraft.save();
      showSaved();
      return true;
    } catch (error) {
      dismissToast(saveToastId);
      void dropCachedBlock();
      // The rules went as a suggestion (202): the rules editor said so, and the draft went with it.
      if (connectorRulesHeld(error)) return true;
      // The block went as a suggestion (202, `path_access` on): the draft is the person's suggestion now.
      const failed = saveErrorText(error, t('dialog.saveFailed'));
      if (heldToast.toastWriteFailure(error, failed) === 'held') {
        editor.commit(editor.draft);
        return true;
      }
      return false;
    } finally {
      setSavingDraft(null);
      done();
    }
  }, [showSaving, showSaved, saveToastId, cacheBlock, dropCachedBlock, dirty, pending, editor, mode, updateConfig, bot, instructionsLocked, updateBot, queryClient, projectId, agent.name, rulesDraft, t, heldToast, name]);
  const saveNow = useCallback(() => void onSave(), [onSave]);
  const discard = useCallback(() => {
    editor.discard();
    rulesDraft?.discard();
  }, [editor, rulesDraft]);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  // Page: a link off the page asks; row links only change the query, so they pass.
  const leaveGuard = useUnsavedChangesGuard(host === 'page' && (dirty || memoryDraft), pathname);
  const confirmPageLeave = leaveGuard.confirmLeave;
  useEffect(() => {
    confirmLeaveRef.current = confirmPageLeave;
  }, [confirmPageLeave]);
  useSaveShortcut(host === 'page' && dirty, saveNow);
  useEffect(() => {
    // A close loses nothing while the save of these very edits runs: the toast reports it.
    onDirtyChange?.((dirty && savingDraft !== editor.draft) || memoryDraft);
  }, [dirty, savingDraft, editor.draft, memoryDraft, onDirtyChange]);

  const dirtyRows = useMemo(
    () => saveBarRows(changedEditorRows(unsaved, editor.baseline, { simple }), !!rulesDraft, simple),
    [unsaved, editor.baseline, rulesDraft, simple],
  );
  const rowLabel = (row: AgentEditorRow) => t(`nav.rows.${row}`);
  const changed = getConjunctionListFormat(locale).format(dirtyRows.map(rowLabel));

  // ── Nav meta: values the editor already holds ──────────────────────────
  // The simple nav says nothing for a row that holds nothing: no "0", no "None".
  const countWord = (count: number | undefined) => (count === undefined || (simple && count === 0) ? undefined : String(count));
  const grantMeta = (value: Parameters<typeof grantCount>[0]) => (simple && grantCount(value) === 0 ? undefined : grantWord(value, tMeta));
  const pinned = editor.oc.model ? modelRefToKey(editor.oc.model) : null;
  const meta: Partial<Record<AgentEditorRow, string>> = {
    model: pinned ? pinned.modelID : tMeta('default'),
    people: countWord(counts.peopleCount),
    channels:
      channels.total === undefined
        ? undefined
        : channels.total === 0
          ? tMeta('none')
          : tMeta('ofTotal', { count: channels.count, total: channels.total }),
    triggers: countWord(counts.triggerCount),
    connections: grantMeta(draft.connectors),
    apps: grantMeta(draft.apps),
    files: bot?.drive_path ?? undefined,
    secrets: grantMeta(draft.secrets),
    identity: channels.email[0]?.detail ?? channels.email[0]?.name ?? channels.phone[0]?.detail ?? channels.phone[0]?.name,
  };

  const metaLine =
    builtin && simple && isMyKortixAgentName(agent.name)
      ? ''
      : [
          bot ? (bot.personal && bot.visibility !== 'workspace' ? t('general.personal') : t('general.team')) : null,
          bot?.personal ? t('general.ownedByYou') : null,
          isPrimaryAgent(draft.behavior ?? {})
            ? counts.peopleCount !== undefined && bot?.visibility !== 'workspace'
              ? t('general.inSidebarFor', { count: counts.peopleCount })
              : t('general.inSidebar')
            : null,
          config.default_agent === agent.name ? t('general.defaultAgent') : null,
          draft.enabled === false ? t('general.off') : null,
        ]
          .filter(Boolean)
          .join(' · ');

  // ── Focus: a link that names a section scrolls it into view ────────────
  const paneRef = useRef<HTMLDivElement>(null);
  // Content above the target (a skills list, a rules table) loads after the
  // first paint and pushes it down, so keep it in view while the pane grows,
  // for up to 10 s (a rules list can take seconds) or until the person scrolls.
  useEffect(() => {
    const pane = paneRef.current;
    if (!location.focus || !pane) return;
    const selector = `[data-editor-focus~="${location.focus}"]`;
    const scroll = () => pane.querySelector(selector)?.scrollIntoView({ block: 'start' });
    scroll();
    // Flag off keeps its one scroll; the merged simple rows load lists above their sections.
    if (!simple || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(scroll);
    observer.observe(pane);
    for (const child of Array.from(pane.children)) observer.observe(child);
    const stop = () => observer.disconnect();
    const timer = window.setTimeout(stop, 10_000);
    pane.addEventListener('wheel', stop, { once: true, passive: true });
    pane.addEventListener('touchstart', stop, { once: true, passive: true });
    return () => {
      stop();
      window.clearTimeout(timer);
      pane.removeEventListener('wheel', stop);
      pane.removeEventListener('touchstart', stop);
    };
  }, [location.row, location.focus, simple]);

  // ── Rows ───────────────────────────────────────────────────────────────
  // A link from the dialog to the full page leaves the chat: unsaved edits ask first.
  const leaveTo = (href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (host !== 'dialog' || !dirty || !confirmLeave) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    confirmLeave(() => router.push(href));
  };
  const linkOut = (row: AgentEditorRow, focus: AgentEditorFocus | undefined, body: string, action: string) => {
    const href = hrefFor(row, focus);
    return (
      <SettingsRowGroup>
        <SettingsRow label={rowLabel(row)} description={body}>
          <Button asChild variant="secondary">
            <Link href={href} onClick={leaveTo(href)}>
              {action}
            </Link>
          </Button>
        </SettingsRow>
      </SettingsRowGroup>
    );
  };

  // An Agent is deleted here, by whoever may configure it. An agent that is no Agent of the sidebar, or a
  // workspace without `kortix_v2_ux`, asks My Kortix for a change request, as before.
  const deletesDirectly = simple && !!bot && !builtin && bot.access.configure;
  const askDelete = deletesDirectly
    ? () => setDeleting(true)
    : mode === 'config' && !builtin
      ? () => configure.compose(tTabs('deletePrompt', { name: agent.name, path: agent.path }))
      : undefined;
  const isDefaultAgent = config.default_agent === agent.name;
  const myKortixOn = (roster.data ?? []).some((entry) => entry.builtin);
  const deleteDialog = deletesDirectly ? (
    <ConfirmDialog
      open={deleting}
      onOpenChange={setDeleting}
      title={t('dialog.deleteTitle', { name })}
      description={[
        counts.ownTriggerCount ? t('dialog.deleteWithTriggers', { count: counts.ownTriggerCount }) : t('dialog.deleteDescription'),
        ...(isDefaultAgent ? [t('dialog.deleteDefault')] : []),
      ].join(' ')}
      confirmLabel={tCommon('delete')}
      confirmVariant="destructive"
      onConfirm={() => {
        setDeleting(false);
        if (avatarTimer.current) clearTimeout(avatarTimer.current);
        avatarPending.current = null;
        if (host === 'dialog') onDelete?.();
        else router.push(uiRoutes().bots?.(projectId) ?? uiRoutes().project(projectId));
        void deleteAgent({ slug: agent.name, name });
      }}
    />
  ) : null;

  const pane = (): ReactNode => {
    switch (location.row) {
      case 'general':
        return (
          <AgentGeneral
            review={bot && <ReviewSettings projectId={projectId} bot={bot} />}
            projectId={projectId}
            agent={agent}
            config={config}
            block={draft}
            name={name}
            editor={editor}
            canEditIdentity={writes}
            canEditSettings={mode === 'config'}
            builtin={builtin}
            onAvatarSave={writes ? saveAvatarNow : undefined}
            onDelete={askDelete}
            deleteBlocked={deletesDirectly && isDefaultAgent && !myKortixOn ? t('dialog.deleteIsDefault') : undefined}
            meta={metaLine}
            showSpace={spacesOn}
            sourcePath={sourcePath}
            simple={simple}
            environment={
              // The environment was the Workspace row: a kortix.yaml writer's only.
              simple && mode === 'config' ? (
                <EnvironmentRows
                  draft={draft}
                  set={set}
                  environments={options.environments}
                  defaultEnvironment={options.defaultEnvironment}
                />
              ) : undefined
            }
          />
        );
      case 'instructions':
        return (
          <div className="mx-auto w-full max-w-3xl space-y-3">
            <AgentInstructions
              value={prompt}
              onChange={writes && !instructionsLocked ? (next) => editor.setOc('prompt', next) : undefined}
              onAskMyKortix={
                host === 'page' && mode === 'config'
                  ? () => configure.compose(editConfigPrompt('agent', agent.name, agent.path))
                  : undefined
              }
              titled={simple}
              autoFocus={dialogLocation === undefined && params.get('tab') === 'instructions'}
            />
            {instructionsLocked ? <p className="text-muted-foreground text-xs text-pretty">{t('general.instructionsUnavailable')}</p> : null}
          </div>
        );
      case 'model':
        if (mode === 'read') {
          return (
            <EditorSectionStyleProvider value={simple ? 'flush' : 'panel'}>
              <div className="mx-auto w-full max-w-3xl space-y-3">
                <AgentModel projectId={projectId} agentName={agent.name} />
                <AgentRoutingSection projectId={projectId} agentName={agent.name} pinnedModel={editor.oc.model} />
              </div>
            </EditorSectionStyleProvider>
          );
        }
        return (
          <AgentModelView
            oc={editor.oc}
            setOc={editor.setOc}
            pinOnly={mode === 'bot'}
            simple={simple}
            projectId={projectId}
            agentName={agent.name}
            footer={
              <>
                <AgentRoutingSection projectId={projectId} agentName={agent.name} pinnedModel={editor.oc.model} />
                <ProjectModelsLink projectId={projectId} />
              </>
            }
            program={
              mode === 'config' && programAgentsOn && typeof draft.run === 'string'
                ? {
                    command: draft.run,
                    onChange: (next) => set('run', next),
                    timeout: draft.timeout,
                    onTimeoutChange: (next) => set('timeout', next),
                  }
                : undefined
            }
          />
        );
      case 'people':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <AgentPeople projectId={projectId} agentName={agent.name} agentLabel={name} bot={bot} peopleCount={counts.peopleCount} />
          </div>
        );
      case 'channels':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <AgentChannels projectId={projectId} agentName={agent.name} agentLabel={name} />
          </div>
        );
      case 'triggers':
        // Drawn whole-height by `body` below; unreachable here.
        return null;
      case 'connections':
        return (
          <div className="mx-auto w-full max-w-3xl space-y-5">
            <AgentConnections
              projectId={projectId}
              agentName={agent.name}
              agentLabel={name}
              kortixHref={hrefFor(simple ? 'kortix' : 'rules', 'actions')}
              onSaved={onConnectionsSaved}
              simple={simple}
              block={draft}
            />
          </div>
        );
      case 'apps':
        if (!appsView) return linkOut('apps', undefined, t('linkOut.apps', { name }), t('linkOut.open'));
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true, hang: true }}>
              {appsView({
                agentName: agent.name,
                grant: appsGrant,
                needsAppRead: !grantsAppRead(draft.kortix_permissions ?? draft.kortix_cli),
              })}
            </CapabilityShellEmbedProvider>
          </div>
        );
      // Drawn full height, in place of the pane (`body`).
      case 'memory':
        return null;
      case 'files':
        const ownFolder = bot ? (
          <AgentFolderRows projectId={projectId} bot={bot} readOnly={!bot.access.configure} simple={simple} />
        ) : null;
        const sharedFolders = drivesOn && mode === 'config';
        return (
          <EditorSectionStyleProvider value={simple ? 'flush' : 'flat'}>
            <div className="mx-auto w-full max-w-3xl space-y-10">
              {ownFolder && !(simple && sharedFolders) ? (
                simple ? (
                  <EditorSection title={rowLabel('files')} lead>
                    {ownFolder}
                  </EditorSection>
                ) : (
                  ownFolder
                )
              ) : null}
              {sharedFolders ? (
                <section data-editor-focus="drives" className="scroll-mt-6">
                  <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true, hang: true }}>
                    <AgentDrivesSection
                      projectId={projectId}
                      agentName={agent.name}
                      ownPath={bot?.drive_path}
                      ownRow={simple ? ownFolder : undefined}
                    />
                  </CapabilityShellEmbedProvider>
                </section>
              ) : null}
            </div>
          </EditorSectionStyleProvider>
        );
      case 'secrets':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true, hang: true }}>
              <SecretsPage projectId={projectId} surface={{ kind: 'agent', agentName: agent.name }} grant={secretsGrant} />
            </CapabilityShellEmbedProvider>
          </div>
        );
      case 'identity':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <AgentIdentity
              projectId={projectId}
              agentName={agent.name}
              agentLabel={name}
              simple={simple}
              onOpenChannels={() => go('channels')}
            />
          </div>
        );
      case 'browser':
        return bot ? (
          <div className="mx-auto w-full max-w-3xl">
            <AgentBrowser projectId={projectId} bot={bot} agentName={agent.name} agentLabel={name} builtin={builtin} />
          </div>
        ) : null;
      case 'kortix':
      case 'rules':
        return (
          // `kortix_v2_ux` on: one In Kortix row holds the API switch, the role and the rules (`all`).
          <EditorSectionStyleProvider value={simple ? 'flush' : 'panel'}>
            <div className="mx-auto w-full max-w-3xl">
              <AgentKortixView
                key={location.row}
                projectId={projectId}
                agentName={agent.name}
                agentLabel={name}
                kortixPermissions={draft.kortix_permissions ?? draft.kortix_cli}
                onKortixChange={mode === 'config' ? (on) => set('kortix_permissions', on ? 'all' : 'none') : undefined}
                canManageRole={mode === 'config' && canManageMembers}
                canEditRules={mode === 'config'}
                part={simple ? 'all' : location.row === 'kortix' ? 'access' : 'rules'}
                // The rules draft reaches the Save bar from the row that shows the rules.
                onDraft={rulesDraftReachesSaveBar({ mode, simple, row: location.row }) ? onRulesDraft : undefined}
              />
            </div>
          </EditorSectionStyleProvider>
        );
      case 'skills':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true, hang: true }}>
              <SkillsPage projectId={projectId} agent={{ name: agent.name, editor }} />
            </CapabilityShellEmbedProvider>
          </div>
        );
      case 'tools':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true, hang: true }}>
              <ToolsPage
                projectId={projectId}
                agent={{ name: agent.name, editor }}
                footer={
                  <AgentApprovalRules
                    projectId={projectId}
                    editor={editor}
                    rules={
                      <EditorSectionStyleProvider value="panel">
                        <ToolsSection
                          permission={editor.oc.tool_permissions}
                          onChange={(next) => editor.setOc('tool_permissions', next)}
                          title={tCapabilities('rulesTitle')}
                        />
                      </EditorSectionStyleProvider>
                    }
                  />
                }
              />
            </CapabilityShellEmbedProvider>
          </div>
        );
      case 'extensions':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true, hang: true }}>
              <ExtensionsPage projectId={projectId} agent={{ name: agent.name, editor }} />
            </CapabilityShellEmbedProvider>
          </div>
        );
      case 'commands':
      case 'workspace':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name }}>
              <AgentConfigSections
                section={location.row}
                editor={editor}
                options={options}
                skillsOptions={skillsOptions}
                registryOptions={registryOptions}
                apps={null}
                sectionStyle={simple ? 'flush' : 'panel'}
              />
            </CapabilityShellEmbedProvider>
          </div>
        );
    }
  };

  // Triggers is the agent's own Triggers screen, on the page and in the dialog: its list and detail need the whole height.
  const fullHeight = location.row === 'triggers';
  const readBanner =
    mode === 'read' && !builtin ? (
      <Alert variant="default" className="mx-auto mb-8 max-w-3xl">
        <AlertMedia>
          <LockSimpleIcon />
        </AlertMedia>
        <AlertTitle>{tTabs('readOnlyTitle')}</AlertTitle>
        <AlertDescription>{tTabs.rich('readOnlyBody', { code: (chunks) => <span className="font-mono">{chunks}</span> })}</AlertDescription>
      </Alert>
    ) : null;
  const configBanner =
    configError && configBackedRow(location.row, bot) ? (
      <Alert variant="destructive" className="mx-auto mb-8 max-w-3xl">
        <AlertTitle>{t('dialog.loadError', { name })}</AlertTitle>
        <AlertActions>
          <Button variant="outline" onClick={configError.retry}>
            {t('dialog.retry')}
          </Button>
        </AlertActions>
      </Alert>
    ) : null;
  const body = location.row === 'memory' && bot && memoryKey ? (
    <AgentMemory projectId={projectId} layerKey={memoryKey} name={name} personal={builtin} host={host} onDraftChange={setMemoryDraft} />
  ) : fullHeight ? (
    // In the dialog its first line starts where every other section's does.
    <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: host === 'dialog' ? 'pt-2' : undefined }}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <TriggersPage projectId={projectId} surface={{ kind: 'agent', agentName: agent.name }} defaultAgent={config.default_agent} />
      </div>
    </CapabilityShellEmbedProvider>
  ) : (
    <div ref={paneRef} className="min-h-0 flex-1 overflow-y-auto" data-testid={`agent-editor-pane-${location.row}`}>
      {/* Bottom room for the floating Save bar while it shows, so it never covers the last row. In the dialog General keeps
          room for a toast: its last row is Delete, and the delete before it is still reporting there. */}
      <div className={cn('w-full px-4 md:px-8', simple && !dirty ? (location.row === 'general' ? (host === 'dialog' ? 'pb-16' : 'pb-2') : 'pb-8') : 'pb-28', host === 'page' ? 'pt-8 lg:pt-12' : 'pt-2')}>
        {readBanner}
        {configBanner}
        {pane()}
      </div>
    </div>
  );

  const nav = (
    <AgentEditorNav
      host={host}
      groups={simple ? AGENT_EDITOR_GROUPS_SIMPLE : AGENT_EDITOR_GROUPS}
      rows={rows}
      active={location.row}
      dirty={dirtyRows}
      meta={meta}
      label={rowLabel}
      hrefOf={(row) => agentEditorHref(pathname, row)}
      onSelect={host === 'dialog' ? (row) => go(row) : undefined}
    />
  );

  const saveBar = (
    <SaveBar dirty={dirty} pending={pending} changed={changed} onDiscard={() => setConfirmDiscard(true)} onSave={saveNow} />
  );
  const discardDialog = (
    <ConfirmDialog
      open={confirmDiscard}
      onOpenChange={setConfirmDiscard}
      title={t('dialog.discardTitle')}
      description={t('dialog.discardDescription', { name })}
      confirmLabel={t('dialog.discard')}
      confirmVariant="destructive"
      onConfirm={() => {
        setConfirmDiscard(false);
        discard();
      }}
    />
  );

  const leaveMemoryDialog = (
    <ConfirmDialog
      open={pendingRow !== null}
      onOpenChange={(next) => (next ? undefined : setPendingRow(null))}
      title={t('dialog.discardTitle')}
      description={t('dialog.discardDescription', { name })}
      confirmLabel={t('dialog.discard')}
      confirmVariant="destructive"
      onConfirm={() => {
        if (pendingRow) onLocationChange?.(pendingRow);
        setPendingRow(null);
      }}
    />
  );

  if (host === 'dialog') {
    // ⌘S and ⌘Enter save inside the dialog: the page shortcut skips dialogs.
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== 's' && event.key !== 'Enter') return;
      if (!dirty) return;
      event.preventDefault();
      saveNow();
    };
    return (
      <LeaveGuardProvider value={confirmLeave ?? null}>
        <div className="flex min-h-0 flex-1 flex-col md:flex-row" onKeyDown={onKeyDown}>
          {nav}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {/* Room for the dialog's own close button. */}
            <div aria-hidden className="h-12 shrink-0" />
            {body}
            {saveBar}
          </div>
        </div>
        {discardDialog}
        {leaveMemoryDialog}
        {deleteDialog}
        {configure.composer}
      </LeaveGuardProvider>
    );
  }

  return (
    // Embedded screens leave through the router too (a configure session):
    // they ask the same question as a link click.
    <LeaveGuardProvider value={leaveGuard.confirmLeave}>
      <div className="relative flex h-full min-h-0 flex-1 flex-col">
        {header?.(draft)}
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {only && rows.length <= 1 ? null : nav}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>
        </div>
        {saveBar}
        {discardDialog}
        {deleteDialog}
        <LeaveDialog
          open={leaveGuard.asking}
          changed={changed}
          pending={pending}
          onStay={leaveGuard.stay}
          onLeave={leaveGuard.leave}
          onSaveAndLeave={async () => {
            if (await onSave()) leaveGuard.leave();
          }}
        />
        {configure.composer}
      </div>
    </LeaveGuardProvider>
  );
}

/**
 * The editor's nav, in the Settings rail's dialect: rows under plain group
 * labels (`groups`: three with `kortix_v2_ux` on, else five). A row carries a
 * dot while it holds an unsaved edit, and a quiet value on the right when the
 * editor already knows it. On the page a row is a link (`?tab=<row>`); in the
 * dialog a button. Below `md` the rows are one horizontal row of pills.
 */
export function AgentEditorNav({
  host,
  groups: navGroups,
  rows,
  active,
  dirty,
  meta,
  label,
  hrefOf,
  onSelect,
}: {
  host: AgentEditorHost;
  groups: ReadonlyArray<{ key: AgentEditorGroup; rows: readonly AgentEditorRow[] }>;
  rows: readonly AgentEditorRow[];
  active: AgentEditorRow;
  dirty: readonly AgentEditorRow[];
  meta: Partial<Record<AgentEditorRow, string>>;
  label: (row: AgentEditorRow) => string;
  hrefOf: (row: AgentEditorRow) => string;
  onSelect?: (row: AgentEditorRow) => void;
}) {
  const t = useTranslations('agentSettings.nav');
  const tTabs = useTranslations('agentEditor.tabs');
  const inPage = useInPageNavigate();
  const rowSet = new Set(rows);
  const groups = navGroups
    .map((group) => ({ key: group.key, rows: group.rows.filter((row) => rowSet.has(row)) }))
    .filter((group) => group.rows.length > 0);

  const item = (row: AgentEditorRow, pill: boolean) => {
    const on = row === active;
    const Icon = ROW_ICON[row];
    const className = pill
      ? cn(
          'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm whitespace-nowrap transition-colors duration-fast',
          on ? 'bg-active text-foreground font-medium' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
        )
      : cn(
          'flex h-8 w-full shrink-0 items-center gap-2 rounded-md px-2.5 text-left text-sm transition-colors duration-fast',
          'text-foreground hover:bg-hover',
          on && 'bg-active font-medium',
          on ? '[&>svg]:text-foreground' : '[&>svg]:text-muted-foreground',
        );
    const content = (
      <>
        {pill ? null : <Icon className="size-4 shrink-0" />}
        <span className={cn('min-w-0', !pill && 'flex-1 truncate')}>{label(row)}</span>
        {dirty.includes(row) ? (
          <span role="img" aria-label={tTabs('unsavedTab')} className="bg-kortix-blue size-1.5 shrink-0 rounded-full" />
        ) : null}
        {!pill && meta[row] ? (
          <span className="text-muted-foreground max-w-[45%] shrink-0 truncate text-xs font-normal tabular-nums">{meta[row]}</span>
        ) : null}
      </>
    );
    const testId = `agent-editor-${pill ? 'pill-' : 'row-'}${row}`;
    if (onSelect) {
      return (
        <button key={row} type="button" onClick={() => onSelect(row)} aria-current={on ? 'page' : undefined} data-testid={testId} className={className}>
          {content}
        </button>
      );
    }
    const href = hrefOf(row);
    return (
      <Link
        key={row}
        href={href}
        prefetch={false}
        onClick={(event: MouseEvent<HTMLAnchorElement>) => inPage(event, href)}
        aria-current={on ? 'page' : undefined}
        data-testid={testId}
        className={className}
      >
        {content}
      </Link>
    );
  };

  return (
    <>
      {/* In the dialog the close button sits at the end of this row. */}
      <nav aria-label={t('label')} className={cn('shrink-0 border-b md:hidden', host === 'dialog' && 'pr-12')}>
        <FadedScrollArea orientation="horizontal" fadeColor="from-background">
          <div className="flex w-max items-center gap-1 px-2 py-2">{groups.flatMap((group) => group.rows.map((row) => item(row, true)))}</div>
        </FadedScrollArea>
      </nav>
      <aside
        className={cn('hidden min-h-0 shrink-0 flex-col border-r md:flex', host === 'dialog' && 'bg-sidebar w-64')}
        style={host === 'page' ? { width: SETTINGS_SIDEBAR_WIDTH_PX } : undefined}
      >
        <nav
          aria-label={t('label')}
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 pt-3 pb-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {groups.map((group) => (
            <div key={group.key} role="group" aria-label={t(`groups.${group.key}`)}>
              <div className="text-muted-foreground flex h-7 items-center px-2.5 text-xs font-medium">{t(`groups.${group.key}`)}</div>
              <div className="flex flex-col gap-px">{group.rows.map((row) => item(row, false))}</div>
            </div>
          ))}
        </nav>
      </aside>
    </>
  );
}
