/**
 * ProjectHome — the project screen when no chat is open (COR-34).
 *
 * The Kortix symbol sits dead centre, alone (Jay, 2026-09-21: no sentence, no
 * project name), and the chat input is pinned to the bottom. A workspace with
 * connected connectors shows their suggestion rows (`HomeSuggestions`) in the
 * symbol's place while the composer is empty; never default prompts. The floating header (hamburger · agent pill ·
 * `···`, which opens the project sheet) is the project screen's chrome, shared
 * with the thread, not part of this content.
 *
 * The chat input is one card: text on top, then add files · agent chip · send.
 * The chip names the agent (KRTX-247) and opens the agent and model sheet.
 * Each file uploads when it is picked (`useComposerAttachments`, COR-185), so
 * the send waits for the uploads and hands their parts to ProjectScreen,
 * which creates the session with them. The agents and models are web's,
 * built by `@kortix/sdk` (`useComposerModels`); a model pick is sent as
 * `model`. A gateway project that offers no model never starts a
 * session: Send opens the connect-provider sheet and keeps the draft
 * (KRTX-251, `planComposerSend`). A long paste is a "Pasted text" tile
 * (`usePastedTiles`) and rides the prompt inline.
 *
 * Ask AI on an artifact (KRTX-5255) opens this screen with the artifact
 * attached (`stores/artifact-chat-store.ts`): a chip on the composer names
 * it, and the send starts the chat with web's artifact prompt and label
 * (`lib/artifacts/artifact-chat.ts`). The artifact is read again here; while
 * that read loads or after it fails, Send refuses with a toast and keeps the
 * draft, so no chat starts without the artifact. A failed chip retries on tap.
 * Its X, a send, or leaving this screen (a blur or an unmount) drops the
 * attachment.
 *
 * Layout:
 * - The symbol (`ProjectHero`) is absolutely centred in the keyboard-avoiding
 *   area. At rest that area is the whole screen; while typing it is the part
 *   above the keyboard, so the symbol never sits under the composer. It is
 *   large at rest and scales down with the keyboard.
 * - At rest the composer sits at the thread composer's distance from the
 *   bottom: `max(insets.bottom, 12)`, the card on the safe-area line (KRTX-2930).
 * - The composer follows the keyboard down to KEYBOARD_GAP above it once it appears.
 *
 * The draft lives in `HomeComposer`, not here: a keystroke re-renders the
 * composer card only, never the hero (a Skia canvas), the sheets or the model
 * resolution.
 */

