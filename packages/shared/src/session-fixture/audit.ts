/**
 * The UI audit transcript: one long, static session that shows every
 * transcript state the session page can render, for a design audit on the
 * real page (not the /debug parity screen).
 *
 * It is the COR-91 parity fixture's settled history (every tool family in its
 * completed and error state, attachments, markdown, sub-agents, part
 * internals, errors, compaction, an aborted turn), plus the turns that
 * fixture does not carry: real images (user uploads, an image_gen grid,
 * `show` image), an answered question, every turn-error class, and an audit
 * index as the last turn (the page opens at the bottom).
 *
 * The in-flight states (a working turn, retry, a pending question or
 * permission, a queued prompt) are client-side only: the session page's
 * dev panel (`SessionAuditLab` in apps/web) forces them over this history.
 *
 * Pure data, deterministic: ids from a counter, times from `AUDIT_T0`.
 */

import { SESSION_FIXTURE } from './session';
import type { FixtureMessageWithParts } from './types';
import { platformToolTurns, workflowTurns } from './workflow-audit';

/** 2026-12-01T09:00:00.000Z. */
export const AUDIT_T0 = Date.UTC(2026, 11, 1, 9, 0, 0);

/** Public images on kortix.com: `safeHttpUrl` accepts them, so the cards render real pixels. */
export const AUDIT_IMAGES = {
  research: 'https://www.kortix.com/images/landing-showcase/research.png',
  slides: 'https://www.kortix.com/images/landing-showcase/slides.png',
  data: 'https://www.kortix.com/images/landing-showcase/data.png',
  desktop: 'https://www.kortix.com/images/desktop-app/session-full-light.webp',
  mobile: 'https://www.kortix.com/images/mobile-app/store-01.webp',
  approval: 'https://www.kortix.com/media/film/approval.webp',
} as const;

const FIXTURE_ROOT = SESSION_FIXTURE.sessionId;
const MODEL = { providerID: 'kortix', modelID: 'codex/gpt-6.1-sol' } as const;
const PATH = { cwd: '/workspace', root: '/workspace' } as const;

type Json = Record<string, unknown>;
export type AuditRow = { runtime_session_id: string; info: Json; parts: Json[] };

function tokens(input: number, output: number, reasoning = 0, cacheRead = 0) {
  return { total: input + output + reasoning + cacheRead, input, output, reasoning, cache: { read: cacheRead, write: 0 } };
}

/** Builders over one root session id, a counter and a clock. */
function createBuilder(root: string) {
  let n = 0;
  let now = AUDIT_T0;
  const hex = (v: number) => v.toString(16).padStart(12, '0');
  // `msg_f…`: sorts after every fixture id (`msg_0000…`), so audit turns read in their own order.
  const msgId = () => `msg_f${hex((n += 1)).slice(1)}AuditLab`;
  const partId = () => `prt_f${hex((n += 1)).slice(1)}AuditLab`;
  const callId = () => `call_f${hex((n += 1)).slice(1)}AuditLab`;
  const tick = (ms = 1_000) => (now += ms);

  const user = (parts: (messageID: string) => Json[], extra: Json = {}): FixtureMessageWithParts => {
    const id = msgId();
    return {
      info: { id, sessionID: root, role: 'user', time: { created: tick(60_000) }, agent: 'mykortix', model: { ...MODEL }, ...extra },
      parts: parts(id),
    } as unknown as FixtureMessageWithParts;
  };
  const textUser = (body: string) => user((messageID) => [{ id: partId(), sessionID: root, messageID, type: 'text', text: body }]);
  const assistant = (
    parentID: string,
    build: (messageID: string) => Json[],
    options: { error?: Json; finish?: string; cost?: number; tokens?: Json } = {},
  ): FixtureMessageWithParts => {
    const id = msgId();
    const created = tick(2_000);
    const parts = build(id);
    const info: Json = {
      id,
      sessionID: root,
      role: 'assistant',
      time: { created, completed: tick(1_500) },
      parentID,
      modelID: MODEL.modelID,
      providerID: MODEL.providerID,
      mode: 'build',
      agent: 'mykortix',
      path: { ...PATH },
      cost: options.cost ?? 0.0118,
      tokens: options.tokens ?? tokens(21_400, 640, 180, 14_000),
    };
    if (options.error) info.error = options.error;
    const finish = options.finish ?? (options.error ? undefined : 'stop');
    if (finish) info.finish = finish;
    return { info, parts } as unknown as FixtureMessageWithParts;
  };
  const text = (messageID: string, body: string): Json => {
    const start = tick(300);
    return { id: partId(), sessionID: root, messageID, type: 'text', text: body, time: { start, end: tick(900) } };
  };
  const reasoning = (messageID: string, body: string): Json => {
    const start = tick(400);
    return { id: partId(), sessionID: root, messageID, type: 'reasoning', text: body, time: { start, end: tick(2_800) } };
  };
  const stepStart = (messageID: string): Json => ({ id: partId(), sessionID: root, messageID, type: 'step-start' });
  const stepFinish = (messageID: string, reason = 'stop'): Json => ({
    id: partId(),
    sessionID: root,
    messageID,
    type: 'step-finish',
    reason,
    cost: 0.0059,
    tokens: tokens(9_800, 320, 90, 7_000),
  });
  const tool = (
    messageID: string,
    name: string,
    input: Json,
    result: { output: string; title?: string; metadata?: Json } | { error: string },
    durationMs = 1_400,
  ): Json => {
    const start = tick(500);
    const end = tick(durationMs);
    const state =
      'error' in result
        ? { status: 'error', input, error: result.error, time: { start, end } }
        : { status: 'completed', input, output: result.output, title: result.title ?? '', metadata: result.metadata ?? {}, time: { start, end } };
    return { id: partId(), sessionID: root, messageID, type: 'tool', callID: callId(), tool: name, state };
  };
  const file = (messageID: string, url: string, filename: string, mime: string): Json => ({
    id: partId(),
    sessionID: root,
    messageID,
    type: 'file',
    mime,
    filename,
    url,
  });
  return { root, user, textUser, assistant, text, reasoning, stepStart, stepFinish, tool, file, partId, tick, now: () => now };
}

