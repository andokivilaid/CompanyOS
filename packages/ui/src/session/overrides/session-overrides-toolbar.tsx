'use client';

import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertMedia as BannerAlertMedia } from '../../primitives/alert';
import { successToast } from '../../primitives/toast';
import { useTranslations } from '../../i18n';
import type { SessionScope } from '@kortix/sdk';
import { isMyKortixAgentName } from '@kortix/shared';
import {
  CpuIcon as Cpu,
  FolderIcon,
  KeyIcon as KeyRound,
  PlugsConnectedIcon,
  WarningIcon as TriangleAlert,
} from '@phosphor-icons/react';
import { lazyClient } from '../../lib/lazy-client';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import {
  SessionSecretsEditor,
  type SessionSecretsLayers,
} from '../scope/session-scope-control';
import {
  createSessionScopeDraft,
  resetSessionConnectorBindings,
  resetSessionSecrets,
  sessionConnectorsAreOverridden,
  sessionConnectorsSummary,
  sessionSecretsAreOverridden,
  sessionSecretsSummary,
  type SessionScopeCommit,
  type SessionScopeDraft,
  type SessionScopeSelectionCatalog,
} from '../scope/session-scope-model';
import {
  commitSessionScopeDraft,
  createNewSessionScopeInitialization,
  getSessionScopeAvailability,
} from '../scope/session-scope-toolbar';
import { useSessionScope } from '../scope/use-session-scope';
import {
  useFeatureFlag,
  useProjectSession,
  useSessionDrives,
  useSessionProviderSecretPools,
} from '@kortix/sdk/react';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';

import { SessionOverridesControl, type SessionOverrideRow } from './session-overrides-control';
import { useProviderPoolEditingState } from './provider-pool-draft-context';
import { effectiveProviderPools, updateProviderPoolDraft, type ProviderPoolDrafts } from './provider-pool-draft';
import { useChatInputOverridesStore } from '../composer/chat-input/chat-input-overrides';
import { useFileScopeText } from '../../files/drives/file-scope-menu';
import { sessionOwnFileScope } from '../../files/drives/own-file-scope';

// The pooled-key editors read the full LLM provider catalog (`packages/ui/src/internal/lib/llm-providers`
// → the bundled models.dev snapshot). They render only when the user opens the
// "Provider keys" row, so they load then — not with every composer.
const ProviderSecretPoolEditor = lazyClient(() =>
  import('./provider-secret-pool-editor').then((mod) => mod.ProviderSecretPoolEditor),
);
const NewProviderSecretPoolEditor = lazyClient(() =>
  import('./provider-secret-pool-editor').then((mod) => mod.NewProviderSecretPoolEditor),
);
// The Files row's list, loaded when that row opens.
const SessionDrivesList = lazyClient(() =>
  import('../../files/drives/session-drives-chip').then((mod) => mod.SessionDrivesList),
);

const unavailableCatalog: SessionScopeSelectionCatalog = {
  secrets: { status: 'unavailable' },
  connector_connections: { status: 'unavailable' },
};

/** An axis whose control the composer already owns, handed in as a slot. */
export interface SessionOverrideSlot {
  /**
   * What it resolves to now. When nothing overrides the axis this names its
   * real source ("Agent default", "Project default") — never "none".
   */
  summary: string;
  overridden?: boolean;
  control: ReactNode;
  description?: string;
  /** Drops the override — hands the axis back to its default. */
  onReset?: () => void;
  resetLabel?: string;
}

export interface SessionOverridesToolbarProps {
  projectId: string;
  sessionId?: string;
  /**
   * Whose grant the scope is read against — secrets and connectors both
   * default to what this agent's `kortix.yaml` allows. Not a rendered row:
   * the agent is picked on the composer itself.
   */
  agentName?: string;
  onCommittedDraft?: (commit: SessionScopeCommit | undefined) => void;
  providerSecretPools?: Record<string, string[]>;
  onProviderSecretPoolsChange?: (selection: Record<string, string[]>) => void;
  /**
   * Pre-create only: the sandbox template IS still choosable, so the row gets
   * a real editor instead of the read-only summary.
   */
  sandboxSlot?: SessionOverrideSlot;
  /**
   * Pre-create only (flag `path_access`, decision AD84): which of the
   * person's own files the session about to start sees. A started session
   * shows its choice read-only in the Files row instead.
   */
  filesSlot?: SessionOverrideSlot;
}