import * as React from 'react';
import {
  modelKeyToWire,
  resolveComposerAgent,
  resolveComposerModel,
  resolveModelDefault,
  type SessionPromptPart,
} from '@kortix/sdk';
import {
  newConfigPrompt,
  serializePromptWithPastes,
  splitPastedContent,
  type PastedContent,
} from '@kortix/shared';
import { useArtifact } from '@kortix/sdk/react';
import { useTranslation } from 'react-i18next';
import { Keyboard, Linking, Pressable, View, type TextInputInstance } from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Reanimated, { useAnimatedStyle, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';

import { Composer } from '@/components/kortix/composer';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import type { SheetRef } from '@/components/kortix/sheet';
import { useToast } from '@/components/kortix/toast-provider';
import { FloatingMenuButton } from '@/components/session/FloatingMenuButton';
import { NotificationsButton } from '@/components/session/NotificationsButton';
import { NeedsYouButton } from '@/components/bots/NeedsYouButton';
import { ConnectProviderSheet } from '@/components/session/ConnectProviderSheet';
import { ModelPickerSheet } from '@/components/session/ModelPickerSheet';
import { ProjectHero } from '@/components/session/ProjectHero';
import { ComposerAttachMenu } from '@/components/session/ComposerAttachMenu';
import { useAttachmentPicker } from '@/components/session/useAttachmentPicker';
import { useComposerAttachments } from '@/components/session/useComposerAttachments';
import { useRecoverPendingPick } from '@/components/session/useRecoverPendingPick';
import { usePastedTiles } from '@/components/session/use-pasted-tiles';
import { openPastedText } from '@/stores/pasted-text-store';
import { useComposerModels, useProjectDetail } from '@/lib/projects/hooks';
import type { AttachedFile } from '@/lib/session/attachments';
import { uploadErrorMessage } from '@/lib/session/composer-uploads';
import { subscribeComposerFocus, subscribeComposerFocusCancel, takeComposerFocus } from '@/lib/onboarding/composer-handoff';
import { draftKey } from '@/lib/session/composer-draft';
import { useComposerDraft } from '@/lib/session/use-composer-draft';
import { appendSharedText } from '@/lib/share-intent';
import { useSharedDraft } from '@/components/share/useSharedDraft';
import { agentRunsProgram, isModelUnavailable, selectComposerModel } from '@/lib/session/composer-model';
import { planComposerSend } from '@/lib/session/send-plan';
import { useLocalConfigStore } from '@/lib/session/local-config';
import { composerChip, homeAgentPick, threadAgents, type PickerOption } from '@/lib/session/composer-config';
import {
  firstPromptPicks,
  modelOptionKey,
  modelPickerOptions,
  offeredModelCount,
  pickerModelName,
} from '@/lib/session/model-picker';
import type { Agent, Command } from '@/lib/session/runtime-data';
import { SlashCommandSuggestions } from '@/components/session/SlashCommandSuggestions';
import { HomeSuggestions, useHomeSuggestions } from '@/components/session/HomeSuggestions';
import { attachedArtifactState, type ArtifactChatContext, type AttachedArtifactState } from '@/lib/artifacts/artifact-chat';
import { BrowserIcon, FileTextIcon, WarningCircleIcon, XIcon } from '@/lib/icons';
import { useArtifactChatStore } from '@/stores/artifact-chat-store';

/** One identity while the project detail loads, so the sheet's agent memo does not churn. */
const EMPTY_AGENTS: Agent[] = [];
/** Shared empty draft when none was handed back from a cancelled connect. */
const EMPTY_DRAFT: { text: string; files: AttachedFile[] } = { text: '', files: [] };

/** The thread composer's own bottom padding (SessionChatInput's `pb-3`), so
 *  this composer rests at the same distance from the safe-area bottom. `pb-3`
 *  under the `px-4` edge: vertical is one step below horizontal (design.md §2). */
const COMPOSER_BOTTOM_GAP = 12;
/** Composer to keyboard while the keyboard is up. The same 12pt as the thread. */
const KEYBOARD_GAP = 12;

export interface ProjectHomeSubmit {
  text: string;
  files: AttachedFile[];
  /** The uploaded files' prompt parts, in `files` order (`takeForSend`). */
  fileParts: SessionPromptPart[];
  /** The session `model` of a pick (`modelKeyToWire`), or null to use the project default. */
  model: string | null;
  /**
   * The thinking level to run the first message on, with the model it belongs
   * to. Null when no level is set (`firstPromptPicks`).
   */
  picks: { model: { providerID: string; modelID: string }; variant: string } | null;
  /** The agent to start the session on. Null: none is sent and the server decides. */
  agent: string | null;
  /** The artifact the chat starts with (Ask AI), or none. */
  artifact?: ArtifactChatContext | null;
}

/**
 * The composer focus retries after New session, in ms: past the drawer's
 * close and the stack's pop (~350 ms on iOS), which can each drop a focus.
 */
const COMPOSER_FOCUS_RETRY_MS = [150, 400, 700];

export interface ProjectHomeProps {
  projectId: string;
  /** A send is in flight: the composer keeps its content and locks. */
  sending?: boolean;
  /**
   * Parent handles the create+connect flow for a brand-new session. Resolves
   * `false` when the session was not started: the draft and files stay.
   */
  onSubmitNewSession: (input: ProjectHomeSubmit) => Promise<boolean>;
  onOpenDrawer: () => void;
  /**
   * The bell at the top right (KRTX-1742): the caller's unread count and the
   * move to the Notifications page. Omitted: no bell.
   */
  notifications?: { unreadCount: number; onOpen: () => void };
  /** Needs you (`kortix_bot` only): its button left of the bell opens the Needs you page. Omitted: no button. */
  onOpenNeedsYou?: () => void;
  /** A cancelled connection's immutable draft, acknowledged after the composer commits. */
  initialDraft?: { text: string; files: AttachedFile[] };
  consumeInitialDraft?: (draft: { text: string; files: AttachedFile[] }) => void;
  /**
   * Increments when the view finishes covering home (or a cancelled start
   * restores a draft): resets ONLY `HomeComposer` and staged attachments
   * without tearing down `ProjectHome`, its Skia hero, sheets, or queries.
   */
  composerResetKey?: number;
}

export function ProjectHome({
  projectId,
  sending = false,
  onSubmitNewSession,
  onOpenDrawer,
  notifications,
  onOpenNeedsYou,
  initialDraft: initialDraftProp,
  consumeInitialDraft,
  composerResetKey = 0,
}: ProjectHomeProps) {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const { t } = useTranslation();
  // Read on render without mutating the parent; acknowledged in useEffect
  // after commit so an abandoned Suspense render never drops a restored draft.
  const activeDraft = initialDraftProp ?? EMPTY_DRAFT;
  React.useEffect(() => {
    if (initialDraftProp) consumeInitialDraft?.(initialDraftProp);
  }, [initialDraftProp, consumeInitialDraft]);
  // The first project, just created on `/new` (COR-161), or the drawer's New
  // session before home mounted: open with the keyboard up. One-shot, read
  // once at mount.
  // Home always opens focused now; the one-shot request is still consumed at mount.
  React.useState(() => takeComposerFocus(projectId));
  // The drawer's New session while home is mounted (under the drawer or a
  // covering route): focus once home is the screen on top, so the keyboard
  // never opens behind a route that is still popping. Home is "on top" from
  // the start of the pop, and the drawer is still closing then: a focus in
  // that window can be dropped, so it is retried until the field has it.
  const composerInputRef = React.useRef<TextInputInstance>(null);
  const isScreenFocused = useIsFocused();
  const [focusRequest, setFocusRequest] = React.useState(0);
  const handledFocusRequest = React.useRef(0);
  React.useEffect(
    () =>
      subscribeComposerFocus((requested) => {
        if (requested === projectId && takeComposerFocus(projectId)) setFocusRequest((n) => n + 1);
      }),
    [projectId],
  );
  // Home always opens with the keyboard up (Jay, 2026-12-21):
  // coming back to home from a covering route focuses the field again.
  const wasScreenFocused = React.useRef(isScreenFocused);
  React.useEffect(() => {
    if (isScreenFocused && !wasScreenFocused.current) setFocusRequest((n) => n + 1);
    wasScreenFocused.current = isScreenFocused;
  }, [isScreenFocused]);
  React.useEffect(() => {
    if (!isScreenFocused || focusRequest === handledFocusRequest.current) return;
    handledFocusRequest.current = focusRequest;
    const focusUnlessFocused = () => {
      const input = composerInputRef.current;
      if (input && !input.isFocused()) input.focus();
    };
    const frame = requestAnimationFrame(focusUnlessFocused);
    const retries = COMPOSER_FOCUS_RETRY_MS.map((ms) => setTimeout(focusUnlessFocused, ms));
    const cancel = () => {
      cancelAnimationFrame(frame);
      retries.forEach(clearTimeout);
    };
    const unsubscribe = subscribeComposerFocusCancel(cancel);
    return () => {
      unsubscribe();
      cancel();
    };
  }, [focusRequest, isScreenFocused]);
  // Ask AI: the artifact this chat starts with, read again so the send names
  // its current path and a lost access shows before the send.
  const attachedArtifact = useArtifactChatStore((s) => (s.attached?.projectId === projectId ? s.attached : null));
  const clearAttachedArtifact = useArtifactChatStore((s) => s.clear);
  const artifactRead = useArtifact(attachedArtifact ? projectId : null, attachedArtifact?.artifactId);
  const attachedArtifactId = attachedArtifact?.artifactId;
  const artifactState = React.useMemo(
    () =>
      attachedArtifactId
        ? attachedArtifactState(attachedArtifactId, { data: artifactRead.data, isError: artifactRead.isError })
        : null,
    [attachedArtifactId, artifactRead.data, artifactRead.isError],
  );
  // Leaving home (a page or a thread covers it, or the project closes and
  // unmounts it with no blur) cancels the attachment: the next new chat
  // starts empty. Arriving with one keeps it.
  const wasFocusedRef = React.useRef(isScreenFocused);
  React.useEffect(() => {
    if (wasFocusedRef.current && !isScreenFocused) clearAttachedArtifact(projectId);
    wasFocusedRef.current = isScreenFocused;
  }, [isScreenFocused, clearAttachedArtifact, projectId]);
  React.useEffect(() => () => clearAttachedArtifact(projectId), [clearAttachedArtifact, projectId]);
  const { refetch: refetchArtifact } = artifactRead;
  const artifactChip =
    attachedArtifact && artifactState ? (
      <AttachedArtifactChip
        title={artifactState.status === 'ready' ? artifactState.context.title : attachedArtifact.title}
        state={artifactState.status}
        doc={artifactRead.data?.artifact_id === attachedArtifact.artifactId && artifactRead.data.type === 'doc'}
        onRetry={() => void refetchArtifact()}
        onRemove={() => clearAttachedArtifact(projectId)}
      />
    ) : null;

  const attachments = useComposerAttachments(projectId, { initialFiles: activeDraft.files });
  useRecoverPendingPick(attachments.add);
  const files = attachments.files;
  // Reset (or restore cancelled-send) attachments when `composerResetKey` bumps,
  // without unmounting `ProjectHome`, its Skia hero, or its sheets.
  const attachmentsRef = React.useRef(attachments);
  attachmentsRef.current = attachments;
  const activeDraftFilesRef = React.useRef(activeDraft.files);
  activeDraftFilesRef.current = activeDraft.files;
  const prevComposerResetKeyRef = React.useRef(composerResetKey);
  React.useEffect(() => {
    if (composerResetKey === prevComposerResetKeyRef.current) return;
    prevComposerResetKeyRef.current = composerResetKey;
    attachmentsRef.current.clearAfterSend();
    const restoredFiles = activeDraftFilesRef.current;
    if (restoredFiles.length > 0) {
      attachmentsRef.current.add(restoredFiles.map((f) => ({ ...f, uploadId: undefined })));
    }
  }, [composerResetKey]);
  // Waiting for the uploads before the create: the send slot shows the loader.
  const [preparing, setPreparing] = React.useState(false);
  const modelSheetRef = React.useRef<SheetRef>(null);
  const connectSheetRef = React.useRef<SheetRef>(null);

  // Agent: web's order (`resolveComposerAgent`): the pick made here, else the
  // project default, else — only when the project declares none — the last
  // agent picked anywhere, else the first. Home has no sandbox: the roster is
  // the project config's (`/detail`). A pick also becomes the store's
  // last-used agent, which the thread's chip reads while its roster loads.
  const { data: projectDetail } = useProjectDetail(projectId);
  const projectConfig = projectDetail?.config;
  const projectAgents = React.useMemo(
    () => (projectConfig ? threadAgents(projectConfig) : undefined),
    [projectConfig],
  );
  const defaultAgent = projectConfig?.default_agent ?? null;
  // `/`: home has no session runtime, so the list is the project config's
  // skills and commands, the same list web's home composer shows.
  const homeCommands = React.useMemo<Command[]>(() => {
    if (!projectConfig) return [];
    const toCommand = (source: 'skill' | 'command') => (item: { name: string; description?: string | null }): Command => ({
      name: item.name,
      description: item.description ?? undefined,
      source,
      template: '',
      hints: [],
    });
    return [...projectConfig.skills.map(toCommand('skill')), ...projectConfig.commands.map(toCommand('command'))];
  }, [projectConfig]);
  const [pickedAgent, setPickedAgent] = React.useState<string | null>(null);
  const lastUsedAgent = useLocalConfigStore((s) => s.selectedAgent);
  const setLastUsedAgent = useLocalConfigStore((s) => s.setAgent);
  const agentName = resolveComposerAgent({
    agents: projectAgents,
    defaultAgent,
    selectedAgent: homeAgentPick({ picked: pickedAgent, defaultAgent, lastUsed: lastUsedAgent }),
  }).selected;
  const handleAgentChange = React.useCallback(
    (name: string) => {
      setPickedAgent(name);
      setLastUsedAgent(name);
    },
    [setLastUsedAgent],
  );
  // The model sheet's Agent tab: the project config's agents. Its `+` starts
  // a new session on the shared "configure a new agent" prompt, through the
  // same path as a composer send.
  const handleCreateAgent = React.useCallback(() => {
    void onSubmitNewSession({
      text: newConfigPrompt('agent'),
      files: [],
      fileParts: [],
      model: null,
      picks: null,
      agent: null,
    });
  }, [onSubmitNewSession]);
  const agentChoice = React.useMemo(
    () => ({ agents: projectAgents ?? EMPTY_AGENTS, activeName: agentName, onSelect: handleAgentChange, onCreate: handleCreateAgent }),
    [projectAgents, agentName, handleAgentChange, handleCreateAgent],
  );

  // Models: the list web and the thread show (`useComposerModels`). The
  // default is `@kortix/sdk`'s: `/model-defaults` for this agent, then the
  // provider defaults. A pick equal to the default is no pick
  // (`selectComposerModel`): the session keeps following the default.
  const { providers, models, modelDefaults, isLoading: modelsLoading, refetchModelCount } =
    useComposerModels(projectId);
  const globalDefault = useLocalConfigStore((s) => s.globalDefault) ?? undefined;
  // The pick persists in the store the thread reads (`agentModels`, per
  // agent), so it survives the remount after a send and the thread opens on
  // the same model and thinking level.
  const agentSlot = agentName ?? '_default';
  const pickedModel = useLocalConfigStore((s) => s.agentModels[agentSlot]);
  const setModelForAgent = useLocalConfigStore((s) => s.setModelForAgent);
  const { defaultModel, activeKey, explicit } = React.useMemo(() => {
    const modelInput = {
      models,
      serverDefault: resolveModelDefault(modelDefaults, agentName ?? undefined),
      globalDefault,
      providers,
    };
    const active = resolveComposerModel({ ...modelInput, picks: [pickedModel] });
    return {
      defaultModel: resolveComposerModel(modelInput).model,
      activeKey: active.model,
      explicit: active.explicit,
    };
  }, [models, modelDefaults, agentName, globalDefault, providers, pickedModel]);
  const activeModel = activeKey
    ? models.find((m) => m.providerID === activeKey.providerID && m.modelID === activeKey.modelID)
    : undefined;
  const modelOptions = React.useMemo<PickerOption[]>(
    () => modelPickerOptions(models, activeModel ?? null),
    [models, activeModel],
  );
  // Thinking: the active model's levels. The level lives in the store the
  // thread reads (`modelVariants["<providerID>/<modelID>"]`), so a level set
  // here is the thread's level, and the other way round.
  const levels = React.useMemo(() => Object.keys(activeModel?.variants ?? {}), [activeModel]);
  const variantKey = activeModel ? modelOptionKey(activeModel) : '';
  const storedVariant = useLocalConfigStore((s) => (variantKey ? (s.modelVariants[variantKey] ?? null) : null));
  const setStoredVariant = useLocalConfigStore((s) => s.setVariant);
  const variant = storedVariant && levels.includes(storedVariant) ? storedVariant : null;
  const thinking = React.useMemo(
    () => ({
      levels,
      selected: variant,
      onSelect: (level: string | null) => {
        if (variantKey) setStoredVariant(variantKey, level);
      },
    }),
    [levels, variant, variantKey, setStoredVariant],
  );
  // A project that offers no model: the chip asks to connect one, and Send
  // opens the connect sheet instead of starting a session (KRTX-251).
  const modelUnavailable = isModelUnavailable({
    loading: modelsLoading,
    modelCount: offeredModelCount(models),
    programAgent: agentRunsProgram(projectConfig, agentName),
  });
  // The chip names the agent; the model name stands in when no agent
  // resolves. While the agents or the models load, the chip stays hidden.
  const chip = modelsLoading
    ? null
    : composerChip({
        connectModel: modelUnavailable,
        agentName,
        agentTitle: projectAgents?.find((a) => a.name === agentName)?.title,
        agentsLoading: !projectAgents,
        modelName: activeModel ? pickerModelName(activeModel) : null,
      });
  const openConnectSheet = React.useCallback(() => {
    connectSheetRef.current?.open();
  }, []);
  const openModelSheet = React.useCallback(() => modelSheetRef.current?.open(), []);
  const handleModelSelect = React.useCallback(
    (key: string) => {
      const picked = selectComposerModel(key, defaultModel ? modelOptionKey(defaultModel) : null);
      const m = picked ? models.find((x) => modelOptionKey(x) === picked) : undefined;
      setModelForAgent(agentSlot, m ? { providerID: m.providerID, modelID: m.modelID } : null);
    },
    [defaultModel, models, setModelForAgent, agentSlot],
  );

  // The card rests on the safe-area line, as in the thread (KRTX-2930): the
  // inset already holds the home indicator's clearance, so the 12pt is not stacked on it.
  // GPU-composited translateY tracks the keyboard frame-by-frame with zero Yoga relayout.
  const restingGap = Math.max(insets.bottom, COMPOSER_BOTTOM_GAP);
  const { height: keyboardHeight, progress } = useReanimatedKeyboardAnimation();
  // The hero gives way to the suggestion rows while they show. A shared value
  // drives opacity, and `heroChannelRef` unmounts `<ProjectHero />` while hidden
  // (e.g. on empty-draft boot) without re-rendering `ProjectHome` on keystrokes.
  const initialHeroHidden = !activeDraft.text && activeDraft.files.length === 0 && !artifactChip && !sending;
  const heroOpacity = useSharedValue(initialHeroHidden ? 0 : 1);
  const heroChannelRef = React.useRef<HeroVisibilityChannel>({
    hidden: initialHeroHidden,
    setHidden: null,
  });
  const heroShiftStyle = useAnimatedStyle(() => ({
    opacity: heroOpacity.value,
    transform: [{ translateY: (keyboardHeight?.value ?? 0) / 2 }],
  }));
  const composerStyle = useAnimatedStyle(() => ({
    transform: [
      { translateY: Math.min(0, (keyboardHeight?.value ?? 0) + progress.value * (restingGap - KEYBOARD_GAP)) },
    ],
  }));

  // Nothing is cleared on send. A successful send pushes the connecting state
  // over this screen, and `composerResetKey` resets `HomeComposer` once it is
  // covered without unmounting `ProjectHome`. A failed or gated send (upload,
  // credits, network) leaves the prompt and files in place, and hands the
  // uploads back to the composer. Web does the same (`clearOnSend={false}` on
  // the home composer).
  const [picking, setPicking] = React.useState(false);
  const isSending = sending || preparing || picking;
  const { confirm: confirmCamera, dialog: cameraDeniedDialog } = useConfirmDialog();
  const showCameraDenied = React.useCallback(
    () =>
      confirmCamera({
        title: 'Turn on camera access?',
        description: 'Allow Camera for Kortix in Settings to take a photo.',
        confirmLabel: 'Open Settings',
        onConfirm: () => void Linking.openSettings(),
      }),
    [confirmCamera],
  );
  const openAttachSource = useAttachmentPicker(attachments.add, showCameraDenied, setPicking);
  const attachControl = React.useMemo(
    () => (
      <ComposerAttachMenu
        onPickSource={openAttachSource}
        disabled={isSending}
        accessibilityLabel="Add photos or files"
      />
    ),
    [openAttachSource, isSending],
  );
  const submitNow = React.useCallback(async (draft: string, pastes: PastedContent[]) => {
    // Every paste tile inline, then the text: what the session's first prompt carries.
    const text = serializePromptWithPastes(draft.trim(), pastes);
    const plan = planComposerSend({
      text,
      fileCount: files.length,
      disabled: isSending,
      isBusy: false,
      canQueue: false,
      canAttach: true,
      modelUnavailable,
    });
    if (plan === 'noop') return;
    // No model: connect one first. The draft and files stay.
    if (plan === 'connect-model') {
      openConnectSheet();
      return;
    }
    // Never a chat without the artifact it was asked about: the draft stays.
    let artifact: ArtifactChatContext | null = null;
    if (artifactState) {
      if (artifactState.status !== 'ready') {
        const title = attachedArtifact?.title ?? '';
        toast.error(
          artifactState.status === 'error'
            ? t('artifacts.askAgentLoadError', { title })
            : t('artifacts.askAgentLoading', { title }),
        );
        return;
      }
      artifact = artifactState.context;
    }
    let sent: { files: AttachedFile[]; fileParts: SessionPromptPart[] } = { files: [], fileParts: [] };
    if (files.length > 0) {
      setPreparing(true);
      try {
        sent = await attachments.takeForSend();
      } catch (err) {
        // `takeForSend` already handed the uploads back to the composer.
        toast.error(uploadErrorMessage(err));
        return;
      } finally {
        setPreparing(false);
      }
    }
    // The thread's header reads the store: it then shows the agent this session runs on.
    if (agentName) setLastUsedAgent(agentName);
    const ok = await onSubmitNewSession({
      text,
      files: sent.files,
      fileParts: sent.fileParts,
      model: explicit ? modelKeyToWire(explicit) : null,
      picks: firstPromptPicks(activeKey ?? null, variant, levels),
      agent: agentName,
      artifact,
    });
    if (ok) clearAttachedArtifact(projectId);
    else {
      attachments.reclaim(
        sent.files.map((f) => f.uploadId).filter((id): id is string => Boolean(id)),
      );
    }
  }, [
    artifactState,
    attachedArtifact,
    clearAttachedArtifact,
    projectId,
    t,
    files,
    isSending,
    modelUnavailable,
    openConnectSheet,
    attachments,
    toast,
    explicit,
    activeKey,
    variant,
    levels,
    agentName,
    setLastUsedAgent,
    onSubmitNewSession,
  ]);

  return (
    <View className="flex-1 bg-background">
      {/* Floating menu button — opens the left drawer. The one header control
          is the Notifications bell, top right (Jay, 2026-10-16), with Needs you
          before it while `kortix_bot` is on; the agent is
          picked in the model sheet's Agent tab (Jay, 2026-09-23). */}
      <FloatingMenuButton onPress={onOpenDrawer}>
        {/* Dev builds only: Metro folds `__DEV__` to false, so a release build has no button. */}
        {__DEV__ ? (
          <Button variant="secondary" size="sm" className="rounded-full" onPress={() => router.push('/debug')}>
            <Text>Debug</Text>
          </Button>
        ) : null}
        {onOpenNeedsYou ? <NeedsYouButton projectId={projectId} onPress={onOpenNeedsYou} /> : null}
        {notifications ? (
          <NotificationsButton unreadCount={notifications.unreadCount} onPress={notifications.onOpen} besideButton={!!onOpenNeedsYou} />
        ) : null}
      </FloatingMenuButton>

      <View className="flex-1">
        {/* Tap or swipe down outside the field to close the keyboard.
            The responder takes any touch here, so a drag closes it too. */}
        <View
          className="flex-1"
          accessible={false}
          onStartShouldSetResponder={() => true}
          onResponderRelease={() => Keyboard.dismiss()}
        />

        {/* `box-none`: only the symbol takes touches (its hidden 5-second
            press); the space around it still reaches the view above.
            Unmounted while hidden so Skia + IMU never boot under suggestions. */}
        <HomeHeroSlot heroChannelRef={heroChannelRef} heroShiftStyle={heroShiftStyle} />

        <Reanimated.View className="px-4" style={[{ paddingBottom: restingGap }, composerStyle]}>
          <HomeComposer
            key={composerResetKey}
            projectId={projectId}
            initialText={activeDraft.text}
            commands={homeCommands}
            onSubmit={submitNow}
            autoFocus
            inputRef={composerInputRef}
            heroOpacity={heroOpacity}
            heroChannelRef={heroChannelRef}
            disabled={isSending}
            sending={isSending}
            attachments={files}
            attachmentUploads={attachments.uploads}
            attachControl={attachControl}
            onRemoveAttachment={attachments.remove}
            onPasteFile={attachments.add}
            chip={chip}
            onChipPress={openModelSheet}
            header={artifactChip}
          />
        </Reanimated.View>
      </View>

      {cameraDeniedDialog}

      <ModelPickerSheet
        ref={modelSheetRef}
        options={modelOptions}
        activeKey={activeKey ? modelOptionKey(activeKey) : null}
        thinking={thinking}
        onSelect={handleModelSelect}
        onConnect={openConnectSheet}
        agent={agentChoice}
      />

      <ConnectProviderSheet
        ref={connectSheetRef}
        projectId={projectId}
        onRefetchModels={refetchModelCount}
      />
    </View>
  );
}

interface HeroVisibilityChannel {
  hidden: boolean;
  setHidden: ((hidden: boolean) => void) | null;
}

/**
 * Isolates `<ProjectHero />` mounting from `ProjectHome` so hiding/showing the
 * hero never re-renders the sheets, attach menu, or header, and booting on an
 * empty draft never mounts Skia or the 25 Hz IMU sensor.
 */
const HomeHeroSlot = React.memo(function HomeHeroSlot({
  heroChannelRef,
  heroShiftStyle,
}: {
  heroChannelRef: React.MutableRefObject<HeroVisibilityChannel>;
  heroShiftStyle: ReturnType<typeof useAnimatedStyle>;
}) {
  const [hidden, setHidden] = React.useState(() => heroChannelRef.current.hidden);
  React.useLayoutEffect(() => {
    heroChannelRef.current.setHidden = setHidden;
    if (heroChannelRef.current.hidden !== hidden) setHidden(heroChannelRef.current.hidden);
    return () => {
      heroChannelRef.current.setHidden = null;
    };
  }, [heroChannelRef, hidden]);

  if (hidden) return null;
  return (
    <Reanimated.View
      pointerEvents="box-none"
      className="absolute inset-0 items-center justify-center"
      style={heroShiftStyle}>
      <ProjectHero />
    </Reanimated.View>
  );
});

/**
 * The home composer, its draft and its paste tiles. Both are state here, so a
 * keystroke re-renders this card only. `onSubmit` gets the draft as rendered.
 * A handed-back draft is the prompt as sent: its pastes become tiles again.
 * An oversized paste goes to `onPasteFile` as a text file.
 */
function HomeComposer({
  projectId,
  initialText,
  commands,
  onSubmit,
  onPasteFile,
  heroOpacity,
  heroChannelRef,
  ...composer
}: {
  projectId: string;
  initialText: string;
  commands: Command[];
  onSubmit: (draft: string, pastes: PastedContent[]) => Promise<void>;
  onPasteFile: (files: AttachedFile[]) => void;
  heroOpacity: SharedValue<number>;
  heroChannelRef: React.MutableRefObject<HeroVisibilityChannel>;
  autoFocus: boolean;
  inputRef: React.Ref<TextInputInstance>;
  disabled: boolean;
  sending: boolean;
  attachments: AttachedFile[];
  attachmentUploads: React.ComponentProps<typeof Composer>['attachmentUploads'];
  attachControl: React.ReactNode;
  onRemoveAttachment: (index: number) => void;
  chip: React.ComponentProps<typeof Composer>['chip'];
  onChipPress: () => void;
  header: React.ReactNode;
}) {
  const [initial] = React.useState(() => splitPastedContent(initialText));
  const [draft, setDraft] = React.useState(initial.text);
  const pasted = usePastedTiles(onPasteFile, initial.pastes);
  // Survives the OS killing the app (COR-143). ProjectScreen clears it once a
  // send starts a session.
  useComposerDraft(draftKey({ kind: 'project', projectId }), draft, setDraft);
  const draftRef = React.useRef(draft);
  draftRef.current = draft;
  const pastesRef = React.useRef(pasted.pastes);
  pastesRef.current = pasted.pastes;
  const { takePaste } = pasted;
  const handleChangeText = React.useCallback(
    (next: string) => {
      const kept = takePaste(draftRef.current, next);
      draftRef.current = kept;
      setDraft(kept);
    },
    [takePaste],
  );
  // Shared from another app: the text joins the draft (a long one becomes a
  // paste tile), the files join the attachments.
  useSharedDraft(projectId, (shared) => {
    if (shared.text) handleChangeText(appendSharedText(draftRef.current, shared.text));
    onPasteFile(shared.files);
  });

  // One submission at a time: two taps inside one frame both read the same
  // draft (the cleared text has not rendered yet), so the second would send
  // it again. Released a frame after the submission settles.
  const submittingRef = React.useRef(false);
  const handleSubmit = React.useCallback(async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    try {
      await onSubmit(draftRef.current, pastesRef.current);
    } finally {
      requestAnimationFrame(() => {
        submittingRef.current = false;
      });
    }
  }, [onSubmit]);

  // `/name` with no space yet opens the list, as in the thread composer. A pick
  // writes `/name ` into the draft; the send starts a session with it, as web does.
  const slashFilter = draft.match(/^\/(\S*)$/)?.[1]?.toLowerCase();
  const slashMatches = React.useMemo(
    () =>
      slashFilter === undefined
        ? []
        : commands.filter((c) => c.name.toLowerCase().includes(slashFilter) || c.description?.toLowerCase().includes(slashFilter)),
    [commands, slashFilter],
  );

  // A suggestion writes its whole prompt, selected in the accent tint, so one
  // keystroke replaces it and Send sends it as is. It skips `takePaste`: the
  // prompt is ours, not a paste to fold into a tile.
  const { inputRef } = composer;
  const pickPrompt = React.useCallback(
    (prompt: string) => {
      draftRef.current = prompt;
      setDraft(prompt);
      // The cursor lands in the prompt's empty slot ("Topic: "), else at the end.
      const slot = prompt.indexOf(': \n');
      const cursor = slot >= 0 ? slot + 2 : prompt.length;
      requestAnimationFrame(() => {
        const input = inputRef && typeof inputRef === 'object' ? inputRef.current : null;
        input?.focus();
        input?.setSelection(cursor, cursor);
      });
    },
    [inputRef],
  );
  const suggestions = useHomeSuggestions(projectId);
  const emptyComposer =
    draft.length === 0 &&
    pasted.pastes.length === 0 &&
    composer.attachments.length === 0 &&
    !composer.header &&
    !composer.sending;
  const showSuggestions = emptyComposer && !!suggestions?.length;
  // A tall draft would sit over the symbol: the hero gives way to it too.
  const tallDraft = draft.includes('\n') || draft.length > 140;
  // While the connectors load, neither shows: no logo that flashes before the rows.
  const hideHero = showSuggestions || tallDraft || (emptyComposer && suggestions === null);
  React.useEffect(() => {
    if (!hideHero) {
      heroChannelRef.current.hidden = false;
      heroChannelRef.current.setHidden?.(false);
      heroOpacity.value = withTiming(1, { duration: 180 });
      return;
    }
    heroOpacity.value = withTiming(0, { duration: 180 });
    if (heroChannelRef.current.hidden) return;
    const timer = setTimeout(() => {
      heroChannelRef.current.hidden = true;
      heroChannelRef.current.setHidden?.(true);
    }, 180);
    return () => clearTimeout(timer);
  }, [hideHero, heroOpacity, heroChannelRef]);

  return (
    <View>
      {showSuggestions && suggestions ? (
        <HomeSuggestions
          rows={suggestions}
          onPickPrompt={pickPrompt}
        />
      ) : null}
      {slashMatches.length > 0 && (
        <SlashCommandSuggestions commands={slashMatches} selectedIndex={0} onSelect={(c) => handleChangeText(`/${c.name} `)} />
      )}
      <Composer
        {...composer}
        collapsible
        draftKey={draftKey({ kind: 'project', projectId })}
        projectId={projectId}
        value={draft}
        onChangeText={handleChangeText}
        onSelectionChange={pasted.onSelectionChange}
        pastes={pasted.pastes}
        onRemovePaste={pasted.remove}
        onOpenPaste={openPastedText}
        onSubmit={handleSubmit}
        placeholder="Ask anything"
      />
    </View>
  );
}

