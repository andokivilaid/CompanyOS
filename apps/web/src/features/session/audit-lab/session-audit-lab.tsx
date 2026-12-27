'use client';

/**
 * The session audit lab: a development-only panel on the real session page
 * that forces the states a design audit needs to see, over the saved
 * transcript, with no agent run. Open it with the "Audit lab" button at the
 * bottom right of the session page, Shift+Alt+L, or `?lab=1` in the URL.
 *
 * It writes the same stores the live stream writes (see `live-states.ts`):
 *  - injected log records (`applySessionLogEvent` puts, tombstoned on change);
 *  - the `/turn` cache, the stream status and runtime activity, for working
 *    and retry;
 *  - the parked-asks cache, for a question, a permission, a connector
 *    approval and a colleague access ask (these render with no box);
 *  - the prompt-inbox cache, for a queued, held or failed prompt.
 * Polls and the stream write those values back, so the lab re-asserts them
 * every 2 s while a state is forced. Reset puts everything back.
 */

import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef } from 'react';

import type { SessionAsk, SessionLogMessage, SessionPrompt } from '@kortix/sdk';
import { qk, useSessionStateStore, type SessionTurnObservation } from '@kortix/sdk/react';
import { Button } from '@kortix/ui/button';
import { cn } from '@kortix/ui/lib/utils';
import { floatingZ } from '@kortix/ui/lib/z-stack';

import { LAB_DEFAULTS, useAuditLabStore, type LabConfig, type LabPage, type LabQueue, type LabTurn } from './audit-lab-store';
import { failedTurn, LAB_ERRORS, queuedPrompt, retryStatus, runningWorkflow, workingTurn, type LabTarget } from './live-states';

/** The lab floats above every page layer, dialogs included: it is the tool, not the page. */
const LAB_LAYER = { zIndex: floatingZ(0) };

const REASSERT_MS = 2_000;
const LAB_TURN_TOKEN = 'audit-lab';

/** The session log's root thread and its last seq, once the log is loaded. */
function readTarget(sessionId: string): LabTarget | null {
  const log = useSessionStateStore.getState().sessionLogs[sessionId];
  if (!log) return null;
  const root = Object.values(log.threads).find((t) => t.parent_thread_id === null);
  if (!root) return null;
  const saved = (log.messages[root.thread_id] ?? []).filter((m) => !m.message_id.includes('Lab'));
  const maxSeq = saved.reduce((max, m) => (m.seq < Number.MAX_SAFE_INTEGER - 1_000_000 ? Math.max(max, m.seq) : max), 0);
  return { sessionId, rootThreadId: root.thread_id, maxSeq };
}

function put(sessionId: string, messages: SessionLogMessage[]) {
  const store = useSessionStateStore.getState();
  const rev = Date.now() * 1000;
  messages.forEach((message, i) => store.applySessionLogEvent(sessionId, { type: 'log.message', properties: { rev: rev + i, message } }));
}

function tombstone(sessionId: string, ids: string[]) {
  const store = useSessionStateStore.getState();
  const rev = Date.now() * 1000 + 500;
  ids.forEach((message_id, i) => store.applySessionLogEvent(sessionId, { type: 'log.message', properties: { message_id, rev: rev + i } }));
}

function labAsks(config: LabConfig, sessionId: string, nonce: string): SessionAsk[] {
  const base = { session_id: sessionId, surface_session_id: sessionId, session_title: null, agent_name: 'My Kortix', asked_at: new Date().toISOString(), expires_at: null };
  const asks: SessionAsk[] = [];
  if (config.question) {
    asks.push({
      ...base,
      id: `question:lab-${nonce}`,
      kind: 'question',
      request_id: `que_lab_${nonce}`,
      title: 'Which chart library should the revenue widget use?',
      question: {
        questions: [
          {
            question: 'Which chart library should the revenue widget use?',
            header: 'Chart library',
            options: [
              { label: 'Recharts', description: 'Already in package.json; composable SVG charts' },
              { label: 'Chart.js', description: 'Canvas rendering; needs the react-chartjs-2 wrapper' },
              { label: 'visx', description: 'Low-level primitives; the most code to write' },
            ],
          },
          {
            question: 'Which extras should ship with the first version?',
            header: 'Extras',
            multiple: true,
            options: [
              { label: 'CSV export', description: 'Download the visible range as a CSV file' },
              { label: 'Date range filter', description: '7d / 30d / 90d presets above the chart' },
            ],
          },
        ],
      },
    });
  }
  if (config.permission) {
    asks.push({
      ...base,
      id: `permission:lab-${nonce}`,
      kind: 'permission',
      request_id: `per_lab_${nonce}`,
      title: 'pnpm --filter api test -- jobs/queue',
      permission: { tool: 'bash', permission: 'bash', patterns: ['pnpm --filter api test -- jobs/queue'], args: { command: 'pnpm --filter api test -- jobs/queue' } },
    });
  }
  if (config.approval) {
    asks.push({ ...base, id: `approval:lab-${nonce}`, kind: 'approval', request_id: `exe_lab_${nonce}`, title: 'Send a message to #team in Slack', approval: { action: 'SLACK_SEND_MESSAGE' } });
  }
  if (config.access) {
    asks.push({
      ...base,
      id: `access:lab-${nonce}`,
      kind: 'access',
      request_id: `acc_lab_${nonce}`,
      title: 'Start Research with Slack and GitHub',
      access: { colleague: 'Research', connectors: ['slack', 'github'], secrets: ['OPENAI_API_KEY'] },
    });
  }
  return asks;
}