function activeScopeSignature(scope: SessionScope | undefined): string {
  if (!scope) return 'pending';
  return JSON.stringify({
    secrets_allowlist: scope.secrets_allowlist,
    connector_bindings: scope.connector_bindings,
    connector_bindings_configured: scope.connector_bindings_configured,
    retroactive: scope.retroactive,
  });
}

function newScopeCatalogSignature(catalog: SessionScopeSelectionCatalog): string {
  return JSON.stringify(catalog);
}

/** The parts of a scope draft that Save writes, for a dirty check. */
function scopeDraftSignature(draft: SessionScopeDraft | undefined): string {
  if (!draft) return 'none';
  return JSON.stringify({
    secrets: draft.secrets === undefined ? 'unset' : draft.secrets === null ? 'inherit' : [...draft.secrets].sort(),
    connectors: draft.connector_bindings_inherited === true ? 'inherit' : (draft.connector_bindings ?? null),
  });
}

function hasAvailableScopeAxis(catalog: SessionScopeSelectionCatalog): boolean {
  const availability = getSessionScopeAvailability(catalog);
  return availability.secrets || availability.connector_bindings;
}

function providerPoolSummary(
  sessionId: string | undefined,
  isError: boolean,
  isLoading: boolean,
  poolCount: number,
  selectedCount: number,
  t: ReturnType<typeof useTranslations<'pooledSecrets'>>,
): string {
  if (sessionId && isError) return t('keysLoadError');
  if (sessionId && isLoading) return t('loadingKeys');
  return poolCount
    ? t(selectedCount === 1 ? 'selectedOne' : 'selectedKeys', { count: selectedCount })
    : t('projectDefaultShort');
}

function sandboxRow(slot: SessionOverrideSlot, t: ReturnType<typeof useTranslations<'hardcodedUi.i18nComplete'>>): SessionOverrideRow {
  return {
    id: 'sandbox', name: 'Sandbox', icon: Cpu,
    hint: t.raw('text6cc00d310273'), summary: slot.summary,
    overridden: slot.overridden,
    description: slot.description ??
      'The machine image this session will run on. It is fixed once the session starts — by default the agent’s environment, then the project or platform default.',
    editor: slot.control, onReset: slot.onReset, resetLabel: slot.resetLabel,
  };
}

function secretsRow(
  draft: SessionScopeDraft,
  catalog: SessionScopeSelectionCatalog,
  loading: string | null,
  disabled: boolean,
  onChange: (draft: SessionScopeDraft) => void,
  layers: SessionSecretsLayers | undefined,
  resetLabel: string,
  t: ReturnType<typeof useTranslations<'hardcodedUi.i18nComplete'>>,
): SessionOverrideRow {
  return {
    id: 'secrets', name: 'Secrets', icon: KeyRound,
    hint: t.raw('textb9967f948f93'),
    summary: loading ?? (catalog.secrets.status === 'ready' ? sessionSecretsSummary(draft) : 'Unavailable'),
    overridden: sessionSecretsAreOverridden(draft),
    description: t.raw('text71c0873a1cc2'), resetLabel,
    editor: <SessionSecretsEditor draft={draft} catalog={catalog} loading={loading !== null} disabled={disabled} onChange={onChange} layers={layers} />,
    onReset: () => onChange(resetSessionSecrets(draft)),
  };
}

function providerKeysRow(
  projectId: string,
  sessionId: string | undefined,
  selection: Record<string, string[]>,
  drafts: Record<string, string[] | null>,
  isError: boolean,
  isLoading: boolean,
  saving: boolean,
  onDraftChange: (provider: string, selection: string[] | null) => void,
  onSelectionChange: SessionOverridesToolbarProps['onProviderSecretPoolsChange'],
  t: ReturnType<typeof useTranslations<'pooledSecrets'>>,
): SessionOverrideRow {
  const selectedCount = Object.values(selection).reduce((count, ids) => count + ids.length, 0);
  const poolCount = Object.keys(selection).length;
  return {
    id: 'provider-keys', name: t('providerKeys'), icon: KeyRound,
    hint: t('chooseSharedKeys'),
    summary: providerPoolSummary(sessionId, isError, isLoading, poolCount, selectedCount, t),
    overridden: poolCount > 0, description: t('rateLimitDescription'),
    editor: sessionId
      ? <ProviderSecretPoolEditor projectId={projectId} sessionId={sessionId} drafts={drafts} onChange={onDraftChange} saving={saving} />
      : <NewProviderSecretPoolEditor projectId={projectId} selection={selection} onChange={onSelectionChange ?? (() => {})} />,
  };
}