/**
 * The attached artifact on the composer (Ask AI): its glyph, its title and an
 * X, as the thread's staged command chip. Loading shows the loader in place of
 * the glyph; a failed read shows a warning and retries on tap.
 */
function AttachedArtifactChip({
  title,
  state,
  doc,
  onRetry,
  onRemove,
}: {
  title: string;
  state: AttachedArtifactState['status'];
  /** A doc gets the Artifacts list's doc glyph; a page, the page glyph. */
  doc: boolean;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const failed = state === 'error';
  return (
    <View className="flex-row items-center gap-2">
      <View className="shrink flex-row items-center gap-1.5 rounded-full bg-secondary py-1.5 pl-3 pr-2">
        <Pressable
          onPress={failed ? onRetry : undefined}
          disabled={!failed}
          accessibilityRole={failed ? 'button' : 'text'}
          accessibilityLabel={failed ? t('artifacts.askAgentLoadError', { title }) : title}
          className="shrink flex-row items-center gap-1.5 active:opacity-60">
          {state === 'loading' ? (
            <KortixLoader customSize={14} />
          ) : (
            <Icon
              as={failed ? WarningCircleIcon : doc ? FileTextIcon : BrowserIcon}
              size={14}
              className={failed ? 'text-destructive' : 'text-muted-foreground'}
            />
          )}
          <Text variant="small" numberOfLines={1} className="shrink leading-5">
            {title}
          </Text>
        </Pressable>
        <Pressable
          onPress={onRemove}
          hitSlop={11}
          accessibilityRole="button"
          accessibilityLabel={t('artifacts.askAgentRemove', { title })}
          className="active:opacity-60">
          <Icon as={XIcon} size={14} className="text-muted-foreground" />
        </Pressable>
      </View>
    </View>
  );
}