function labPrompts(queue: LabQueue, nonce: string): SessionPrompt[] {
  if (queue === 'none') return [];
  const now = new Date().toISOString();
  const row = (i: number, text: string, extra: Partial<SessionPrompt>): SessionPrompt => ({
    prompt_id: `prm_lab_${nonce}_${i}`,
    client_message_id: `lab_${nonce}_${i}`,
    message_id: `msg_fffffffffff${i}Lab${nonce}`,
    state: 'queued',
    reason: 'turn_active',
    text,
    full_text: text,
    attempts: 0,
    last_error: null,
    placement: 'composer',
    delivery: 'queue',
    created_at: now,
    available_at: now,
    ...extra,
  });
  if (queue === 'queued') {
    return [
      row(1, 'After that, open a PR with the doc and ping #eng-updates.', {}),
      row(2, 'Also add a changelog entry.', { reason: 'older_prompt_pending', attachments: [{ filename: 'changelog-draft.md', mime: 'text/markdown' }] }),
    ];
  }
  if (queue === 'held') return [row(1, 'After that, open a PR with the doc and ping #eng-updates.', { reason: 'held' })];
  return [row(1, 'After that, open a PR with the doc and ping #eng-updates.', { state: 'failed', reason: null, attempts: 3, last_error: 'The computer did not accept the message.' })];
}

function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="flex flex-wrap gap-1">
      {options.map((o) => (
        <Button key={o.value} variant={o.value === value ? 'secondary' : 'ghost'} onClick={() => onChange(o.value)} aria-pressed={o.value === value}>
          {o.label}
        </Button>
      ))}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-muted-foreground text-xs">{label}</span>
      {children}
    </div>
  );
}

const TURNS: { value: LabTurn; label: string }[] = [
  { value: 'saved', label: 'As saved' },
  { value: 'working', label: 'Working' },
  { value: 'retry', label: 'Retrying' },
  { value: 'idle', label: 'Idle' },
];
const QUEUES: { value: LabQueue; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'queued', label: 'Queued' },
  { value: 'held', label: 'Held after Stop' },
  { value: 'failed', label: 'Failed to send' },
];
const PAGES: { value: LabPage; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'connecting', label: 'Connecting' },
  { value: 'image', label: 'Image building' },
  { value: 'notice-stopped', label: 'Stopped' },
  { value: 'notice-failed', label: 'Start failed' },
];

/**
 * Real states for the scroll-to-latest button. Each preset forces the turn and
 * the asks the button reads (a working turn, a question card, a permission, a
 * colleague access ask), and the chat decides the button from them, as it
 * does live. A connector approval looks the same as a permission; its card
 * reads the session audit, which the lab does not write, so it has no preset. The button still shows only when the
 * transcript is scrolled up, and hides at the end.
 */
const NO_ASKS = { question: false, permission: false, approval: false, access: false } as const;
const SCROLL_PRESETS: { value: string; label: string; patch: Partial<LabConfig> }[] = [
  { value: 'idle', label: 'Idle', patch: { turn: 'idle', streaming: false, ...NO_ASKS } },
  { value: 'working', label: 'Working', patch: { turn: 'working', streaming: true, ...NO_ASKS } },
  { value: 'question', label: 'Question', patch: { turn: 'idle', streaming: false, ...NO_ASKS, question: true } },
  { value: 'permission', label: 'Permission', patch: { turn: 'idle', streaming: false, ...NO_ASKS, permission: true } },
  { value: 'access', label: 'Colleague access', patch: { turn: 'idle', streaming: false, ...NO_ASKS, access: true } },
];

