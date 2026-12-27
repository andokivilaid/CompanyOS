/**
 * The open session's composer: the one input, its three selection pickers,
 * the server-side prompt inbox, and the tray row under it.
 *
 * It takes the whole `useSession` result as a prop (SPEC §5.3) and owns no
 * session state of its own. Every write goes back through the SDK — `send`,
 * the durable prompt inbox, `runCommand`, `cancel`, `picks`, the model store.
 * The input itself (buffer, slash menu, Esc ×3) is `prompt-input.tsx`, shared
 * with the empty-session draft.
 *
 * ── Who runs a slash command ──
 * Four built-ins act on THIS session's hook, so they run here: `/model`,
 * `/effort`, `/agent` (open a picker) and `/stop` (`session.cancel`). A
 * project runtime command runs through `session.runCommand`. Everything else
 * goes up to the app through `onCommand`, which switches on `CommandName`.
 *
 * ── How a prompt reaches the server ──
 * Every prompt is a row in the session's durable prompt inbox, and the server
 * decides delivery. There is one mode: a prompt sent while a turn runs STEERS
 * it (the agent reads it after its current tool call, inside the same turn);
 * a prompt sent while idle starts a turn. `useSession.send` posts to the
 * inbox too, but it refuses while the runtime is not ready and pins no picks,
 * so a busy session or a non-empty inbox goes through `inbox.enqueue`, which
 * pins the picks of the moment the user pressed Enter. The tray reads the
 * count straight off the inbox.
 */

import {
  type SessionPromptOverrides,
  type SessionPromptPart,
  runtimeSupports,
  toWorkspaceRelative,
} from '@kortix/sdk';
import {
  type UseSessionResult,
  mintSessionWireMessageId,
  useSessionPrompts,
} from '@kortix/sdk/react';
import type { SessionLogMessage } from '@kortix/sdk';
import type { KeyEvent } from '@opentui/core';
import { resolve } from 'node:path';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  CommandContext,
  CommandName,
  MenuEntry,
  RuntimeCommand,
} from '../../../commands/registry.ts';
import type { StartPicks } from '../../../commands/session-actions.ts';
import { AgentsSegment, useAgentsSummary } from '../../agents/agents-segment.tsx';
import { OutputsPicker } from '../../artifacts/outputs-picker.tsx';
import { type SessionOutput, outputReference, outputsSummary } from '../../artifacts/session-outputs.ts';
import { useSessionOutputs } from '../../artifacts/use-session-outputs.ts';
import { kortix } from '../../../kortix.ts';
import { copyToClipboard } from '../../../lib/clipboard.ts';
import { openUrl as openUrlDefault } from '../../../lib/open-url.ts';
import { contextModel, contextReading } from '../../../lib/context-usage.ts';
import { theme } from '../../../theme.ts';
import { lastReplyText, transcriptMarkdown } from '../transcript-export.ts';
import { AgentPicker } from '../pickers/agent-picker.tsx';
import { EffortPicker } from '../pickers/effort-picker.tsx';
import { ModelPicker } from '../pickers/model-picker.tsx';
import { useComposerSelection } from '../pickers/use-composer-selection.ts';
import { matchesComposerBinding } from './keys.ts';
import { PromptInput, type PromptInputMetrics } from './prompt-input.tsx';
import { useLocalAttachments } from './use-local-attachments.ts';
import { type QueueAction, QueuePicker } from './queue-picker.tsx';
import { requestFind } from '../transcript/transcript-find.ts';
import { AgentsStrip, stripHeight } from '../../agents/agents-strip.tsx';

export type SessionState = UseSessionResult;

/** Each session's unsent draft, for this run: `sessionId` → text. */
const SESSION_DRAFTS = new Map<string, string>();

/** Forget every saved draft (a sign-out, a test). */
export function forgetSessionDrafts(): void {
  SESSION_DRAFTS.clear();
}