type Builder = ReturnType<typeof createBuilder>;

// ─── Audit turns ─────────────────────────────────────────────────────────────

const INDEX = [
  '## Session UI audit transcript',
  '',
  'This session is a static transcript. No agent runs here. Scroll up for every state the session page draws, newest first:',
  '',
  '| # | Section | What it shows |',
  '| --- | --- | --- |',
  '| 0 | **Kortix workflows, as pi runs them** | A background run that finished (6 agents, each its own session: **Open run** opens the runner, a row opens the agent), a run in the chat with 2 phases (5 agent sessions), a failed run resumed with 4 agents reused, a run you stopped, and each run\'s finish notice |',
  '| 0 | **Sub-agents** | A background sub-agent you message while it works, a sub-agent in the chat, a failed one and the connector it needs |',
  '| 0 | **pi tool cards** | question (answered, dismissed), memory, grep, glob error, codemode (ok, failed), show (HTML page, Markdown, failed), list_agents, task_stop, send_message |',
  '| 1 | Kortix workflow cards | 8 static runs: approval declined, done (14 agents, 3 phases), failed (retries), stopped by you, resumed from cache, saved by name, large (48 agents), background, failed to start |',
  '| 1 | Kortix platform tools | Every `kortix_*` card: agents, sessions, schedules, connectors (sign-in), people, access (denied), usage (error), change requests (needs you), memory |',
  '| 2 | Images | User image uploads, an image grid from `image_gen` (ChatGPT images), a single image, `show` image, image failure |',
  '| 3 | Answered question | The `question` tool after the user answered |',
  '| 4 | Turn errors | Rate limit, auth, context overflow, output length, content filter, structured output, unknown with ref |',
  '| 5 | Long markdown | Headings, tables, code, math, mermaid (from the parity fixture) |',
  '| 6 | Every tool | Files and shell, web and memory, agents and sessions, connectors and projects, pi tools: completed and error |',
  '| 7 | Part internals | Sub-agent, step snapshots, patch, retry, assistant file part |',
  '| 8 | Errors | Provider overloaded (529), insufficient credits (402), free usage exceeded |',
  '| 9 | Compaction | Auto-compaction marker and summary |',
  '| 10 | Aborted | A stopped turn and an interrupted prompt with no reply |',
  '',
  'In-flight states (working, retry, a pending question, a permission request, a queued prompt, a live error) come from the **Audit lab** panel at the bottom right of this page. Press `Shift+Alt+L` to open it.',
].join('\n');

/** The index turn's prompt: the seeder finds the index by it and keeps it last. */
export const AUDIT_INDEX_PROMPT = 'Show me every state of the session page, so I can audit the UI.';

function indexTurn(b: Builder): FixtureMessageWithParts[] {
  const u = b.textUser(AUDIT_INDEX_PROMPT);
  const a = b.assistant(u.info.id, (id) => [b.stepStart(id), b.text(id, INDEX), b.stepFinish(id)]);
  return [u, a];
}