function activeScrollPreset(config: LabConfig): string {
  const match = SCROLL_PRESETS.find((preset) =>
    Object.entries(preset.patch).every(([key, value]) => config[key as keyof LabConfig] === value),
  );
  return match?.value ?? 'none';
}

export function SessionAuditLab({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const { open, config, setOpen, set, reset } = useAuditLabStore();
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const injected = useRef<string[]>([]);
  const realAsks = useRef<SessionAsk[] | null>(null);
  const realPrompts = useRef<SessionPrompt[] | null>(null);

  useEffect(() => {
    if (searchParams.get('lab') === '1') setOpen(true);
  }, [searchParams, setOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.shiftKey && e.altKey && e.code === 'KeyL') {
        e.preventDefault();
        setOpen(!useAuditLabStore.getState().open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setOpen]);

  // Every config change gets fresh ids: a tombstoned id keeps its rev, so it cannot come back.
  const nonce = useMemo(() => Date.now().toString(36), [config]); // eslint-disable-line react-hooks/exhaustive-deps

  // Injected transcript records: the failed turn, then the working turn, then the queued prompt.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = () => {
      if (cancelled) return;
      const target = readTarget(sessionId);
      if (!target) {
        timer = setTimeout(apply, 500);
        return;
      }
      const messages: SessionLogMessage[] = [];
      let at = target;
      if (config.failure) {
        const failed = failedTurn(at, nonce, config.failure).messages;
        messages.push(...failed);
        at = { ...at, maxSeq: at.maxSeq + failed.length };
      }
      if (config.workflow) {
        const wf = runningWorkflow(at, nonce).messages;
        messages.push(...wf);
        at = { ...at, maxSeq: at.maxSeq + wf.length };
      }
      if (config.streaming) messages.push(...workingTurn(at, nonce).messages);
      if (config.queue === 'queued' && config.streaming) messages.push(...queuedPrompt(at, nonce).messages);
      put(sessionId, messages);
      injected.current = messages.map((m) => m.message_id);
    };
    apply();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (injected.current.length) tombstone(sessionId, injected.current);
      injected.current = [];
    };
  }, [config.failure, config.streaming, config.workflow, config.queue, nonce, sessionId]);

  // Caches and statuses, re-asserted while forced.
  useEffect(() => {
    const turnKey = qk.project.sessionTurn(projectId, sessionId);
    const asksKey = qk.project.asks(projectId);
    const promptsKey = qk.project.sessionPrompts(projectId, sessionId);
    const asks = labAsks(config, sessionId, nonce);
    const prompts = labPrompts(config.queue, nonce);
    const since = new Date().toISOString();
    const forcesTurn = config.turn !== 'saved';

    if (asks.length && realAsks.current === null) realAsks.current = queryClient.getQueryData<{ asks: SessionAsk[] }>(asksKey)?.asks ?? [];
    if (prompts.length && realPrompts.current === null) realPrompts.current = queryClient.getQueryData<SessionPrompt[]>(promptsKey) ?? [];

    const assert = () => {
      const target = readTarget(sessionId);
      if (forcesTurn && target) {
        const store = useSessionStateStore.getState();
        const working = config.turn === 'working' || config.turn === 'retry';
        const lastUser = [...(store.sessionLogs[sessionId]?.messages[target.rootThreadId] ?? [])].reverse().find((m) => m.role === 'user');
        store.setStatus(target.rootThreadId, config.turn === 'retry' ? retryStatus() : working ? { type: 'busy' } : { type: 'idle' }, 'wire');
        if (working) store.noteSessionActivity(target.rootThreadId);
        queryClient.setQueryData<SessionTurnObservation>(turnKey, {
          turns: working ? [{ turn_token: LAB_TURN_TOKEN, state: 'active', message_id: lastUser?.message_id ?? null, started_at: since, accepted_at: since }] : [],
          working: { state: working ? 'working' : 'idle', since: working ? since : null, turn_token: working ? LAB_TURN_TOKEN : null, pending_delivery: false },
          can_stop: working,
          atMs: Date.now(),
        });
      }
      if (asks.length) {
        const real = (realAsks.current ?? []).filter((a) => !a.id.includes(':lab-'));
        queryClient.setQueryData(asksKey, { asks: [...asks, ...real], total: asks.length + real.length });
      }
      if (prompts.length) queryClient.setQueryData(promptsKey, [...(realPrompts.current ?? []), ...prompts]);
    };
    assert();
    const interval = forcesTurn || asks.length || prompts.length ? setInterval(assert, REASSERT_MS) : undefined;
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [config, nonce, projectId, queryClient, sessionId]);

  const onReset = () => {
    reset();
    const target = readTarget(sessionId);
    if (target) useSessionStateStore.getState().setStatus(target.rootThreadId, { type: 'idle' }, 'wire');
    for (const key of [qk.project.sessionTurn(projectId, sessionId), qk.project.asks(projectId), qk.project.sessionPrompts(projectId, sessionId)]) {
      void queryClient.invalidateQueries({ queryKey: key });
    }
    realAsks.current = null;
    realPrompts.current = null;
  };

  if (!open) {
    return (
      <Button variant="outline" className="bg-popover fixed right-4 bottom-4 shadow-md" style={LAB_LAYER} onClick={() => setOpen(true)}>
        Audit lab
      </Button>
    );
  }
  const forced = JSON.stringify(config) !== JSON.stringify(LAB_DEFAULTS);

  return (
    <div
      role="dialog"
      aria-label="Session audit lab"
      style={LAB_LAYER}
      className="bg-popover text-popover-foreground border-border fixed right-4 bottom-4 flex max-h-[80dvh] w-80 flex-col gap-3 overflow-y-auto rounded-xl border p-3 text-sm shadow-lg"
    >
      <div className="flex items-center justify-between">
        <span className="font-medium">Audit lab</span>
        <div className="flex items-center gap-1">
          <Button variant="ghost" onClick={onReset} disabled={!forced}>
            Reset
          </Button>
          <Button size="icon" variant="ghost" onClick={() => setOpen(false)} aria-label="Close the audit lab">
            ×
          </Button>
        </div>
      </div>

      <Row label="Turn">
        <Segmented value={config.turn} options={TURNS} onChange={(turn) => set({ turn })} />
      </Row>

      <Row label="Live reply">
        <Segmented
          value={config.streaming ? 'on' : 'off'}
          options={[
            { value: 'off', label: 'Off' },
            { value: 'on', label: 'Streaming, tools running' },
          ]}
          onChange={(v) => set({ streaming: v === 'on', turn: v === 'on' && config.turn === 'saved' ? 'working' : config.turn })}
        />
      </Row>

      <Row label="Kortix workflow">
        <Segmented
          value={config.workflow ? 'on' : 'off'}
          options={[
            { value: 'off', label: 'Off' },
            { value: 'on', label: 'Running, 12 agents' },
          ]}
          onChange={(v) => set({ workflow: v === 'on', turn: v === 'on' && config.turn === 'saved' ? 'working' : config.turn })}
        />
      </Row>

      <Row label="Needs you">
        <div className="flex flex-wrap gap-1">
          {(
            [
              ['question', 'Question'],
              ['permission', 'Permission'],
              ['approval', 'Connector approval'],
              ['access', 'Colleague access'],
            ] as const
          ).map(([key, label]) => (
            <Button key={key} variant={config[key] ? 'secondary' : 'ghost'} aria-pressed={config[key]} onClick={() => set({ [key]: !config[key] })}>
              {label}
            </Button>
          ))}
        </div>
      </Row>

      <Row label="Queue">
        <Segmented value={config.queue} options={QUEUES} onChange={(queue) => set({ queue })} />
      </Row>

      <Row label="Last turn failed">
        <Segmented
          value={config.failure ?? 'none'}
          options={[{ value: 'none', label: 'No' }, ...LAB_ERRORS.map((e) => ({ value: e.key, label: e.label }))]}
          onChange={(v) => set({ failure: v === 'none' ? null : v })}
        />
      </Row>

      <Row label="Scroll button">
        <Segmented
          value={activeScrollPreset(config)}
          options={SCROLL_PRESETS}
          onChange={(value) => set(SCROLL_PRESETS.find((preset) => preset.value === value)?.patch ?? {})}
        />
        <span className="text-muted-foreground text-xs">Scroll up to see it. It hides at the end.</span>
      </Row>

      <Row label="Page state">
        <Segmented value={config.page} options={PAGES} onChange={(page) => set({ page })} />
      </Row>

      <p className={cn('text-muted-foreground text-xs')}>Shift+Alt+L toggles this panel. Nothing here reaches the server.</p>
    </div>
  );
}