/** Rows an open picker or host panel takes above the input (an upper bound). */
export const PICKER_RESERVE_ROWS = 12;

export interface ComposerProps {
  session: SessionState;
  projectId: string;
  sessionId: string;
  /** The model and effort picked in the draft that created this session. */
  initialPicks?: StartPicks | null;
  focused: boolean;
  width: number;
  context: CommandContext;
  /** Every built-in this composer does not run itself, with its arguments. */
  onCommand(command: CommandName, args: string): void;
  /**
   * The agent picker chose an agent this running session cannot run (a session
   * runs only the agent it started with): open a new session with that agent
   * and the current draft.
   */
  /** The agent picker chose another agent: switch this session to it, conversation kept. */
  onSwitchAgent?(agent: string, draft: string): void;
  onToast?(message: string, kind?: 'info' | 'error'): void;
  onRequestFocus?(): void;
  /** Sizing for the transcript above (`session-view.tsx`). Memoize it. */
  onMetrics?(metrics: PromptInputMetrics): void;
  /** A host panel above the input (`/sessions`, a confirm). It takes the keyboard. */
  panel?: ReactNode;
  /** False for a hint panel (the computer offer): the input keeps the keyboard. */
  panelTakesKeyboard?: boolean;
  /** Left side of the tray: where you are. */
  trayLeft?: string;
  /** Replace the draft (e.g. `/rename <title>`). */
  seed?: { text: string; seq: number } | null;
  /** The tray module: the row under the input. Default on. */
  showTray?: boolean;
  /** The thread on screen, for `/copy` and `/export`. */
  messages?: readonly SessionLogMessage[];
  /** The session's title, for the `/export` heading and file name. */
  title?: string;
  /** The Kortix web origin: an artifact's browser link is built on it. */
  webBaseUrl?: string;
  /** Test seams. Production copies with the system tool and writes with Bun. */
  copyText?: (text: string) => Promise<{ ok: boolean; error?: string }>;
  writeFile?: (path: string, text: string) => Promise<unknown>;
  openUrl?: (url: string) => Promise<unknown>;
}

/** `kortix-fix-the-login-bug-1a2b3c4d.md`: the title, slugged, and the id. */
export function exportFileName(title: string, sessionId: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `kortix-${slug ? `${slug}-` : ''}${sessionId.slice(0, 8)}.md`;
}

type Picker = 'model' | 'effort' | 'agent' | 'outputs' | 'queue' | null;

/** The built-ins this composer runs on its own session. */
const LOCAL_COMMANDS = new Set<string>(['model', 'effort', 'agent', 'shown', 'stop', 'copy', 'export', 'queue', 'find']);

/** What `/shown` says when the session has handed over nothing yet. */
export const NO_OUTPUTS = 'Nothing to open yet. Artifacts, pages and files this session shows appear here.';