/**
 * The per-session overrides that have no control of their own, behind one
 * composer control: what this chat can reach (secrets, provider keys, files),
 * and a new session's sandbox template while it can still be picked.
 *
 * It owns the scope draft (secrets + connectors). It deliberately does NOT
 * render agent, model or reasoning effort — each of those is already a live
 * control on the composer itself (agent in `composer-underbar.tsx`, model and
 * effort in `composer-toolbar.tsx`), so a row here would be a second control
 * for the same value one click away. They used to be optional slots; the
 * branches went with the last caller that passed them. Re-adding one means
 * adding a `SessionOverrideSlot` prop and a `rows` entry — see how `sandboxSlot`
 * does it directly below.

 */
export function SessionOverridesToolbar({
  projectId,
  sessionId,
  agentName,
  onCommittedDraft,
  providerSecretPools,
  onProviderSecretPoolsChange,
  sandboxSlot,
  filesSlot,
}: SessionOverridesToolbarProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tPooled = useTranslations('pooledSecrets');
  const tScope = useTranslations('sessionScope');
  const drivesEnabled = useFeatureFlag(projectId, 'drives').enabled;
  // Flag `path_access` (decisions AD84, AD97): the Files row carries the
  // person's own files, a private session offers its person's own secrets on
  // top of the agent's, and the Provider keys row leaves this menu.
  const pathAccess = useFeatureFlag(projectId, 'path_access').enabled;
  // Flag `kortix_v2_ux`: the Secrets section splits into "From this Agent"
  // and "From you". Off, it is one list as before.
  const v2Ux = useFeatureFlag(projectId, 'kortix_v2_ux').enabled;
  const secretsLayers = useMemo<SessionSecretsLayers | undefined>(
    () => (v2Ux ? { myKortix: !!agentName && isMyKortixAgentName(agentName) } : undefined),
    [v2Ux, agentName],
  );
  const tDrives = useTranslations('drives');
  const tFileScope = useTranslations('fileScope');
  const fileScopeText = useFileScopeText();
  // Drives mount when the sandbox is created: an unsent session has none.
  const sessionDrives = useSessionDrives(projectId, drivesEnabled ? sessionId : undefined);
  const providerPools = useSessionProviderSecretPools(projectId, sessionId);
  // `project.secret.read` is a manager-tier leaf. Without it the catalog reads
  // `unavailable`, and the row only ever said "Secret access is unavailable" —
  // an axis the viewer can neither see nor change. Drop it on a SETTLED denial;
  // a failed catalog read for someone who IS allowed keeps its row.
  const secretRead = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SECRET_READ);
  const secretsDenied = !secretRead.isLoading && !secretRead.allowed;
  // Choosing a session's provider keys is a lifecycle action: the pools route
  // refuses anyone who cannot manage the session (`mayChangeSessionModel`) and,
  // except the session's own person, anyone without `project.secret.read`. An
  // existing session's pool list says which (`can_edit`).
  // A new session is the caller's own. An existing one shows the row only once
  // its row says the viewer manages it.
  const sessionRow = useProjectSession(projectId, sessionId, { enabled: !!sessionId }).data;
  const managesSession = !sessionId || sessionRow?.can_manage_lifecycle === true;
  // AD97: only the person of a private session may add their own secrets to
  // it (the API refuses everyone else with `NOT_IN_AGENT_GRANT`). A session
  // not started yet is offered none: a space can file it as shared.
  const ownSecrets = pathAccess && !!sessionId && sessionRow?.is_owner === true && sessionRow.visibility === 'private';
  const { scope, catalog, catalogError, saveScope, isLoading, isScopeLoading } = useSessionScope({
    projectId,
    sessionId,
    agentName,
    ownSecrets,
  });
  // AD84: the own files a started session runs with, from its metadata.
  const sessionMetadata = sessionRow?.metadata;
  const sessionOwnFiles = useMemo(
    () => (pathAccess && sessionMetadata ? sessionOwnFileScope(sessionMetadata) : undefined),
    [pathAccess, sessionMetadata],
  );
  const committedDraftRef = useRef(onCommittedDraft);
  useEffect(() => {
    committedDraftRef.current = onCommittedDraft;
  }, [onCommittedDraft]);

  const initializationKey = useMemo(() => {
    if (!catalog) return null;
    const identity = `${projectId}:${sessionId ?? 'new'}:${agentName ?? ''}`;
    if (sessionId) {
      if (!scope) return null;
      return `${identity}:${catalog.secrets.status}:${catalog.connector_connections.status}:${activeScopeSignature(scope)}`;
    }
    return `${identity}:${newScopeCatalogSignature(catalog)}`;
  }, [agentName, catalog, projectId, scope, sessionId]);

  // `base` is the draft as last loaded or saved: the `chat_input` control
  // shows its Save only while `draft` differs from it.
  const [draftState, setDraftState] = useState<{ key: string | null; draft: SessionScopeDraft; base?: SessionScopeDraft }>({
    key: null,
    draft: {},
  });
  const [retroactive, setRetroactive] = useState<boolean | undefined>();
  const { providerDrafts, setProviderDrafts, saveError, setSaveError, saving, setSaving, savingRef } = useProviderPoolEditingState();
  const providerPoolDraft = useMemo(() => sessionId
    ? effectiveProviderPools(providerPools.data?.pools ?? [], providerDrafts)
    : providerSecretPools ?? {}, [sessionId, providerPools.data?.pools, providerDrafts, providerSecretPools]);
  const hasProviderChanges = Object.keys(providerDrafts).length > 0;
  const onProviderDraftChange = useCallback((provider: string, selection: string[] | null) => {
    setSaveError(null);
    setProviderDrafts((current) => updateProviderPoolDraft(current, provider, selection, providerPools.data?.pools ?? []));
  }, [providerPools.data?.pools, setProviderDrafts, setSaveError]);

  useEffect(() => {
    if (!catalog || !initializationKey) return;
    if (draftState.key === initializationKey) return;
    const initialization =
      sessionId && scope
        ? { draft: createSessionScopeDraft(scope, catalog), commit: undefined }
        : createNewSessionScopeInitialization(catalog);
    setDraftState({ key: initializationKey, draft: initialization.draft, base: initialization.draft });
    setRetroactive(sessionId ? scope?.retroactive : undefined);
    if (!sessionId) committedDraftRef.current?.(initialization.commit);
  }, [catalog, draftState.key, initializationKey, scope, sessionId]);

  const activeCatalog = catalog ?? unavailableCatalog;
  const initialized = draftState.key === initializationKey && initializationKey !== null;
  // The secrets draft exists once the catalog (and, for a session, its scope)
  // has answered. Until then the Secrets row cannot be edited, so Save commits
  // what is ready: provider keys. A new session applies its keys live, so its
  // Save never waits.
  const scopeReady = initialized && (!sessionId || (Boolean(scope) && !isScopeLoading));
  const saveDisabled = Boolean(sessionId) && (hasProviderChanges
    ? providerPools.isError || providerPools.isLoading || !providerPools.data?.can_edit
    : !(scopeReady && hasAvailableScopeAxis(activeCatalog)));

  // `override` commits a given draft instead of the edited one: the
  // `chat_input` control's one-click "Reset to auto" resets and saves at once.
  const handleSave = useCallback(async (
    override?: { draft?: SessionScopeDraft; providerDrafts?: ProviderPoolDrafts },
  ): Promise<boolean> => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    const scopeDraft = override?.draft ?? draftState.draft;
    if (override?.draft) setDraftState((current) => ({ ...current, draft: scopeDraft }));
    const committedBase = scopeDraft;
    try {
      for (const [providerId, secretIds] of Object.entries(override?.providerDrafts ?? providerDrafts)) {
        await providerPools.setPool.mutateAsync({ providerId, secretIds });
        setProviderDrafts((current) => {
          if (current[providerId] !== secretIds) return current;
          const next = { ...current };
          delete next[providerId];
          return next;
        });
      }
      if (catalog && scopeReady) {
        const result = await commitSessionScopeDraft({
          sessionId,
          draft: scopeDraft,
          catalog,
          previousScope: scope,
          replaceScope: saveScope.mutateAsync,
          onCommittedDraft: committedDraftRef.current,
        });
        if (sessionId && result) {
          setRetroactive(result.retroactive);
          const saved = createSessionScopeDraft(result, catalog);
          setDraftState({ key: initializationKey, draft: saved, base: saved });
        } else {
          setDraftState((current) => ({ ...current, base: committedBase }));
        }
      }
      successToast(tI18nComplete.raw(sessionId ? 'textdf7987d6fd91' : 'text2467c93661b7'));
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : tI18nComplete.raw('textb9dc64b38ee1');
      setSaveError(message);
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [
    catalog,
    providerDrafts,
    providerPools.setPool,
    setProviderDrafts,
    setSaveError,
    setSaving,
    savingRef,
    draftState.draft,
    initializationKey,
    scopeReady,
    saveScope.mutateAsync,
    scope,
    sessionId,
    tI18nComplete,
  ]);

  const draft = draftState.draft;
  const onChange = useCallback(
    (next: SessionScopeDraft) => setDraftState((current) => ({ ...current, draft: next })),
    [],
  );
  const controlsDisabled = saving || isLoading || (Boolean(sessionId) && !scope);
  // Not answered yet, as opposed to answered "unavailable": a failed catalog
  // read carries an error, and an existing session also waits for its scope.
  const secretsLoading = (!catalog && !catalogError) || (Boolean(sessionId) && isScopeLoading)
    ? tScope('secrets.loading')
    : null;
  const rows = useMemo(() => {
    const list: SessionOverrideRow[] = [];
    if (!secretsDenied) list.push(secretsRow(draft, activeCatalog, secretsLoading,
      controlsDisabled || saveScope.isPending, onChange, secretsLayers, tFileScope('resetDefault'), tI18nComplete));
    // NO Connectors axis. A session used to pin one connection per connector
    // here, and check a connector that had nothing connected — which recorded a
    // requirement the next turn refused on, with no way to authorize from the
    // card it showed. Credentials are not a session-minting decision: the agent
    // may use every account it is entitled to and names one at call time
    // (`kortix connectors call --account`, `accounts` to see them).
    // AD97: with `path_access` on the Provider keys row leaves the menu.
    if (!pathAccess && managesSession && (!secretsDenied || (!!sessionId && providerPools.data?.can_edit === true))) list.push(providerKeysRow(projectId, sessionId,
      providerPoolDraft, providerDrafts, providerPools.isError, providerPools.isLoading,
      saving, onProviderDraftChange, onProviderSecretPoolsChange, tPooled));
    // The Sandbox row only while a new session's template can still be
    // picked (`sandboxSlot`): a started session's sandbox is fixed.
    if (sandboxSlot) list.push(sandboxRow(sandboxSlot, tI18nComplete));
    if (!sessionId && filesSlot) {
      list.push({
        id: 'files',
        name: tDrives('sessionFilesName'),
        icon: FolderIcon,
        hint: tDrives('sessionFilesHint'),
        summary: filesSlot.summary,
        overridden: filesSlot.overridden,
        description: filesSlot.description ?? tFileScope('rowDescription'),
        editor: filesSlot.control,
        onReset: filesSlot.onReset,
        resetLabel: filesSlot.resetLabel,
      });
    } else if (sessionId && drivesEnabled) {
      list.push({
        id: 'files',
        name: tDrives('sessionFilesName'),
        icon: FolderIcon,
        hint: tDrives('sessionFilesHint'),
        summary: tDrives('sessionChipLabel', { count: sessionDrives.data?.drives.length ?? 0 }),
        description: tDrives('sessionFilesDescription'),
        readOnly: true,
        editor: (
          <div className="flex flex-col gap-3">
            {sessionOwnFiles !== undefined ? (
              <dl className="text-sm">
                <div className="border-border flex items-center justify-between gap-3 border-b py-2">
                  <dt className="text-muted-foreground text-xs">{tFileScope('label')}</dt>
                  <dd className="text-foreground truncate text-xs">{fileScopeText.value(sessionOwnFiles)}</dd>
                </div>
              </dl>
            ) : null}
            <SessionDrivesList projectId={projectId} sessionId={sessionId} />
          </div>
        ),
      });
    }
    return list;
  }, [
    secretsDenied,
    secretsLayers,
    activeCatalog,
    secretsLoading,
    controlsDisabled,
    draft,
    onChange,
    managesSession,
    providerPoolDraft,
    providerDrafts,
    onProviderDraftChange,
    saving,
    providerPools.isError,
    providerPools.isLoading,
    providerPools.data?.can_edit,
    onProviderSecretPoolsChange,
    projectId,
    sessionId,
    sandboxSlot,
    filesSlot,
    pathAccess,
    sessionOwnFiles,
    fileScopeText,
    tFileScope,
    drivesEnabled,
    sessionDrives.data?.drives.length,
    tDrives,
    saveScope.isPending,
    tI18nComplete,
    tPooled,
  ]);

  // Inside a `chat_input` composer the rows go to the one control under the
  // composer instead of this gear (see `chat-input-overrides.tsx`). Same rows,
  // same drafts, same Save; only "Reset to auto" differs: it resets AND saves,
  // one click, where the gear's reset only edits the draft.
  const chatInputStore = useChatInputOverridesStore();
  const savedPools = providerPools.data?.pools;
  const resetSecretsAndSave = useCallback(
    () => void handleSave({ draft: resetSessionSecrets(draft) }),
    [handleSave, draft],
  );
  const resetProviderKeys = useCallback(() => {
    if (!sessionId) {
      onProviderSecretPoolsChange?.({});
      return;
    }
    void handleSave({
      providerDrafts: Object.fromEntries((savedPools ?? []).map((pool) => [pool.provider_id, null])),
    });
  }, [handleSave, onProviderSecretPoolsChange, savedPools, sessionId]);
  const resetConnectorsAndSave = useCallback(
    () => void handleSave({ draft: resetSessionConnectorBindings(draft, activeCatalog) }),
    [handleSave, draft, activeCatalog],
  );
  // Connectors: a row only when some app has more than one account to run as.
  // With one account per app there is nothing to choose.
  const connectorChoice =
    activeCatalog.connector_connections.status === 'ready' &&
    activeCatalog.connector_connections.items.some((connector) => connector.connections.length > 1);
  const chatInputRows = useMemo(() => {
    if (!chatInputStore) return null;
    // A row the session cannot change is not an override: the read-only
    // Files list stays out.
    const list = rows
      .filter((row) => !row.readOnly)
      .map((row): SessionOverrideRow => {
        // The gear's draft-only reset is replaced by `onResetRow` below.
        if (row.id === 'secrets') return { ...row, inheritsFromAgent: draft.secrets === null, onReset: undefined };
        return row;
      });
    if (connectorChoice) {
      list.push({
        id: 'connectors',
        name: 'Connectors',
        icon: PlugsConnectedIcon,
        hint: '',
        summary: sessionConnectorsSummary(draft),
        overridden: sessionConnectorsAreOverridden(draft),
        inheritsFromAgent: !sessionConnectorsAreOverridden(draft),
        description: '',
        // The `chat_input` control draws this axis from `scope` itself.
        editor: null,
      });
    }
    return list;
  }, [chatInputStore, rows, draft, connectorChoice]);
  const chatInputSaveRowIds = useMemo(
    () =>
      (chatInputRows ?? [])
        .filter((row) => row.id === 'secrets' || row.id === 'provider-keys' || row.id === 'connectors')
        .map((row) => row.id),
    [chatInputRows],
  );
  // What Save would write: the scope draft moved off what was loaded or last
  // saved, or a provider-key draft exists.
  const scopeDirty =
    initialized && scopeDraftSignature(draft) !== scopeDraftSignature(draftState.base);
  const chatInputDirty = scopeDirty || hasProviderChanges;
  const chatInputNotice = retroactive === false ? (
    <BannerAlert variant="warning" ><BannerAlertMedia><TriangleAlert /></BannerAlertMedia><BannerAlertTitle>{tI18nComplete.raw('texta6cd531093d4')}</BannerAlertTitle><BannerAlertDescription>
      {tI18nComplete.raw('text54a4e6b3594a')}
    </BannerAlertDescription></BannerAlert>
  ) : null;
  const chatInputPendingNote = hasProviderChanges ? tPooled('unsavedChanges') : undefined;
  const chatInputSave = useCallback(() => handleSave(), [handleSave]);
  const scopeControlsDisabled = controlsDisabled || saveScope.isPending;
  const secretsLoadingFlag = secretsLoading !== null;
  useEffect(() => {
    if (!chatInputStore || !chatInputRows) return;
    chatInputStore.set({
      rows: chatInputRows,
      saveRowIds: chatInputSaveRowIds,
      saving,
      saveDisabled,
      dirty: chatInputDirty,
      pendingNote: chatInputPendingNote,
      error: saveError,
      notice: chatInputNotice,
      onSave: chatInputSave,
      scope: {
        draft,
        catalog: activeCatalog,
        loading: secretsLoadingFlag,
        disabled: scopeControlsDisabled,
        onChange,
      },
      providerKeys: {
        projectId,
        sessionId,
        selection: providerPoolDraft,
        canEdit: !sessionId || providerPools.data?.can_edit === true,
        loading: Boolean(sessionId) && providerPools.isLoading,
        onChange: (provider, ids) => {
          if (sessionId) {
            onProviderDraftChange(provider, ids);
            return;
          }
          const next = { ...(providerSecretPools ?? {}) };
          if (ids && ids.length > 0) next[provider] = ids;
          else delete next[provider];
          onProviderSecretPoolsChange?.(next);
        },
      },
      onResetRow: (id) => {
        if (id === 'secrets') resetSecretsAndSave();
        else if (id === 'provider-keys') resetProviderKeys();
        else if (id === 'connectors') resetConnectorsAndSave();
        else chatInputRows.find((row) => row.id === id)?.onReset?.();
      },
    });
    // `chatInputNotice` is a fresh element each render; `retroactive` is what it reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatInputStore, chatInputRows, chatInputSaveRowIds, saving, saveDisabled, chatInputDirty, chatInputPendingNote, saveError, retroactive, chatInputSave, resetSecretsAndSave, resetProviderKeys, resetConnectorsAndSave, draft, activeCatalog, secretsLoadingFlag, scopeControlsDisabled, onChange, projectId, sessionId, providerPoolDraft, providerPools.data?.can_edit, providerPools.isLoading, onProviderDraftChange, providerSecretPools, onProviderSecretPoolsChange]);
  useEffect(() => () => chatInputStore?.set(null), [chatInputStore]);
  if (chatInputStore) return null;

  // Nothing left to change (a member in an existing session with no secrets or
  // keys to pick). A gear that opens onto a Save button and
  // "Changes apply to the next message" over nothing editable is a dead end.
  // The Files row is read-only too, but what a session can open is worth a gear.
  if (rows.every((row) => row.readOnly && row.id !== 'files')) return null;

  return (
    <SessionOverridesControl
      rows={rows}
      // Only a save locks the whole panel. A row that is still loading
      // disables its own editor (see `controlsDisabled` above).
      disabled={saving}
      saving={saving}
      pendingNote={hasProviderChanges ? tPooled('unsavedChanges') : undefined}
      error={saveError}
      saveDisabled={saveDisabled}
      hideSave={!rows.some((row) => row.id === 'secrets' || row.id === 'provider-keys')}
      notice={
        retroactive === false ? (
          <BannerAlert variant="warning" ><BannerAlertMedia><TriangleAlert /></BannerAlertMedia><BannerAlertTitle>{tI18nComplete.raw('texta6cd531093d4')}</BannerAlertTitle><BannerAlertDescription>
            {tI18nComplete.raw('text54a4e6b3594a')}
          </BannerAlertDescription></BannerAlert>
        ) : null
      }
      onSave={handleSave}
    />
  );
}