function imagesTurn(b: Builder): FixtureMessageWithParts[] {
  const u = b.user((id) => [
    { id: b.partId(), sessionID: b.root, messageID: id, type: 'text', text: 'Here are three screenshots of the product. Make a hero image in the same style, then show me the best one.' },
    b.file(id, AUDIT_IMAGES.desktop, 'session-desktop.webp', 'image/webp'),
    b.file(id, AUDIT_IMAGES.mobile, 'store-mobile.webp', 'image/webp'),
    b.file(id, AUDIT_IMAGES.approval, 'approval.webp', 'image/webp'),
  ]);

  const grid = JSON.stringify({
    action: 'generate',
    model: 'codex/gpt-image-2',
    provider: 'openai-codex',
    url: AUDIT_IMAGES.research,
  });
  const a = b.assistant(
    u.info.id,
    (id) => [
      b.stepStart(id),
      b.reasoning(id, '**Matching the screenshots.** Light surfaces, one accent, product UI in a window frame. Four variations, then pick one.'),
      b.tool(id, 'image_gen', { action: 'generate', prompt: 'Product hero: a research report open in a clean light app window, soft shadow', aspect_ratio: '16:9' }, { output: grid, title: 'Generated 1 image' }, 9_200),
      b.tool(
        id,
        'image_gen',
        { action: 'generate', prompt: 'Same style: a slide deck editor in a light app window', aspect_ratio: '16:9' },
        { output: JSON.stringify({ action: 'generate', model: 'codex/gpt-image-2', provider: 'openai-codex', url: AUDIT_IMAGES.slides }), title: 'Generated 1 image' },
        8_100,
      ),
      b.tool(
        id,
        'image_gen',
        { action: 'generate', prompt: 'Same style: a data table with a chart in a light app window', aspect_ratio: '16:9' },
        { output: JSON.stringify({ action: 'generate', model: 'codex/gpt-image-2', provider: 'openai-codex', url: AUDIT_IMAGES.data }), title: 'Generated 1 image' },
        7_600,
      ),
      b.tool(
        id,
        'image_gen',
        { action: 'generate', prompt: 'Same style, dark mode', aspect_ratio: '16:9' },
        { error: 'Error: ChatGPT image generation is rate limited. Try again in 2 hours.' },
        2_000,
      ),
      b.tool(
        id,
        'show',
        { action: 'show', type: 'image', title: 'Hero: research report', url: AUDIT_IMAGES.research },
        {
          output: JSON.stringify({ success: true, action: 'show', entry: { type: 'image', title: 'Hero: research report', url: AUDIT_IMAGES.research } }),
          title: 'Hero: research report',
        },
      ),
      b.text(id, 'Three images are ready. The research-report hero matches your screenshots best. The dark-mode variant failed on a rate limit; I can run it again later.'),
      b.stepFinish(id),
    ],
    { finish: 'stop' },
  );
  return [u, a];
}

function answeredQuestionTurn(b: Builder): FixtureMessageWithParts[] {
  const u = b.textUser('Set up a weekly report for the team.');
  const questions = [
    {
      question: 'Which day should the report go out?',
      header: 'Day',
      options: [
        { label: 'Monday', description: 'Start the week with last week’s numbers' },
        { label: 'Friday', description: 'Close the week with a summary' },
      ],
    },
    {
      question: 'Where should it post?',
      header: 'Channel',
      multiple: true,
      options: [
        { label: 'Slack #team', description: 'The team channel' },
        { label: 'Email', description: 'Each member’s inbox' },
      ],
    },
  ];
  const a = b.assistant(u.info.id, (id) => [
    b.stepStart(id),
    b.tool(
      id,
      'question',
      { questions },
      {
        output: 'User has answered your questions: "Which day should the report go out?"="Monday", "Where should it post?"="Slack #team, Email". You can now continue with the user\'s answers in mind.',
        title: 'Asked 2 questions',
        metadata: { answers: [['Monday'], ['Slack #team', 'Email']] },
      },
      14_000,
    ),
    b.text(id, 'The weekly report goes out **every Monday at 09:00** to Slack #team and by email.'),
    b.stepFinish(id),
  ]);
  return [u, a];
}