export function Composer({
  session,
  projectId,
  sessionId,
  initialPicks = null,
  focused,
  width,
  context,
  onCommand,
  onSwitchAgent,
  onToast,
  onRequestFocus,
  onMetrics,
  panel = null,
  panelTakesKeyboard = true,
  trayLeft = '',
  seed: hostSeed = null,
  messages = [],
  title = 'Kortix session',
  showTray = true,
  webBaseUrl = '',
  copyText = copyToClipboard,
  writeFile = (path, text) => Bun.write(path, text),
  openUrl = openUrlDefault,
}: ComposerProps) {
  const [picker, setPicker] = useState<Picker>(null);
  const [queueError, setQueueError] = useState<string | null>(null);
  // Seeded from the session's saved draft on the first render: the input's own
  // first effect reports an empty draft before any effect here could read it.
  const [restore, setRestore] = useState<{ text: string; seq: number } | null>(() => {
    const saved = SESSION_DRAFTS.get(sessionId);
    return saved ? { text: saved, seq: 1 } : null;
  });
  const [insert, setInsert] = useState<{ text: string; seq: number } | null>(null);
  const [inputMetrics, setInputMetrics] = useState<PromptInputMetrics>({
    rows: 1,
    aboveRows: 0,
    menuOpen: false,
  });

  const inbox = useSessionPrompts(projectId, sessionId);
  // What ↑ walks in the input: this session's prompts, oldest first.
  const promptHistory = useMemo(
    () =>
      (messages ?? [])
        .filter((message) => message.role === 'user' && message.kind === 'turn')
        .map((message) =>
          message.blocks
            .filter((block) => block.type === 'text' && !block.synthetic)
            .map((block) => (block.type === 'text' ? block.text : ''))
            .join('\n\n'),
        )
        .filter(Boolean),
    [messages],
  );
  const attachments = useLocalAttachments(projectId, onToast);
  // The session owns this search even while its sandbox is offline.
  const searchFiles = useMemo(() => {
    return async (query: string) => {
      const files = kortix().session(projectId, sessionId).files;
      if (!query) {
        return (await files.list('/workspace'))
          .filter((node) => !node.name.startsWith('.'))
          .sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.path.localeCompare(b.path))
          .map((node) => `${toWorkspaceRelative(node.path) || node.path}${node.type === 'directory' ? '/' : ''}`);
      }
      return (await files.findFiles(query, { limit: 50 })).map((path) => toWorkspaceRelative(path) || path);
    };
  }, [projectId, sessionId]);
  // What this session started (agents, workflow runs) and held messages; `/agents` lists them.
  const agentsSummary = useAgentsSummary(projectId, sessionId);
  // The model the session's newest message ran on: the server pins every
  // prompt without a pick to the session's own model, so this is what the
  // next prompt uses. Computed before the selection, which labels it.
  const answeredBy = contextModel({ messages: messages as SessionLogMessage[] });
  const selection = useComposerSelection(
    session,
    projectId,
    answeredBy ? { providerID: answeredBy.provider, modelID: answeredBy.model } : null,
  );
  // What this session handed over (shown + published); `/shown` lists it.
  const outputs = useSessionOutputs({ projectId, sessionId, messages, webBaseUrl });
  const outputsLine = outputsSummary(outputs);

  const covered = picker !== null || panel !== null;
  const blocked = picker !== null || (panel !== null && panelTakesKeyboard);
  // A started session runs only its own agent: the picker opens a new session for any other.
  const sessionAgent = sessionId ? (session.agentName ?? null) : null;
  const draftRef = useRef('');
  const onDraft = useCallback((text: string) => {
    draftRef.current = text;
    // Each session keeps its unsent draft for this run (OpenCode keeps one per tab).
    if (text) SESSION_DRAFTS.set(sessionId, text);
    else SESSION_DRAFTS.delete(sessionId);
  }, [sessionId]);
  // Back in a session: its own draft returns. A switch never carries one
  // session's text into another.
  const draftSession = useRef(sessionId);
  useEffect(() => {
    if (draftSession.current === sessionId) return;
    draftSession.current = sessionId;
    const saved = SESSION_DRAFTS.get(sessionId);
    setRestore((current) => ({ text: saved ?? '', seq: (current?.seq ?? 0) + 1 }));
  }, [sessionId]);
  // The subagent list under the input: `↓` on an empty prompt selects its first row.
  const [stripIndex, setStripIndex] = useState<number | null>(null);
  const [stripCount, setStripCount] = useState(0);

  // The host sizes the transcript from this: the input's own rows, plus a
  // fixed reserve while a picker or a host panel stands above it.
  useEffect(() => {
    onMetrics?.({
      rows: inputMetrics.rows,
      aboveRows: covered ? PICKER_RESERVE_ROWS : inputMetrics.aboveRows,
      menuOpen: !covered && inputMetrics.menuOpen,
      empty: inputMetrics.empty ?? true,
      belowRows: stripHeight(stripCount),
    });
  }, [inputMetrics, covered, onMetrics, stripCount]);

  // The draft's model and effort become this session's picks, so the prompts
  // after the first use them too. One render late on purpose: `useSessionPicks`
  // empties the picks in its own effect when the session id changes, and that
  // effect runs after this (child) component's effects of the same commit.
  const [seedFor, setSeedFor] = useState<string | null>(null);
  const seeded = useRef<string | null>(null);
  useEffect(() => setSeedFor(sessionId), [sessionId]);
  useEffect(() => {
    if (!initialPicks || seedFor !== sessionId || seeded.current === sessionId) return;
    seeded.current = sessionId;
    if (initialPicks.model) session.picks.setModel(initialPicks.model);
    if (initialPicks.variant) session.picks.setVariant(initialPicks.variant);
  }, [initialPicks, seedFor, sessionId, session.picks]);

  const closePicker = useCallback(() => {
    setPicker(null);
    onRequestFocus?.();
  }, [onRequestFocus]);

  // ── sending ───────────────────────────────────────────────────────────────

  // A QUEUED prompt pins what was selected when it was queued: the inbox row is
  // durable and may be sent minutes later, after the pickers have moved on.
  // A prompt sent NOW carries no overrides — `sendParts` reads `picks` itself.
  const overrides = useCallback((): SessionPromptOverrides => {
    const picked = session.picks.model;
    return {
      ...(session.picks.agent ? { agent: session.picks.agent } : {}),
      ...(picked ? { model: { providerID: picked.providerID, modelID: picked.modelID } } : {}),
      ...(selection.variant ? { variant: selection.variant } : {}),
    };
  }, [session.picks.model, session.picks.agent, selection.variant]);

  const enqueue = useCallback(
    async (text: string, files: readonly SessionPromptPart[] = []) => {
      const clientMessageId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `tui_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const parts: SessionPromptPart[] = [{ type: 'text', text }, ...files];
      await inbox.enqueue({
        clientMessageId,
        messageId: mintSessionWireMessageId(sessionId, clientMessageId),
        parts,
        placement: 'composer',
        clientSentAtMs: Date.now(),
        overrides: overrides(),
      });
    },
    [inbox, sessionId, overrides],
  );

  const sendText = useCallback(
    (text: string) => {
      setQueueError(null);
      const fail = (error: unknown) => {
        // The row never became durable, so the draft is the only copy left.
        // Put it back rather than losing what the user typed.
        const message = error instanceof Error ? error.message : String(error);
        setQueueError(message);
        setRestore((current) => ({ text, seq: (current?.seq ?? 0) + 1 }));
        onToast?.(`Could not send: ${message}`, 'error');
      };
      // Files from this computer ride as file parts on an inbox row: `send` takes text only.
      void attachments
        .take(text)
        .then((files) => {
          const queued = session.isBusy || inbox.prompts.length > 0;
          if (files.length === 0 && !queued) return void session.send(text);
          return enqueue(text, files);
        })
        .catch(fail);
    },
    [session, inbox.prompts.length, enqueue, onToast, attachments],
  );

  // `/queue`: the inbox's waiting prompts. The server owns them, so every
  // action is an inbox call; the list follows the inbox.
  const queueAction = useCallback(
    (prompt: { prompt_id: string; text: string; full_text?: string }, action: QueueAction) => {
      const fail = (error: unknown) =>
        onToast?.(`Could not change the queued prompt: ${error instanceof Error ? error.message : String(error)}`, 'error');
      if (action === 'send-now') {
        void inbox.interrupt(prompt.prompt_id).then(() => onToast?.('It goes next.'), fail);
        return;
      }
      if (action === 'delete') {
        void inbox.remove(prompt.prompt_id).then(() => onToast?.('Removed from the queue.'), fail);
        return;
      }
      // Edit: it leaves the queue and its text is the draft again.
      void inbox.remove(prompt.prompt_id).then(() => {
        setPicker(null);
        setRestore((current) => ({ text: prompt.full_text ?? prompt.text, seq: (current?.seq ?? 0) + 1 }));
      }, fail);
    },
    [inbox, onToast],
  );
  // The list closes when the queue empties.
  useEffect(() => {
    if (picker === 'queue' && inbox.prompts.length === 0) setPicker(null);
  }, [picker, inbox.prompts.length]);

  const stop = useCallback(() => {
    void session.cancel();
  }, [session]);

  const runCommand = useCallback(
    (entry: MenuEntry, args: string) => {
      if (entry.source === 'runtime') {
        void session.runCommand(entry.name, args).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          onToast?.(`/${entry.name} failed: ${message}`, 'error');
        });
        return;
      }
      if (LOCAL_COMMANDS.has(entry.name)) {
        if (entry.name === 'stop') {
          if (!session.isBusy) return void onToast?.('Nothing is running.');
          stop();
          onToast?.('Stopping…');
          return;
        }
        if (entry.name === 'find') {
          if (!requestFind(sessionId, args)) onToast?.('The transcript is not on screen.');
          return;
        }
        if (entry.name === 'queue') {
          if (inbox.prompts.length === 0) return void onToast?.('Nothing is queued.');
          return setPicker('queue');
        }
        if (entry.name === 'copy') {
          const text = lastReplyText(messages);
          if (!text) return void onToast?.('No reply to copy yet.');
          void copyText(text).then((result) =>
            result.ok
              ? onToast?.(`Copied the last reply (${text.length} characters).`)
              : onToast?.(`Copy failed: ${result.error ?? 'no clipboard tool'}.`, 'error'),
          );
          return;
        }
        if (entry.name === 'export') {
          const path = resolve(process.cwd(), args.trim() || exportFileName(title, sessionId));
          void Promise.resolve(writeFile(path, transcriptMarkdown(messages, title)))
            .then(() => onToast?.(`Saved ${path}`))
            .catch((error: unknown) =>
              onToast?.(
                `Export failed: ${error instanceof Error ? error.message : String(error)}`,
                'error',
              ),
            );
          return;
        }
        if (entry.name === 'shown') {
          if (outputs.length === 0) return void onToast?.(NO_OUTPUTS);
          setPicker('outputs');
          return;
        }
        setPicker(entry.name as Exclude<Picker, null>);
        return;
      }
      onCommand(entry.name as CommandName, args);
    },
    [session, stop, onCommand, onToast, messages, title, sessionId, copyText, writeFile, outputs.length],
  );

  // Alt+M / Alt+E / Alt+G / Alt+O open the pickers from anywhere in the input.
  const onKey = useCallback(
    (key: KeyEvent) => {
      if (
        key.name === 'down' &&
        !key.ctrl &&
        !key.meta &&
        !key.shift &&
        stripCount > 0 &&
        draftRef.current === '' &&
        !inputMetrics.menuOpen
      ) {
        setStripIndex(0);
        return true;
      }
      const opened: Picker = matchesComposerBinding(key, 'composer.model')
        ? 'model'
        : matchesComposerBinding(key, 'composer.effort')
          ? 'effort'
          : matchesComposerBinding(key, 'composer.agent')
            ? 'agent'
            : matchesComposerBinding(key, 'composer.outputs')
              ? 'outputs'
              : null;
      if (opened === 'outputs' && outputs.length === 0) {
        onToast?.(NO_OUTPUTS);
        return true;
      }
      if (opened) setPicker(opened);
      return opened !== null;
    },
    [outputs.length, onToast, stripCount, inputMetrics.menuOpen],
  );

  // ── outputs ───────────────────────────────────────────────────────────────

  const openOutput = useCallback(
    (output: SessionOutput) => {
      if (output.url) {
        const url = output.url;
        closePicker();
        void Promise.resolve(openUrl(url)).then(
          () => onToast?.(`Opened ${url}`),
          (error: unknown) =>
            onToast?.(`Could not open ${url}: ${error instanceof Error ? error.message : String(error)}`, 'error'),
        );
        return;
      }
      if (output.path) {
        closePicker();
        onCommand('files', output.path);
      }
    },
    [openUrl, onToast, onCommand, closePicker],
  );

  const referenceOutput = useCallback(
    (output: SessionOutput) => {
      setInsert((current) => ({ text: outputReference(output), seq: (current?.seq ?? 0) + 1 }));
      closePicker();
    },
    [closePicker],
  );

  const copyOutput = useCallback(
    (output: SessionOutput) => {
      const text = output.url ?? output.path ?? output.title;
      void copyText(text).then((result) =>
        result.ok
          ? onToast?.(`Copied ${text}`)
          : onToast?.(`Copy failed: ${result.error ?? 'no clipboard tool'}. ${text}`, 'error'),
      );
    },
    [copyText, onToast],
  );

  const outputDetails = useCallback(
    (output: SessionOutput) => {
      if (!output.artifactId) {
        onToast?.(output.path ? 'A file opens in /files: press Enter.' : 'A web page has no details: press Enter to open it.');
        return;
      }
      closePicker();
      onCommand('artifacts', output.artifactId);
    },
    [onToast, onCommand, closePicker],
  );

  // ── render ────────────────────────────────────────────────────────────────

  const runtimeCommands = useMemo<readonly RuntimeCommand[]>(
    () =>
      runtimeSupports(context.capabilities, 'session.commands') ? (session.commands ?? []) : [],
    [session.commands, context.capabilities],
  );

  const queuedCount = inbox.prompts.length;
  const sendError = session.sendError;
  const errorLine = sendError
    ? `${sendError.kind}: ${sendError.message}`
    : queueError
      ? `send: ${queueError}`
      : null;

  const status: string[] = [];
  // A busy session reads these at its next step; an idle one is starting them.
  if (queuedCount > 0) status.push(`${queuedCount} ${session.isBusy ? 'steering' : 'sending'} · /queue`);
  if (session.isSending) status.push('sending');

  // Context in use, against the window of the model that answered last (or
  // the picked one): the one reading the tray adds to model and agent.
  const windowModel = (session.models ?? []).find((entry) =>
    session.picks.model
      ? entry.providerID === session.picks.model.providerID &&
        entry.modelID === session.picks.model.modelID
      : answeredBy
        ? entry.modelID === answeredBy.model &&
          (entry.providerID === answeredBy.provider || entry.provider === answeredBy.provider)
        : false,
  );
  const contextUse = contextReading(
    { messages: messages as SessionLogMessage[] },
    windowModel?.contextWindow && windowModel.contextWindow > 0 ? windowModel.contextWindow : null,
  );
  const contextLabel =
    contextUse.percent !== null
      ? `${contextUse.percent}% context`
      : contextUse.tokens > 0
        ? `${Math.round(contextUse.tokens / 1000)}k tokens`
        : '';

  const pickerWidth = Math.max(Math.min(width, 72), 24);
  const seed = restore && (!hostSeed || restore.seq > hostSeed.seq) ? restore : hostSeed;

  const tray = (
    <box
      flexDirection="row"
      justifyContent="space-between"
      height={1}
      paddingLeft={1}
      paddingRight={1}
    >
      <text fg={theme.faint} wrapMode="none">
        {trayLeft}
      </text>
      <text fg={theme.dim} wrapMode="none">
        {status.length ? <span fg={theme.busy}>{`${status.join(' · ')}  `}</span> : null}
        {outputsLine ? <span fg={theme.fg}>{'▣ '}</span> : null}
        {outputsLine ? <span fg={theme.dim}>{outputsLine}</span> : null}
        {outputsLine ? <span fg={theme.faint}>{' · '}</span> : null}
        {agentsSummary.text ? <AgentsSegment summary={agentsSummary} /> : null}
        {agentsSummary.text ? <span fg={theme.faint}>{' · '}</span> : null}
        <span fg={selection.modelIsDefault ? theme.dim : theme.fg}>{selection.modelLabel}</span>
        {selection.variant ? <span fg={theme.dim}>{`:${selection.variantLabel}`}</span> : null}
        <span fg={theme.faint}>{' · '}</span>
        <span fg={theme.dim}>{selection.agentLabel}</span>
        {contextLabel ? <span fg={theme.faint}>{' · '}</span> : null}
        {contextLabel ? (
          <span
            fg={
              (contextUse.percent ?? 0) >= 85
                ? theme.danger
                : (contextUse.percent ?? 0) >= 70
                  ? theme.busy
                  : theme.dim
            }
          >
            {contextLabel}
          </span>
        ) : null}
      </text>
    </box>
  );

  return (
    <box flexDirection="column" width={width} zIndex={1}>
      {panel}

      {picker === 'model' ? (
        <ModelPicker
          groups={selection.groups}
          models={selection.models}
          selected={session.picks.model}
          width={pickerWidth}
          onClose={closePicker}
          onUnavailable={(model) =>
            onToast?.(`${model.modelName} is turned off for this workspace.`, 'error')
          }
          onPick={(key) => {
            selection.setModel(key);
            closePicker();
          }}
        />
      ) : null}

      {picker === 'effort' ? (
        <EffortPicker
          variants={selection.variants}
          selected={selection.variant}
          width={pickerWidth}
          onClose={closePicker}
          onPick={(variant) => {
            selection.setVariant(variant);
            closePicker();
          }}
        />
      ) : null}

      {picker === 'agent' ? (
        <AgentPicker
          agents={selection.agents}
          selected={selection.agent}
          width={pickerWidth}
          onClose={closePicker}
          onPick={(name) => {
            closePicker();
            // A started session runs one agent: another one is a switch of the
            // whole session (`PUT …/agent`), never a per-prompt pick it would drop.
            if (sessionAgent && name !== sessionAgent && onSwitchAgent) return onSwitchAgent(name, draftRef.current);
            selection.setAgent(name);
          }}
        />
      ) : null}

      {picker === 'queue' ? (
        <QueuePicker
          prompts={inbox.prompts}
          width={pickerWidth}
          onClose={closePicker}
          onAction={queueAction}
        />
      ) : null}
      {picker === 'outputs' ? (
        <OutputsPicker
          outputs={outputs}
          now={Date.now()}
          width={pickerWidth}
          onClose={closePicker}
          onOpen={openOutput}
          onReference={referenceOutput}
          onCopy={copyOutput}
          onDetails={outputDetails}
        />
      ) : null}

      {errorLine ? (
        <text fg={theme.danger} wrapMode="none">
          {errorLine}
        </text>
      ) : null}

      <PromptInput
        key={sessionId}
        promptHistory={promptHistory}
        onDraft={onDraft}
        focused={focused && !blocked && stripIndex === null}
        width={width}
        placeholder={
          session.isBusy
            ? 'Type to steer · the agent reads it after its current step · / for commands'
            : 'Type a prompt · / for commands'
        }
        context={context}
        runtimeCommands={runtimeCommands}
        busy={session.isBusy}
        onSubmit={sendText}
        onCommand={runCommand}
        onStop={stop}
        onToast={onToast}
        onKey={onKey}
        onMetrics={setInputMetrics}
        onActivate={onRequestFocus}
        seed={seed}
        insert={insert}
        attachments={attachments}
        searchFiles={searchFiles}
        footer={showTray ? tray : null}
      />

      {projectId && sessionId ? (
        <AgentsStrip
          projectId={projectId}
          sessionId={sessionId}
          width={width}
          selected={focused ? stripIndex : null}
          onSelect={setStripIndex}
          onRows={setStripCount}
        />
      ) : null}
    </box>
  );
}