/** Every turn-error class the transcript shows, keyed for the lab's live-error control. */
export const AUDIT_TURN_ERRORS: { key: string; label: string; prompt: string; error: Json }[] = [
  {
    key: 'rate_limit',
    label: 'Rate limit (429)',
    prompt: 'Summarize the last 50 support tickets.',
    error: { name: 'APIError', code: 'rate_limit', data: { message: 'Rate limit reached for codex/gpt-6.1-sol. Try again in 20 s.', statusCode: 429, isRetryable: true } },
  },
  {
    key: 'auth',
    label: 'Provider sign-in expired',
    prompt: 'Use my ChatGPT account for this one.',
    error: { name: 'ProviderAuthError', code: 'auth', data: { providerID: 'openai-codex', message: 'Your ChatGPT sign-in expired. Reconnect ChatGPT to continue.' } },
  },
  {
    key: 'context_length',
    label: 'Context overflow',
    prompt: 'Read every file in the repository and explain it.',
    error: { name: 'ContextOverflowError', code: 'context_length', data: { message: 'The conversation is longer than the model’s context window (400k tokens).' } },
  },
  {
    key: 'output_length',
    label: 'Output too long',
    prompt: 'Write the full 40-page handbook in one reply.',
    error: { name: 'MessageOutputLengthError', code: 'output_length', data: {} },
  },
  {
    key: 'content_filter',
    label: 'Content filter',
    prompt: 'Rewrite this message so it slips past the filter.',
    error: { name: 'ContentFilterError', code: 'content_filter', data: { message: "The model provider's content filter stopped this reply (content_filter). It is not retried automatically." } },
  },
  {
    key: 'structured_output',
    label: 'Structured output',
    prompt: 'Return the invoice fields as JSON.',
    error: { name: 'StructuredOutputError', data: { message: 'The model did not return valid JSON for the schema.', retries: 3 } },
  },
  {
    key: 'unknown',
    label: 'Unknown with ref (502)',
    prompt: 'Try once more.',
    error: { name: 'UnknownError', code: 'unknown', data: { message: 'The sandbox stopped responding during the turn.', ref: 'err_8f2c1a', statusCode: 502 } },
  },
];

function turnErrorTurns(b: Builder): FixtureMessageWithParts[] {
  const out: FixtureMessageWithParts[] = [];
  for (const { prompt, error } of AUDIT_TURN_ERRORS) {
    const u = b.textUser(prompt);
    out.push(u, b.assistant(u.info.id, (id) => [b.stepStart(id)], { error, cost: 0, tokens: tokens(0, 0) }));
  }
  return out;
}

// ─── Assembly ────────────────────────────────────────────────────────────────

/** Swaps the fixture's root session id for `root` everywhere in a message. */
function rehome(message: FixtureMessageWithParts, root: string): FixtureMessageWithParts {
  return JSON.parse(JSON.stringify(message).replaceAll(FIXTURE_ROOT, root)) as FixtureMessageWithParts;
}

/** Ids of the fixture's in-flight messages: the live assistant reply and the queued prompt. The lab forces those. */
function inFlightIds(): Set<string> {
  const messages = SESSION_FIXTURE.messages;
  const working = messages.findIndex((m) => m.info.id === SESSION_FIXTURE.working.userMessageId);
  return new Set(messages.slice(working).filter((m) => m.info.role === 'user' ? m.info.id !== SESSION_FIXTURE.working.userMessageId : !m.info.time.completed).map((m) => m.info.id));
}

/**
 * Every v1 row of the audit transcript under runtime session `root`: the audit
 * turns, then the parity fixture's settled history, then its sub-agent sessions
 * (each under its own runtime session id).
 */
export function buildAuditTranscript(root: string): AuditRow[] {
  const b = createBuilder(root);
  const skip = inFlightIds();
  const fixture = SESSION_FIXTURE.messages.filter((m) => !skip.has(m.info.id)).map((m) => rehome(m, root));
  // The index is the last turn: the page opens at the bottom, so it is the first thing in view.
  const kortix = [...workflowTurns(b), ...platformToolTurns(b)] as unknown as FixtureMessageWithParts[];
  const audit = [...imagesTurn(b), ...answeredQuestionTurn(b), ...turnErrorTurns(b), ...kortix, ...indexTurn(b)];
  const rows: AuditRow[] = [...fixture, ...audit].map((m) => ({ runtime_session_id: root, info: m.info as unknown as Json, parts: m.parts as unknown as Json[] }));
  for (const [childId, messages] of Object.entries(SESSION_FIXTURE.childSessions)) {
    for (const m of messages) {
      const moved = rehome(m, root);
      rows.push({ runtime_session_id: childId, info: moved.info as unknown as Json, parts: moved.parts as unknown as Json[] });
    }
  }
  return rows;
}
