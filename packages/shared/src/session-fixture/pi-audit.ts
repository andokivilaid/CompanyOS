/**
 * The pi half of the UI audit transcript: Kortix workflow runs and sub-agents
 * exactly as pi stores them (`kortix.session/2` records), with the runner and
 * agent sessions they start.
 *
 * The shapes copy a real local workflow run: the chat's `workflow` call carries
 * the run in `ext.pi.data.details` and, for a background run, only a link to its
 * runner session; the runner session's own `workflow` call carries every agent
 * with its `sessionId`; each agent is a session of its own; the runner's end
 * reaches the chat as the platform's "A background subagent you started has
 * finished" prompt. Every value here is synthetic.
 *
 * Pure data, deterministic: ids from counters and the root session id, times
 * from `t0`.
 */

type Json = Record<string, unknown>;

/** One `kortix.session/2` message as pi writes it. */
export type PiRecord = Json & { message_id: string; thread_id: string; seq: number; role: 'user' | 'assistant' | 'system'; created_at: string };

/** A session another session started: a workflow runner, a workflow agent or a sub-agent. */
export interface PiAuditChild {
  /** The project session id. */
  sessionId: string;
  /** Its runtime session id: its log's root thread. */
  threadId: string;
  /** The project session id of the session that started it. */
  parentSessionId: string;
  /** The workspace agent it ran as (`agent_name`). */
  agent: string;
  /** The stored row status. */
  status: 'stopped' | 'failed';
  /** How its last turn ended, for the session board: `completed` (with a result), `failed`, or a requested `stopped`. */
  ended: 'completed' | 'failed' | 'stopped';
  /** `custom_name`: what every surface calls it. */
  name: string;
  /** The handle its parent gave it (a sub-agent), else none. */
  handle?: string;
  /** Its first prompt. */
  prompt: string;
  /** The first lines of its last answer (`result_excerpt`). */
  excerpt: string;
  createdAt: string;
  endedAt: string;
  messages: PiRecord[];
}

export interface PiAuditSection {
  /** Messages on the audit session's own thread, in order, seq from 1. */
  root: PiRecord[];
  children: PiAuditChild[];
}

const PRODUCER = { harness: 'pi', harness_version: '1.4.0', adapter_version: '1.2.0' } as const;
const MODEL = { model: 'codex/gpt-6.1-sol', provider: 'kortix' } as const;
const PI_VERSION = '1.4.0';
const DRIVE = '/Users/alex/From sessions';

const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');
const iso = (ms: number) => new Date(ms).toISOString();

interface Ids {
  message: () => string;
  call: () => string;
  native: () => string;
  key: () => string;
}

function idSource(seed: string): Ids {
  let m = 0;
  let c = 0;
  let k = 0;
  return {
    message: () => `msg_pi${seed}${hex(++m, 6)}AuditLab`,
    call: () => `call_${seed}${hex(++c, 24)}`,
    native: () => hex(0x9a000000 + ++c, 8),
    key: () => hex(++k * 2654435761, 16).repeat(4).slice(0, 64),
  };
}

/** A wall clock that moves forward as the conversation does. */
class Clock {
  constructor(public now: number) {}
  tick(ms: number) {
    this.now += ms;
    return this.now;
  }
}

/** One tool call of an assistant step. */
interface ToolSpec {
  name: string;
  kind: string;
  input: unknown;
  /** The tool's text output. */
  out?: string;
  /** The tool's error: the call failed. */
  err?: string;
  /** pi's display details (`ext.pi.data.details`). */
  details?: Json;
  ms?: number;
}

interface StepSpec {
  reasoning?: string;
  text?: string;
  tools?: ToolSpec[];
  finish?: 'stop' | 'tool_calls';
  /** The step ended on an error (a turn error) or a stop. */
  status?: 'complete' | 'error' | 'aborted';
  error?: { code: string; message: string };
  /** Model time before the first block, in ms. */
  thinkMs?: number;
}

/** One thread of one session, written the way pi's journal writes it. */
class Thread {
  readonly records: PiRecord[] = [];
  private lastUser: string | null = null;
  private usageSeed = 0;

  constructor(
    private readonly ids: Ids,
    readonly threadId: string,
    readonly agent: string,
    readonly clock: Clock,
  ) {}

  private base(role: PiRecord['role'], kind: 'turn' | 'context', createdAt: number): PiRecord {
    return {
      v: 1,
      schema: 'kortix.session/2',
      message_id: role === 'system' ? `pi:${this.ids.native()}` : this.ids.message(),
      thread_id: this.threadId,
      seq: this.records.length + 1,
      role,
      kind,
      status: 'complete',
      in_context: true,
      created_at: iso(createdAt),
      producer: { ...PRODUCER },
    };
  }

  /** The system prompt pi stores first. */
  context(text: string) {
    const at = this.clock.tick(50);
    const record = this.base('system', 'context', at);
    this.records.push({ ...record, model: null, usage: null, finish: null, error: null, completed_at: iso(at), blocks: [{ id: `${record.message_id}-n0`, type: 'text', text }] });
  }

  /** A prompt: the person's, or one the platform delivers (`synthetic`). */
  user(text: string, options: { synthetic?: boolean; waitMs?: number } = {}): string {
    const at = this.clock.tick(options.waitMs ?? 45_000);
    const record = this.base('user', 'turn', at);
    this.records.push({
      ...record,
      agent: this.agent,
      model: { ...MODEL },
      usage: null,
      finish: null,
      error: null,
      completed_at: iso(at),
      blocks: [{ id: `${record.message_id}-p0`, type: 'text', text, ...(options.synthetic ? { synthetic: true } : {}) }],
    });
    this.lastUser = record.message_id;
    return record.message_id;
  }

  /** One model step: reasoning, text, then its tool calls, each with its result. */
  step(spec: StepSpec) {
    const start = this.clock.tick(spec.thinkMs ?? 2_400);
    const record = this.base('assistant', 'turn', start);
    const blocks: Json[] = [];
    const id = () => `${record.message_id}-p${blocks.length}`;
    if (spec.reasoning) {
      blocks.push({ id: id(), type: 'reasoning', text: spec.reasoning, ext: { pi: { version: PI_VERSION, data: { thinkingSignature: 'reasoning_content' } } } });
    }
    if (spec.text) {
      this.clock.tick(1_800);
      blocks.push({ id: id(), type: 'text', text: spec.text });
    }
    for (const tool of spec.tools ?? []) {
      const began = this.clock.tick(300);
      const ended = this.clock.tick(tool.ms ?? 1_200);
      const failed = tool.err !== undefined;
      blocks.push({
        id: id(),
        type: 'tool_call',
        call_id: this.ids.call(),
        name: tool.name,
        kind: tool.kind,
        input: tool.input,
        ...(failed ? {} : { title: tool.name }),
        status: failed ? 'error' : 'complete',
        result: failed
          ? { error: { message: tool.err }, content: [{ type: 'text', text: tool.err }], is_error: true }
          : { content: [{ type: 'text', text: tool.out ?? '(no output)' }], is_error: false },
        started_at: iso(began),
        ended_at: iso(ended),
        ...(tool.details || failed ? { ext: { pi: { version: PI_VERSION, native_id: this.ids.native(), data: { details: tool.details ?? {} } } } } : {}),
      });
    }
    const end = this.clock.tick(600);
    const hasTools = (spec.tools?.length ?? 0) > 0;
    const n = ++this.usageSeed;
    this.records.push({
      ...record,
      status: spec.status ?? 'complete',
      agent: this.agent,
      model: { api: 'openai-chat', ...MODEL },
      usage: { input: 900 + ((n * 733) % 3_100), output: 40 + ((n * 211) % 700), reasoning: spec.reasoning ? 20 : 0, cache_read: 30_000 + n * 1_024, cache_write: 0 },
      finish: spec.status === 'aborted' ? 'aborted' : spec.status === 'error' ? 'error' : (spec.finish ?? (hasTools ? 'tool_calls' : 'stop')),
      error: spec.error ?? null,
      reply_to: this.lastUser,
      completed_at: iso(end),
      blocks,
    });
  }
}

// ─── Tool outputs that read like pi's ────────────────────────────────────────

const skill = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: "${description}"\n---\n\n<skill name="${name}">\n${body}\n</skill>`;

const DESIGN_SKILL = skill(
  'kortix-design',
  'Load before composing or reviewing an interface, writing UI copy, or choosing layout, visual style, and motion.',
  '# Kortix Design\n\nBuild simple, calm, clean interfaces with an obvious purpose and next action. A requested theme, brand, colour or mood overrides the defaults; apply these rules within that style.\n\n## Layout\n- One idea per section. One primary action per view.\n- Align text to one shared edge.\n\n## Check before you hand off\n- Desktop 1280px and phone 375px, no horizontal overflow.\n- Every control works with the keyboard.',
);
const DRIVES_SKILL = skill(
  'kortix-drives',
  'Read or save durable files, route personal and shared memory, find Drive context, or resolve sync conflicts.',
  '<overview>\nDrive is the durable versioned folder tree, synced with the app and other mounted sessions within seconds. `/workspace` lasts for this session only.\n</overview>\n\n<deliverables>\nSave files the person keeps with `kortix drive put <local> "~/From sessions/<session title>/<file>"`, then name the Drive path.\n</deliverables>',
);
const RESEARCH_SKILL = skill(
  'kortix-research',
  'Research a question on the web: search, read primary sources, and cite every claim.',
  '# Research\n\n1. Search with 2–3 phrasings.\n2. Read the primary source, never only the snippet.\n3. Every number gets its URL and its date.',
);
const DRIVE_README =
  '# Files in this session\n\nFolders of this workspace’s Files, synced both ways within seconds with the Kortix web app and every other session that mounts them.\n\n| Path | Folder | Access |\n| --- | --- | --- |\n| /drives/me | /Users/alex (the person’s own folder) | read-write |\n| /drives/shared/Brand | /Shared/Brand | read-only |';

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** Direction 3 of the landing pages, small enough to show inline (`show` type `html`). */
const MINIMAL_LANDING_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Brightline Coffee · Minimal subscription</title>
<style>
:root{--ink:#1f1a17;--muted:#6f6660;--line:#e8e2dc;--brand:#7a4b2a;--paper:#fbf9f6}
*{box-sizing:border-box}body{margin:0;font:16px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--paper)}
header,main,footer{max-width:68rem;margin:0 auto;padding:0 1.5rem}
header{display:flex;justify-content:space-between;align-items:center;height:4.5rem;border-bottom:1px solid var(--line)}
.logo{font-weight:600;letter-spacing:-.01em}.nav a{color:var(--muted);text-decoration:none;margin-left:1.5rem;font-size:.95rem}
.hero{display:grid;grid-template-columns:1.1fr .9fr;gap:3rem;align-items:center;padding:6rem 0 5rem}
.eyebrow{color:var(--brand);font-size:.85rem;font-weight:600;letter-spacing:.04em;text-transform:uppercase}
h1{font-size:clamp(2.4rem,5vw,4rem);line-height:1.05;letter-spacing:-.03em;margin:.5rem 0 1rem;font-weight:600}
p.lead{color:var(--muted);font-size:1.15rem;max-width:30rem}
.cta{display:inline-flex;margin-top:1.5rem;background:var(--ink);color:#fff;border:0;border-radius:.5rem;padding:.8rem 1.25rem;font-size:1rem;cursor:pointer}
.shot{aspect-ratio:4/5;border-radius:1rem;background:radial-gradient(120% 90% at 30% 20%,#e9d8c6,#b9845c 60%,#5b3620);position:relative}
.shot span{position:absolute;bottom:1rem;left:1rem;background:#fff;border-radius:.5rem;padding:.35rem .6rem;font-size:.8rem;color:var(--muted)}
.plans{display:grid;grid-template-columns:repeat(3,1fr);gap:1rem;padding:0 0 5rem}
.plan{border:1px solid var(--line);border-radius:.75rem;padding:1.25rem;background:#fff}
.plan b{display:block;font-size:1.6rem;margin:.25rem 0}.plan small{color:var(--muted)}
footer{color:var(--muted);font-size:.85rem;padding-bottom:2rem}
@media (max-width:720px){.hero{grid-template-columns:1fr;padding:3rem 0}.plans{grid-template-columns:1fr}.nav{display:none}}
</style></head>
<body>
<header><div class="logo">Brightline Coffee</div><nav class="nav"><a href="#plans">Plans</a><a href="#">Roasts</a><a href="#">Gifts</a></nav></header>
<main>
<section class="hero"><div><div class="eyebrow">Spring 2027</div><h1>Fresh coffee,<br>on your schedule.</h1><p class="lead">Pick a roast, pick how often. We roast on Monday and ship the same day. Pause or skip any month.</p><button class="cta" onclick="this.textContent='Sample only: no order placed'">Start your plan</button></div>
<div class="shot" role="img" aria-label="Product photo placeholder"><span>Product photo (sample)</span></div></section>
<section class="plans" id="plans">
<div class="plan"><small>Starter</small><b>$24</b><small>1 bag a month · sample price</small></div>
<div class="plan"><small>Most popular</small><b>$34</b><small>2 bags a month · sample price</small></div>
<div class="plan"><small>Office</small><b>$89</b><small>6 bags a month · sample price</small></div>
</section>
</main>
<footer>Prices and copy are sample content for review.</footer>
</body></html>`;

/** The `kortix_*` card JSON a platform tool returns. */
const card = (tool: string, action: string, cardBody: Json, extra: Json = {}) => json({ ok: true, tool, action, card: cardBody, ...extra });

// ─── The sessions this section starts ────────────────────────────────────────

interface Ctx {
  rootSessionId: string;
  rootThreadId: string;
  seed: string;
  ids: Ids;
  children: PiAuditChild[];
  childCount: number;
}

/** A child session's ids: stable for one audit session, so a re-seed updates the same rows. */
function nextChildIds(ctx: Ctx) {
  const n = ++ctx.childCount;
  return {
    sessionId: `${ctx.seed}-a0d1-4000-8000-${hex(n, 12)}`,
    threadId: `ses_pi${ctx.seed}a0d1${hex(n, 12)}`,
  };
}

interface ChildSpec {
  parentSessionId: string;
  agent: string;
  name: string;
  handle?: string;
  prompt: string;
  startMs: number;
  ended: PiAuditChild['ended'];
  status?: PiAuditChild['status'];
  /** Writes the conversation after the system context and the first prompt. */
  write: (thread: Thread) => void;
  system?: string;
}

const KORTIX_SYSTEM =
  'You are a **Kortix general knowledge worker** for **Brightline Coffee**.\n\nYou are hands-on: you read, edit, run, search, fetch, and ship. The session you are in is an isolated sandbox with its own `/workspace`, so you can install, experiment and recover freely. Only files you save to Drive outlive it.';
const MYKORTIX_SYSTEM =
  '# You are My Kortix\n\nYou are My Kortix: the one agent this person talks to in this workspace. Every other agent is a colleague you bring in for them. You do it yourself, or you hand it to the right agent, and you come back with the result.';

function addChild(ctx: Ctx, spec: ChildSpec): PiAuditChild {
  const { sessionId, threadId } = nextChildIds(ctx);
  const clock = new Clock(spec.startMs);
  const thread = new Thread(idSource(hex(ctx.childCount, 4)), threadId, spec.agent, clock);
  thread.context(spec.system ?? (spec.agent === 'mykortix' ? MYKORTIX_SYSTEM : KORTIX_SYSTEM));
  thread.user(spec.prompt, { waitMs: 10 });
  spec.write(thread);
  const lastText = [...thread.records]
    .reverse()
    .flatMap((r) => ((r.blocks as Json[]) ?? []).filter((b) => b.type === 'text'))
    .map((b) => String(b.text))[0];
  const child: PiAuditChild = {
    sessionId,
    threadId,
    parentSessionId: spec.parentSessionId,
    agent: spec.agent,
    status: spec.status ?? (spec.ended === 'failed' ? 'failed' : 'stopped'),
    ended: spec.ended,
    name: spec.name,
    ...(spec.handle ? { handle: spec.handle } : {}),
    prompt: spec.prompt,
    excerpt: (lastText ?? '').slice(0, 280),
    createdAt: iso(spec.startMs),
    endedAt: iso(clock.now),
    messages: thread.records,
  };
  ctx.children.push(child);
  return child;
}

/** The prompt the platform delivers when a background sub-agent or workflow runner ends. */
function finishNotice(child: PiAuditChild, status: 'completed' | 'failed' | 'stopped', result: string): string {
  const failed = status === 'failed';
  return [
    'A background subagent you started has finished. This message is from the platform, not from the user.',
    `task_id: ${child.sessionId}`,
    `status: ${status}`,
    '',
    '<kortix_system type="session-report" source="subagent">',
    '<session-report>',
    `<session-id>${child.sessionId}</session-id>`,
    `<status>${failed ? 'FAILED' : 'COMPLETE'}</status>`,
    `<project>${child.agent}</project>`,
    `<prompt>${child.name}</prompt>`,
    '<result>',
    failed ? `<task_error>\n${result}\n</task_error>` : `<task_result>\n${result}\n</task_result>`,
    '</result>',
    '</session-report>',
    '</kortix_system>',
    '',
    `The person has not seen this report: relay what matters. Say what finished and what still runs, its findings as specific facts, anything it corrects, and where its evidence is. To send this subagent a follow-up, call \`agent\` with task_id ${child.sessionId}. To read its whole transcript: \`kortix sessions log ${child.sessionId}\`.`,
  ].join('\n');
}

function workflowStarted(runId: string, runner: string) {
  return [
    '<workflow_started>',
    `The workflow runs in the background in its runner session ${runner}. Its result arrives in this session as a new message ("A background subagent you started has finished") when the run ends, also after your turn has ended.`,
    'The person can keep talking to you, and stopping your turn does not stop the run: only its card\'s Stop or task_stop on the runner session stops it.',
    'Do not poll or wait for it. End your turn now. The run\'s card in this chat shows its live status (agents, progress, time), so write no progress or "running…" line about it: at most one sentence on what comes back when it ends.',
    '</workflow_started>',
    `run_id: ${runId} (if it stops or fails, launch the workflow again: it resumes this run)`,
    `runner_session_id: ${runner}`,
  ].join('\n');
}

function runnerPrompt(title: string, runId: string, script: string, maxAgents: number, mode: 'start' | 'resume') {
  const handoff = JSON.stringify({ run_id: runId, mode, title, script, max_agents: maxAgents, planned: maxAgents });
  return [
    'You are a workflow runner: a Kortix session that runs one workflow for another session and reports its result.',
    'Your first message hands over that workflow. Call the workflow tool once with { "script": "" }: it reads the workflow from your message; pass nothing else. Do not do the work yourself, and do not start other agents.',
    'When the call returns, your final message is its whole text output, unchanged, with nothing before or after it.',
    '',
    `Run the workflow "${title}" this message hands over: call the workflow tool with { "script": "" }.`,
    '',
    `<workflow_handoff chars="${handoff.length}">`,
    handoff,
    '</workflow_handoff>',
  ].join('\n');
}

/** The workflow result a runner returns: one report per agent, as a JSON array. */
const workflowResult = (reports: string[], tail: string) => `<workflow_result>\n${JSON.stringify(reports, null, 2)}\n</workflow_result>\n${tail}`;

// ─── A. Background workflow that finished (the real run's shape) ─────────────

const LANDING_DIRECTIONS = [
  { label: 'Sunrise editorial', theme: 'warm cream paper, big serif headline, one hero photo slot, calm long-form story', tone: 'editorial' },
  { label: 'Bold menu board', theme: 'chalkboard black, hand-lettered type, prices as the hero, playful stickers', tone: 'playful' },
  { label: 'Minimal subscription', theme: 'white space, one product shot, a single "Start your plan" button, quiet grid', tone: 'minimal' },
  { label: 'Origin map', theme: 'an illustrated map of the six farms, each pin opens its story, earthy greens', tone: 'story' },
  { label: 'Spring bloom', theme: 'pastel florals, seasonal drinks carousel, soft rounded cards', tone: 'seasonal' },
  { label: 'Night roast', theme: 'dark mode, neon accent, late-hours menu and a playlist widget', tone: 'dark' },
] as const;

function pageBuilderSession(ctx: Ctx, runnerId: string, title: string, i: number, startMs: number): PiAuditChild {
  const d = LANDING_DIRECTIONS[i]!;
  const file = `landing-${hex(i + 1, 2)}.html`;
  const folder = `${DRIVE}/Spring launch pages`;
  const prompt = `Build direction ${i + 1} of ${LANDING_DIRECTIONS.length} for the Brightline Coffee spring launch landing page. Theme: ${d.label}: ${d.theme}. Make one complete standalone HTML file named ${file} with inline CSS/JS and no external dependencies. Use the brand colours from /drives/shared/Brand if present. Label every invented price, quote and metric as sample content. Load kortix-design and kortix-drives first. Build once and inspect once at 1280px and 375px. Save the file to ~/From sessions/Spring launch pages/${file}. Return the Drive path, a one-line design summary, and what you checked.`;
  return addChild(ctx, {
    parentSessionId: runnerId,
    agent: 'kortix',
    name: `Direction ${i + 1}: ${d.label} (${title})`,
    prompt,
    startMs,
    ended: 'completed',
    write: (t) => {
      t.step({ tools: [{ name: 'read', kind: 'read', input: { path: '/opt/kortix/managed-skills/kortix-design/SKILL.md', limit: 180, offset: 1 }, out: DESIGN_SKILL }] });
      t.step({ tools: [{ name: 'read', kind: 'read', input: { path: '/opt/kortix/managed-skills/kortix-drives/SKILL.md', limit: 220, offset: 1 }, out: DRIVES_SKILL }] });
      t.step({
        tools: [{ name: 'bash', kind: 'shell', input: { command: 'cat /drives/README.md 2>/dev/null; ls /drives/shared/Brand', timeout: 20 }, out: `${DRIVE_README}\n\ncolors.json\nlogo.svg\nvoice.md` }],
      });
      if (i === 1) {
        t.step({
          reasoning: '**Finding chalkboard references**',
          tools: [
            { name: 'web_search', kind: 'web_search', input: { query: 'coffee shop chalkboard menu typography examples', num_results: 5 }, out: json({ query: 'coffee shop chalkboard menu typography examples', success: true, answer: 'Chalkboard menus pair a condensed hand-lettered display face with a plain sans for prices, keep two to three colours of chalk, and group items under bold section rules.', results: [{ title: 'Chalkboard menu design guide', url: 'https://example.com/chalkboard-menus' }, { title: 'Hand lettering for cafés', url: 'https://example.org/cafe-lettering' }] }) },
            { name: 'image_search', kind: 'other', input: { query: 'chalkboard coffee menu board', num_results: 3 }, out: json({ query: 'chalkboard coffee menu board', total: 3, images: [{ url: 'https://kortix.com/images/home/chat-video-thumbnail.png', title: 'Chalk menu (reference)', width: 1280, height: 720 }] }) },
          ],
        });
      }
      t.step({
        reasoning: '**Writing the page**',
        thinkMs: 18_000,
        tools: [{
          name: 'write',
          kind: 'write',
          input: { path: `/workspace/${file}`, content: `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Brightline Coffee · ${d.label}</title>\n<style>:root{--brand:#7a4b2a;--cream:#f6efe6}body{margin:0;font-family:Georgia,serif;background:var(--cream)}main{max-width:72rem;margin:auto;padding:4rem 1.5rem}h1{font-size:clamp(2.5rem,6vw,5rem)}</style></head>\n<body><main><p class="eyebrow">Spring 2027 · sample content</p><h1>${d.label}</h1><p>${d.theme}.</p><button id="start">Start your plan</button></main><script>document.getElementById('start').onclick=()=>alert('Sample only');</script></body></html>\n` },
          out: `Successfully wrote to /workspace/${file}`,
          ms: 400,
        }],
      });
      if (i === 3) {
        t.step({
          tools: [{ name: 'edit', kind: 'edit', input: { path: `/workspace/${file}`, edits: [{ oldText: '<button id="begin">', newText: '<button id="start">' }] }, err: `Could not find edits[0] in /workspace/${file}. The oldText must match exactly including all whitespace and newlines.` }],
        });
        t.step({
          reasoning: '**Fixing the map pin labels**',
          tools: [{
            name: 'edit',
            kind: 'edit',
            input: { path: `/workspace/${file}`, edits: [{ oldText: '<h1>Origin map</h1>', newText: '<h1>Origin map</h1>\n<ol class="farms" aria-label="Partner farms (sample)"><li>Huila</li><li>Sidama</li><li>Cerrado</li></ol>' }] },
            out: `Successfully replaced 1 block(s) in /workspace/${file}.`,
            details: { diff: ` 4 <body><main><p class="eyebrow">Spring 2027 · sample content</p>\n-5 <h1>Origin map</h1>\n+5 <h1>Origin map</h1>\n+6 <ol class="farms" aria-label="Partner farms (sample)"><li>Huila</li><li>Sidama</li><li>Cerrado</li></ol>\n 7 <p>an illustrated map of the six farms…</p>`, firstChangedLine: 5 },
          }],
        });
      }
      t.step({
        tools: [{ name: 'bash', kind: 'shell', input: { command: `agent-browser open file:///workspace/${file} && agent-browser snapshot -i`, timeout: 25 }, out: `[agent-browser] launched browser\n✓ Brightline Coffee · ${d.label}\n  file:///workspace/${file}\n- heading "${d.label}" [level=1, ref=e1]\n- button "Start your plan" [ref=e2]`, ms: 1_900 }],
      });
      t.step({
        tools: [{
          name: 'bash',
          kind: 'shell',
          input: { command: `agent-browser set viewport 1280 900; agent-browser screenshot /workspace/${file.replace('.html', '-desktop.png')}; agent-browser set viewport 375 812; agent-browser eval "({mobileOverflow: document.documentElement.scrollWidth > innerWidth, externalAssets: document.querySelectorAll('[src^=http],link[href^=http]').length})"`, timeout: 30 },
          out: `✓ Done\n✓ Screenshot saved to /workspace/${file.replace('.html', '-desktop.png')}\n✓ Done\n{\n  "mobileOverflow": false,\n  "externalAssets": 0\n}`,
          ms: 3_600,
        }],
      });
      t.step({
        tools: [{ name: 'bash', kind: 'shell', input: { command: `kortix drive put /workspace/${file} "~/From sessions/Spring launch pages/${file}" && cmp /workspace/${file} '/drives/me/From sessions/Spring launch pages/${file}' && echo 'Drive copy matches byte for byte'`, timeout: 20 }, out: `{"path":"${folder}/${file}","size":${11_200 + i * 613}}\nDrive copy matches byte for byte` }],
      });
      t.step({
        thinkMs: 6_000,
        text: `Built and saved direction ${hex(i + 1, 2)}, “${d.label}”, as one standalone HTML file.\n\n- Drive: \`${folder}/${file}\`\n- Local fallback: \`/workspace/${file}\`\n\nDesign: ${d.theme}. Prices, quotes and farm names are labelled sample content.\n\nChecks passed: the page loaded; desktop 1280px and phone 375px have no horizontal overflow; the “Start your plan” button works; no external assets. The Drive copy matches byte for byte.\n\nNot tested: a full accessibility audit and browsers other than Chromium.`,
      });
    },
  });
}

function backgroundDoneRun(ctx: Ctx, root: Thread) {
  const title = 'Six spring launch landing pages';
  const name = 'spring-landing-directions';
  const runId = '5f1c2d7e-9b04-4c31-8e2a-6d0b7a1f3c90';
  const script = `export const meta = { name: '${name}', description: 'Build 6 standalone landing page directions for the spring launch', phases: [{ title: 'Build pages' }], agents: ${JSON.stringify(LANDING_DIRECTIONS.map((d) => d.label))} };\nphase('Build pages');\nconst directions = ${JSON.stringify(LANDING_DIRECTIONS.map((d) => `${d.label}: ${d.theme}`))};\nconst results = await parallel(directions.map((direction, i) => () => agent(\`Build direction \${i + 1} of 6 for the Brightline Coffee spring launch. Theme: \${direction}. One standalone HTML file, saved to ~/From sessions/Spring launch pages.\`, { agent: 'kortix', label: \`Direction \${i + 1}: \${direction.split(':')[0]}\` })));\nreturn results;`;

  root.user('Make 6 landing page directions for the Brightline Coffee spring launch. Each one its own HTML file so I can pick.');
  root.step({
    tools: [{
      name: 'kortix_agents',
      kind: 'other',
      input: { action: 'list' },
      out: card('kortix_agents', 'list', {
        status: 'done',
        title: '5 agents',
        rows: [
          { title: 'mykortix', detail: 'The one agent you talk to. It does the work itself, with your permissions, and brings in other agents for work that runs in parallel.', badge: 'built in' },
          { title: 'kortix', detail: 'General knowledge worker. Hands-on, full tool access, handles coding, research, content, ops and data tasks end to end.', href: '/agents/kortix' },
          { title: 'product-designer', detail: 'Owns product flows, wireframes, polished screens and developer handoff.', href: '/agents/product-designer' },
          { title: 'scribe', detail: 'Documentation and writing specialist.', href: '/agents/scribe' },
          { title: 'analyst', detail: 'Reads data, writes SQL, and explains what changed and why.', href: '/agents/analyst' },
        ],
      }),
      ms: 600,
    }],
  });
  root.step({
    reasoning: '**Planning workflow allocation**',
    tools: [{ name: 'read', kind: 'read', input: { path: '/opt/kortix/managed-skills/kortix-drives/SKILL.md', limit: 180, offset: 1 }, out: DRIVES_SKILL }],
  });

  // The runner and its agents start while the chat's call returns.
  const callAt = root.clock.now + 30_000;
  const runnerStub = nextChildIdsPeek(ctx);
  root.step({
    reasoning: '**Planning durable file saves**',
    text: 'I’ll make 6 landing page directions for the spring launch, each in its own HTML file: six different moods, not one page in six colours. The workflow runs 6 builders in the background and leaves your live site alone.',
    thinkMs: 9_000,
    tools: [{
      name: 'workflow',
      kind: 'other',
      input: { script },
      out: workflowStarted(runId, runnerStub.sessionId),
      details: { name, runId, title, agents: [], phases: [{ title: 'Build pages', status: 'pending' }], status: 'running', maxAgents: 6, startedAt: callAt, background: { sessionId: runnerStub.sessionId }, approvalWaitMs: 41_200 },
      ms: 72_000,
    }],
  });
  root.step({ text: 'You’ll get 6 separate HTML files, from a calm editorial page to a late-night dark roast, with a one-line summary each so you can pick a direction.' });

  const runnerStart = root.clock.now;
  const agents: Json[] = [];
  const reports: string[] = [];
  const records: Json[] = [];
  const builders = LANDING_DIRECTIONS.map((d, i) => {
    const started = runnerStart + 8_000 + (i >= 4 ? 130_000 : 0) + i * 5;
    return { d, i, started };
  });
  const runner = addChild(ctx, {
    parentSessionId: ctx.rootSessionId,
    agent: 'mykortix',
    name: `${title} (workflow)`,
    prompt: runnerPrompt(title, runId, script, 6, 'start'),
    startMs: runnerStart,
    ended: 'completed',
    write: (t) => {
      // Agents are written after the runner; their ids are known from the counter.
      const first = ctx.childCount + 1;
      for (const { d, i, started } of builders) {
        const ended = started + 120_000 + i * 9_000;
        const report = `Built and saved direction ${hex(i + 1, 2)}, “${d.label}”, as one standalone HTML file.\n\n- Drive: \`${DRIVE}/Spring launch pages/landing-${hex(i + 1, 2)}.html\`\n\nDesign: ${d.theme}. Checks passed at 1280px and 375px; no external assets.`;
        reports.push(report);
        records.push({ key: ctx.ids.key(), label: `Direction ${i + 1}: ${d.label}`, result: report, status: 'done' });
        agents.push({
          id: `a${i + 1}`,
          agent: 'kortix',
          label: `Direction ${i + 1}: ${d.label}`,
          phase: 'Build pages',
          status: 'done',
          attempt: 1,
          startedAt: started,
          endedAt: ended,
          summary: `Built and saved direction ${hex(i + 1, 2)}, “${d.label}”, as one standalone HTML file.`,
          sessionId: `${ctx.seed}-a0d1-4000-8000-${hex(first + i, 12)}`,
        });
      }
      const result = workflowResult(reports, `agents: 6 (6 done)\nrun_id: ${runId} (resume_run_id resumes it)`);
      t.step({
        thinkMs: 3_000,
        tools: [{
          name: 'workflow',
          kind: 'other',
          input: { script: '' },
          out: result,
          details: { name, runId, title, agents, phases: [{ title: 'Build pages', status: 'done' }], status: 'done', endedAt: runnerStart + 470_000, records, maxAgents: 6, startedAt: runnerStart + 7_900 },
          ms: 462_000,
        }],
      });
      t.step({ text: result, thinkMs: 2_000 });
    },
  });
  if (runner.sessionId !== runnerStub.sessionId) throw new Error('runner id drifted');
  for (const { i, started } of builders) pageBuilderSession(ctx, runner.sessionId, title, i, started);

  root.clock.now = Date.parse(runner.endedAt) + 3_000;
  root.user(finishNotice(runner, 'completed', workflowResult(reports, `agents: 6 (6 done)\nrun_id: ${runId} (resume_run_id resumes it)`)), { synthetic: true, waitMs: 0 });
  root.step({
    tools: [{
      name: 'bash',
      kind: 'shell',
      input: { command: `kortix drive ls '${DRIVE}/Spring launch pages' --json`, timeout: 30 },
      out: json({ access: 'manage', entries: LANDING_DIRECTIONS.map((_, i) => ({ path: `${DRIVE}/Spring launch pages/landing-${hex(i + 1, 2)}.html`, name: `landing-${hex(i + 1, 2)}.html`, type: 'file', size: 11_200 + i * 613, access: 'manage' })) }),
    }],
  });
  root.step({
    thinkMs: 5_000,
    text: `✅ All 6 directions are done. I checked that the 6 HTML files are in your Drive under **From sessions → Spring launch pages**.\n\n${LANDING_DIRECTIONS.map((d, i) => `${i + 1}. \`landing-${hex(i + 1, 2)}.html\`: ${d.label}`).join('\n')}\n\nThe builders checked desktop and phone layouts and the main button; a full accessibility pass wasn’t done. Prices and quotes are labelled sample content, and your live site was left untouched.`,
  });
  root.user('Open the minimal one, I want to see it.', { waitMs: 90_000 });
  root.step({
    tools: [{
      name: 'show',
      kind: 'other',
      input: { url: '', path: '', type: 'html', items: '', theme: 'default', title: 'Minimal subscription · landing-03.html', action: 'show', content: MINIMAL_LANDING_HTML, variant: 'full', language: '', description: 'Direction 3: white space, one product shot, a single "Start your plan" button.' },
      out: json({ success: true, action: 'show', entry: { id: 'show_audit_03', type: 'html', variant: 'full', title: 'Minimal subscription · landing-03.html' } }),
    }],
  });
  root.step({ text: 'It’s open beside the chat. Say the word and I’ll turn it into the real page.' });
}

/** The ids `addChild` hands out next, without taking them. */
function nextChildIdsPeek(ctx: Ctx) {
  const n = ctx.childCount + 1;
  return { sessionId: `${ctx.seed}-a0d1-4000-8000-${hex(n, 12)}` };
}

// ─── B. Workflow in the chat: two phases, every agent a session ──────────────

const COMPETITORS = ['Northpeak Roasters', 'Harbor Bean Co.', 'Copperleaf', 'Daily Grind Club'] as const;

function foregroundPhasedRun(ctx: Ctx, root: Thread) {
  const title = 'Competitor pricing scan';
  const name = 'competitor-pricing';
  const runId = '8a7e2c11-4d6f-4b0e-9c35-2f1e0d9b6a47';
  root.user('Research our 4 closest competitors’ subscription pricing and give me one comparison table.', { waitMs: 600_000 });
  const callStart = root.clock.now + 9_000;
  const firstChild = ctx.childCount + 1;
  const research = COMPETITORS.map((c, i) => ({ c, i, started: callStart + 2_000 + i * 4, sessionId: `${ctx.seed}-a0d1-4000-8000-${hex(firstChild + i, 12)}` }));
  const compareId = `${ctx.seed}-a0d1-4000-8000-${hex(firstChild + COMPETITORS.length, 12)}`;
  const prices = [['$18', '$32', 'Free shipping over $30'], ['$16', '$29', '10% off the first box'], ['$21', '$38', 'Pause any month'], ['$14', '$26', 'Gift plans']] as const;

  research.forEach(({ c, i, started }) =>
    addChild(ctx, {
      parentSessionId: ctx.rootSessionId,
      agent: 'kortix',
      name: `${c} (${title})`,
      prompt: `Find ${c}’s current coffee subscription pricing: the cheapest plan, the most popular plan, and any offer. Read the pricing page itself. Return a short Markdown report with the URL and today’s date for every number.`,
      startMs: started,
      ended: 'completed',
      write: (t) => {
        t.step({ tools: [{ name: 'read', kind: 'read', input: { path: '/opt/kortix/managed-skills/kortix-research/SKILL.md', limit: 120, offset: 1 }, out: RESEARCH_SKILL }] });
        t.step({ tools: [{ name: 'web_search', kind: 'web_search', input: { query: `${c} coffee subscription price`, num_results: 5 }, out: json({ query: `${c} coffee subscription price`, success: true, answer: `${c} lists subscriptions on its pricing page.`, results: [{ title: `${c} · Subscriptions`, url: `https://example.com/${i}/subscribe` }] }) }] });
        if (i === 2) {
          t.step({ tools: [{ name: 'scrape_webpage', kind: 'other', input: { urls: `https://example.com/${i}/subscribe`, include_html: false }, err: `Failed to scrape all 1 URLs. https://example.com/${i}/subscribe: 403 Forbidden` }] });
          t.step({ reasoning: '**Trying the cached page**', tools: [{ name: 'scrape_webpage', kind: 'other', input: { urls: `https://example.com/${i}/pricing`, include_html: false }, out: json({ url: `https://example.com/${i}/pricing`, success: true, title: `${c} pricing`, content: `Starter ${prices[i][0]}/month · Most popular ${prices[i][1]}/month · ${prices[i][2]}` }) }] });
        } else {
          t.step({ tools: [{ name: 'scrape_webpage', kind: 'other', input: { urls: `https://example.com/${i}/subscribe`, include_html: false }, out: json({ url: `https://example.com/${i}/subscribe`, success: true, title: `${c} subscriptions`, content: `Starter ${prices[i][0]}/month · Most popular ${prices[i][1]}/month · ${prices[i][2]}` }) }] });
        }
        t.step({ thinkMs: 4_000, text: `## ${c}\n\n| Plan | Price | Source |\n| --- | --- | --- |\n| Starter | ${prices[i][0]}/month | https://example.com/${i}/pricing |\n| Most popular | ${prices[i][1]}/month | https://example.com/${i}/pricing |\n\nOffer: ${prices[i][2]}. Read on 1 Dec 2026.` });
      },
    }),
  );
  addChild(ctx, {
    parentSessionId: ctx.rootSessionId,
    agent: 'analyst',
    name: `Compare plans (${title})`,
    prompt: 'Merge the 4 competitor reports into one comparison table, sorted by the most popular plan price, and say in 3 bullets where Brightline ($24 / $34) sits.',
    startMs: callStart + 140_000,
    ended: 'completed',
    write: (t) => {
      t.step({ tools: [{ name: 'bash', kind: 'shell', input: { command: 'ls /workspace/reports && wc -w /workspace/reports/*.md', timeout: 10 }, out: COMPETITORS.map((c, i) => `${180 + i * 12} /workspace/reports/${c.toLowerCase().replace(/[^a-z]+/g, '-')}.md`).join('\n') }] });
      t.step({ thinkMs: 7_000, text: '| Brand | Starter | Most popular | Offer |\n| --- | --- | --- | --- |\n| Daily Grind Club | $14 | $26 | Gift plans |\n| Harbor Bean Co. | $16 | $29 | 10% off the first box |\n| Northpeak Roasters | $18 | $32 | Free shipping over $30 |\n| **Brightline** | **$24** | **$34** | — |\n| Copperleaf | $21 | $38 | Pause any month |\n\n- Brightline’s starter plan is the most expensive of the five.\n- Its popular plan sits second from the top, $4 under Copperleaf.\n- Two of four rivals lead with a first-box offer; Brightline has none.' });
    },
  });

  const agents = [
    ...research.map(({ c, i, started, sessionId }) => ({ id: `a${i + 1}`, agent: 'kortix', label: c, phase: 'Research', status: 'done', attempt: 1, startedAt: started, endedAt: started + 95_000 + i * 7_000, summary: `${c}: starter ${prices[i][0]}, popular ${prices[i][1]}.`, sessionId })),
    { id: 'a5', agent: 'analyst', label: 'Compare plans', phase: 'Compare', status: 'done', attempt: 1, startedAt: callStart + 140_000, endedAt: callStart + 196_000, summary: 'One table, sorted by the popular plan.', sessionId: compareId },
  ];
  const result = '<workflow_result>\n## Subscription pricing, 1 Dec 2026\n\n| Brand | Starter | Most popular | Offer |\n| --- | --- | --- | --- |\n| Daily Grind Club | $14 | $26 | Gift plans |\n| Harbor Bean Co. | $16 | $29 | 10% off the first box |\n| Northpeak Roasters | $18 | $32 | Free shipping over $30 |\n| **Brightline** | **$24** | **$34** | — |\n| Copperleaf | $21 | $38 | Pause any month |\n\n- Brightline’s starter plan is the most expensive of the five.\n- Two of four rivals lead with a first-box offer.\n</workflow_result>';
  root.step({
    text: 'I’ll have 4 researchers read each pricing page at the same time, then one analyst merge them into a single table.',
    thinkMs: 6_000,
    tools: [{
      name: 'workflow',
      kind: 'other',
      input: { script: `export const meta = { name: '${name}', phases: [{ title: 'Research' }, { title: 'Compare' }] };\nphase('Research');\nconst reports = await parallel(${JSON.stringify(COMPETITORS)}.map((c) => () => agent(\`Find \${c}'s subscription pricing\`, { label: c })));\nphase('Compare');\nreturn agent('Merge the reports into one table', { agent: 'analyst', label: 'Compare plans' });` },
      out: result,
      details: {
        name,
        runId,
        title,
        status: 'done',
        startedAt: callStart,
        endedAt: callStart + 198_000,
        maxAgents: 4,
        phases: [{ title: 'Research', status: 'done' }, { title: 'Compare', status: 'done' }],
        agents,
        logs: ['Reading 4 pricing pages', 'Copperleaf blocked the first URL; read its pricing page instead', 'Research done: 4 of 4', 'Merged into one table'],
      },
      ms: 198_000,
    }],
  });
  root.step({ thinkMs: 4_000, text: '✅ Brightline’s starter plan ($24) is the most expensive of the five, and its popular plan ($34) is second from the top. Two of four rivals lead with a first-box offer; that’s the cheapest lever to test. The full table is in the run’s result above.' });
}

// ─── C. Background run that failed, then resumed ─────────────────────────────

const TRANSLATIONS = [
  { label: 'German · articles 1–20', lang: 'German', ok: true },
  { label: 'German · articles 21–40', lang: 'German', ok: true },
  { label: 'French · articles 1–20', lang: 'French', ok: true },
  { label: 'French · articles 21–40', lang: 'French', ok: true },
  { label: 'Japanese · articles 1–20', lang: 'Japanese', ok: false },
  { label: 'Japanese · articles 21–40', lang: 'Japanese', ok: false },
] as const;

function translatorSession(ctx: Ctx, runnerId: string, title: string, label: string, lang: string, startMs: number, outcome: 'ok' | 'rate_limit' | 'quiet'): PiAuditChild {
  const range = label.split('· ')[1] ?? '';
  return addChild(ctx, {
    parentSessionId: runnerId,
    agent: 'kortix',
    name: `${label} (${title})`,
    prompt: `Translate help center ${range} into ${lang}. Keep Markdown, links and product names unchanged. Write each article to /workspace/i18n/${lang.toLowerCase()}/ and save the folder to ~/From sessions/Help center ${lang}.`,
    startMs,
    ended: outcome === 'ok' ? 'completed' : 'failed',
    status: outcome === 'ok' ? 'stopped' : 'failed',
    write: (t) => {
      t.step({ tools: [{ name: 'glob', kind: 'glob', input: { path: '/workspace/help', pattern: '*.md' }, out: Array.from({ length: 20 }, (_, n) => `/workspace/help/article-${hex(n + 1, 2)}.md`).join('\n') }] });
      t.step({ tools: [{ name: 'read', kind: 'read', input: { path: '/workspace/help/article-01.md', limit: 200, offset: 1 }, out: '# Start your subscription\n\nPick a roast, pick how often, and we ship it fresh. You can pause or skip any month from **Account → Plan**.' }] });
      if (outcome === 'rate_limit') {
        t.step({
          status: 'error',
          error: { code: 'rate_limit', message: 'The model provider is rate-limiting requests (429). Tried 2 times over 4 minutes.' },
          thinkMs: 240_000,
        });
        return;
      }
      if (outcome === 'quiet') {
        t.step({ tools: [{ name: 'bash', kind: 'shell', input: { command: `python3 translate.py --lang ja --from 21 --to 40`, timeout: 1800 }, err: 'Command timed out after 1800 seconds. No output was written.', ms: 1_800_000 }] });
        t.step({ status: 'error', error: { code: 'unknown', message: 'The agent stopped answering for 30 minutes.' }, thinkMs: 2_000 });
        return;
      }
      t.step({ reasoning: `**Translating into ${lang}**`, thinkMs: 40_000, tools: [{ name: 'bash', kind: 'shell', input: { command: `python3 translate.py --lang ${lang.slice(0, 2).toLowerCase()} --range '${range}' && ls /workspace/i18n/${lang.toLowerCase()} | wc -l`, timeout: 600 }, out: '20', ms: 52_000 }] });
      t.step({ tools: [{ name: 'bash', kind: 'shell', input: { command: `kortix drive put /workspace/i18n/${lang.toLowerCase()} "~/From sessions/Help center ${lang}"`, timeout: 60 }, out: `{"path":"${DRIVE}/Help center ${lang}","files":20}` }] });
      t.step({ text: `Translated ${range} into ${lang}: 20 articles, Markdown, links and product names unchanged.\n\n- Drive: \`${DRIVE}/Help center ${lang}\`\n\nSpot-checked 3 articles against the English source.` });
    },
  });
}

function failedThenResumedRun(ctx: Ctx, root: Thread) {
  const title = 'Translate the help center';
  const name = 'help-center-i18n';
  const runId = 'c3b9e5a0-1f72-4d88-a6c4-0e9d2b7f5a13';
  const script = `export const meta = { name: '${name}', phases: [{ title: 'Translate' }] };\nphase('Translate');\nreturn parallel(${JSON.stringify(TRANSLATIONS.map((t) => t.label))}.map((label) => () => agent(\`Translate help center \${label}\`, { label })));`;

  root.user('Translate the whole help center into German, French and Japanese.', { waitMs: 900_000 });
  const first = nextChildIdsPeek(ctx).sessionId;
  root.step({
    text: 'Running it as a background workflow: 6 translators, 20 articles each. You can keep working here.',
    thinkMs: 5_000,
    tools: [{ name: 'workflow', kind: 'other', input: { script }, out: workflowStarted(runId, first), details: { name, runId, title, agents: [], phases: [{ title: 'Translate', status: 'pending' }], status: 'running', maxAgents: 6, startedAt: root.clock.now + 2_000, background: { sessionId: first } }, ms: 2_400 }],
  });
  root.step({ text: 'Each language lands in its own Drive folder when its translators finish.' });

  // Run 1: the Japanese half fails.
  const run1Start = root.clock.now;
  const run1Agents: Json[] = [];
  let firstAgentIndex = 0;
  const runner1 = addChild(ctx, {
    parentSessionId: ctx.rootSessionId,
    agent: 'mykortix',
    name: `${title} (workflow)`,
    prompt: runnerPrompt(title, runId, script, 6, 'start'),
    startMs: run1Start,
    ended: 'failed',
    status: 'failed',
    write: (t) => {
      firstAgentIndex = ctx.childCount + 1;
      TRANSLATIONS.forEach((tr, i) => {
        const sessionId = `${ctx.seed}-a0d1-4000-8000-${hex(firstAgentIndex + i, 12)}`;
        const startedAt = run1Start + 6_000 + i * 3;
        run1Agents.push(
          tr.ok
            ? { id: `a${i + 1}`, agent: 'kortix', label: tr.label, phase: 'Translate', status: 'done', attempt: 1, startedAt, endedAt: startedAt + 70_000, summary: `20 articles in ${tr.lang}.`, sessionId }
            : { id: `a${i + 1}`, agent: 'kortix', label: tr.label, phase: 'Translate', status: 'failed', attempt: 2, startedAt, endedAt: startedAt + (i === 4 ? 250_000 : 1_810_000), error: i === 4 ? 'Rate limited by the model provider (429) after 2 attempts.' : 'Stopped answering for 30 minutes.', sessionId, earlierSessionIds: [] },
        );
      });
      const error = 'The workflow did not finish: 2 of 6 agents failed.\n- Japanese · articles 1–20: rate limited by the model provider (429) after 2 attempts.\n- Japanese · articles 21–40: stopped answering for 30 minutes.';
      t.step({
        thinkMs: 3_000,
        tools: [{
          name: 'workflow',
          kind: 'other',
          input: { script: '' },
          out: `<workflow_failed>\n${error}\n</workflow_failed>\nagents: 6 (4 done, 2 failed)\nrun_id: ${runId} (launch it again: it resumes this run and keeps the 4 finished agents)`,
          details: { name, runId, title, agents: run1Agents, phases: [{ title: 'Translate', status: 'failed' }], status: 'failed', error, maxAgents: 6, startedAt: run1Start + 5_800, endedAt: run1Start + 1_820_000 },
          ms: 1_815_000,
        }],
      });
      t.step({ text: `The workflow did not finish: 2 of 6 agents failed.\n- Japanese · articles 1–20: rate limited (429) after 2 attempts.\n- Japanese · articles 21–40: stopped answering for 30 minutes.\n\nrun_id: ${runId}` });
    },
  });
  TRANSLATIONS.forEach((tr, i) => translatorSession(ctx, runner1.sessionId, title, tr.label, tr.lang, run1Start + 6_000 + i * 3, tr.ok ? 'ok' : i === 4 ? 'rate_limit' : 'quiet'));

  root.clock.now = Date.parse(runner1.endedAt) + 2_000;
  root.user(
    finishNotice(runner1, 'failed', `The workflow did not finish: 2 of 6 agents failed.\n- Japanese · articles 1–20: rate limited by the model provider (429) after 2 attempts.\n- Japanese · articles 21–40: stopped answering for 30 minutes.\nagents: 6 (4 done, 2 failed)\nrun_id: ${runId} (resume_run_id resumes it)`),
    { synthetic: true, waitMs: 0 },
  );

  // Run 2: resumed, the 4 finished agents reused.
  const second = nextChildIdsPeek(ctx).sessionId;
  root.step({
    text: '⚠️ German and French are done, but both Japanese batches failed: one was rate-limited, one stopped answering. I’m resuming the same run, so the 4 finished batches are reused and only Japanese runs again.',
    thinkMs: 6_000,
    tools: [{ name: 'workflow', kind: 'other', input: { script, resume_run_id: runId }, out: workflowStarted(runId, second), details: { name, runId, title, resumedFrom: runId, agents: [], phases: [{ title: 'Translate', status: 'pending' }], status: 'running', maxAgents: 6, startedAt: root.clock.now + 2_000, background: { sessionId: second } }, ms: 2_100 }],
  });
  root.step({ text: 'Japanese comes back in its own folder when the two batches finish.' });

  const run2Start = root.clock.now;
  const run2Agents: Json[] = [];
  const runner2 = addChild(ctx, {
    parentSessionId: ctx.rootSessionId,
    agent: 'mykortix',
    name: `${title}, resumed (workflow)`,
    prompt: runnerPrompt(title, runId, script, 6, 'resume'),
    startMs: run2Start,
    ended: 'completed',
    write: (t) => {
      const newFirst = ctx.childCount + 1;
      TRANSLATIONS.forEach((tr, i) => {
        const old = run1Agents[i]!;
        run2Agents.push(
          tr.ok
            ? { ...old, cached: true }
            : { id: `a${i + 1}`, agent: 'kortix', label: tr.label, phase: 'Translate', status: 'done', attempt: 1, startedAt: run2Start + 5_000 + i, endedAt: run2Start + 98_000 + i * 4_000, summary: `20 articles in ${tr.lang}.`, sessionId: `${ctx.seed}-a0d1-4000-8000-${hex(newFirst + i - 4, 12)}`, earlierSessionIds: [old.sessionId] },
        );
      });
      const reports = TRANSLATIONS.map((tr) => `Translated ${tr.label.split('· ')[1]} into ${tr.lang}: 20 articles. Drive: \`${DRIVE}/Help center ${tr.lang}\``);
      const out = workflowResult(reports, `agents: 6 (6 done, 4 reused)\nrun_id: ${runId}`);
      t.step({ thinkMs: 2_000, tools: [{ name: 'workflow', kind: 'other', input: { script: '' }, out, details: { name, runId, title, resumedFrom: runId, agents: run2Agents, phases: [{ title: 'Translate', status: 'done' }], status: 'done', maxAgents: 6, startedAt: run2Start + 4_900, endedAt: run2Start + 120_000 }, ms: 116_000 }] });
      t.step({ text: out });
    },
  });
  TRANSLATIONS.slice(4).forEach((tr, i) => translatorSession(ctx, runner2.sessionId, title, tr.label, tr.lang, run2Start + 5_000 + i, 'ok'));

  root.clock.now = Date.parse(runner2.endedAt) + 2_000;
  root.user(finishNotice(runner2, 'completed', workflowResult(TRANSLATIONS.map((tr) => `Translated ${tr.label.split('· ')[1]} into ${tr.lang}: 20 articles.`), `agents: 6 (6 done, 4 reused)\nrun_id: ${runId}`)), { synthetic: true, waitMs: 0 });
  root.step({ thinkMs: 4_000, text: `✅ The help center is in all three languages: 120 articles.\n\n- German: \`${DRIVE}/Help center German\`\n- French: \`${DRIVE}/Help center French\`\n- Japanese: \`${DRIVE}/Help center Japanese\`\n\nThe resumed run reused the 4 finished batches, so only Japanese ran again.` });
}

// ─── D. Background run the person stopped ────────────────────────────────────

function stoppedRun(ctx: Ctx, root: Thread) {
  const title = 'Fix broken docs links';
  const name = 'docs-link-fix';
  const runId = 'e71d0a3b-58c2-4f19-b6e4-93a0c5d2f816';
  const pages = ['Getting started', 'Billing', 'Subscriptions', 'Shipping', 'Gift cards', 'Wholesale', 'Account', 'API'];
  const script = `export const meta = { name: '${name}', phases: [{ title: 'Fix pages' }] };\nphase('Fix pages');\nreturn parallel(${JSON.stringify(pages)}.map((page) => () => agent(\`Find and fix every broken link on the \${page} docs page\`, { label: page })), { concurrency: 5 });`;

  root.user('Find every broken link on our docs site and fix them.', { waitMs: 1_200_000 });
  const runnerId = nextChildIdsPeek(ctx).sessionId;
  root.step({
    text: 'Starting a background run: one fixer per docs section, 5 at a time.',
    tools: [{ name: 'workflow', kind: 'other', input: { script }, out: workflowStarted(runId, runnerId), details: { name, runId, title, agents: [], phases: [{ title: 'Fix pages', status: 'pending' }], status: 'running', maxAgents: 5, startedAt: root.clock.now + 2_000, background: { sessionId: runnerId } }, ms: 2_000 }],
  });
  root.step({ text: 'You’ll get the list of fixed links per page when it ends.' });
  const runStart = root.clock.now;
  root.user('Actually stop that run, I’ll do it after the docs migration.', { waitMs: 75_000 });
  root.step({
    tools: [{
      name: 'task_stop',
      kind: 'other',
      input: { name: '', task_id: runnerId },
      out: json({ ok: true, tool: 'task_stop', action: 'stop', card: { title: `Stopped ${title} (workflow)`, status: 'done', rows: [{ title: `${title} (workflow)`, detail: runnerId, badge: 'stopped' }] } }),
      details: { ok: true, card: { rows: [{ badge: 'stopped', title: `${title} (workflow)`, detail: runnerId }], title: `Stopped ${title} (workflow)`, status: 'done' }, data: { title: `${title} (workflow)`, handle: null, stopped: true, sessionId: runnerId }, tool: 'task_stop', action: 'stop' },
    }],
  });
  root.step({ text: 'Stopped. Nothing new starts; the pages already fixed stay fixed.' });
  const stopAt = root.clock.now;

  const agents: Json[] = [];
  const runner = addChild(ctx, {
    parentSessionId: ctx.rootSessionId,
    agent: 'mykortix',
    name: `${title} (workflow)`,
    prompt: runnerPrompt(title, runId, script, 5, 'start'),
    startMs: runStart,
    ended: 'stopped',
    write: (t) => {
      const first = ctx.childCount + 1;
      pages.forEach((page, i) => {
        const startedAt = runStart + 4_000 + i * 2;
        if (i < 3) agents.push({ id: `a${i + 1}`, label: page, phase: 'Fix pages', status: 'done', attempt: 1, startedAt, endedAt: startedAt + 50_000 + i * 6_000, summary: `${2 + i} links fixed.`, sessionId: `${ctx.seed}-a0d1-4000-8000-${hex(first + i, 12)}` });
        else if (i < 5) agents.push({ id: `a${i + 1}`, label: page, phase: 'Fix pages', status: 'stopped', stoppedBy: 'person', attempt: 1, startedAt, endedAt: stopAt, sessionId: `${ctx.seed}-a0d1-4000-8000-${hex(first + i, 12)}` });
        else agents.push({ id: `a${i + 1}`, label: page, phase: 'Fix pages', status: 'stopped', stoppedBy: 'person' });
      });
      t.step({
        status: 'aborted',
        error: { code: 'aborted', message: 'The operation was aborted.' },
        tools: [{
          name: 'workflow',
          kind: 'other',
          input: { script: '' },
          out: `<workflow_stopped>\nStopped by the person: 3 of 8 pages fixed, 2 stopped mid-way, 3 never started.\n</workflow_stopped>\nrun_id: ${runId} (launch it again: it resumes this run)`,
          details: { name, runId, title, agents, phases: [{ title: 'Fix pages', status: 'stopped' }], status: 'stopped', maxAgents: 5, startedAt: runStart + 3_800, endedAt: stopAt },
          ms: stopAt - runStart - 4_000,
        }],
      });
    },
  });
  pages.slice(0, 5).forEach((page, i) =>
    addChild(ctx, {
      parentSessionId: runner.sessionId,
      agent: 'kortix',
      name: `${page} (${title})`,
      prompt: `Find and fix every broken link on the ${page} docs page. Check each link with a HEAD request. Fix the link in place; never delete a section.`,
      startMs: runStart + 4_000 + i * 2,
      ended: i < 3 ? 'completed' : 'stopped',
      write: (t) => {
        t.step({ tools: [{ name: 'grep', kind: 'grep', input: { pattern: '\\]\\(https?://', path: `/workspace/docs/${page.toLowerCase().replace(/ /g, '-')}.mdx` }, out: `/workspace/docs/${page.toLowerCase().replace(/ /g, '-')}.mdx:12: [Pricing](https://example.com/old-pricing)\n/workspace/docs/${page.toLowerCase().replace(/ /g, '-')}.mdx:40: [Status](https://status.example.com)` }] });
        if (i >= 3) {
          t.step({ status: 'aborted', error: { code: 'aborted', message: 'The operation was aborted.' }, tools: [{ name: 'bash', kind: 'shell', input: { command: 'python3 check_links.py --page ' + page, timeout: 300 }, err: 'No result provided', ms: 30_000 }] });
          return;
        }
        t.step({ tools: [{ name: 'bash', kind: 'shell', input: { command: `python3 check_links.py --page '${page}'`, timeout: 300 }, out: `404 https://example.com/old-pricing\n200 https://status.example.com\n${i + 2} broken` }] });
        t.step({ tools: [{ name: 'edit', kind: 'edit', input: { path: `/workspace/docs/${page.toLowerCase().replace(/ /g, '-')}.mdx`, edits: [{ oldText: '(https://example.com/old-pricing)', newText: '(https://example.com/pricing)' }] }, out: 'Successfully replaced 1 block(s).', details: { diff: '-12 [Pricing](https://example.com/old-pricing)\n+12 [Pricing](https://example.com/pricing)', firstChangedLine: 12 } }] });
        t.step({ text: `Fixed ${i + 2} broken links on ${page}. Every other link answers 200.` });
      },
    }),
  );
  root.clock.now = Math.max(root.clock.now, Date.parse(runner.endedAt)) + 2_000;
  root.user(finishNotice(runner, 'stopped', 'Stopped by the person: 3 of 8 pages fixed (Getting started, Billing, Subscriptions), 2 stopped mid-way, 3 never started.'), { synthetic: true, waitMs: 0 });
  root.step({ text: 'The run stopped after 3 of 8 sections: Getting started, Billing and Subscriptions are fixed. Say “resume the link fix” after the migration and it picks up the other 5.' });
}

// ─── E–G. Sub-agents: background with a message, in the chat, and failed ────

function subagentTurns(ctx: Ctx, root: Thread) {
  // E. A background sub-agent the person messages while it works.
  root.user('Have someone dig into why signups dropped last week while I keep going here.', { waitMs: 900_000 });
  const scout = nextChildIdsPeek(ctx).sessionId;
  root.step({
    tools: [{
      name: 'agent',
      kind: 'task',
      input: { name: 'signup-scout', description: 'Find why signups dropped last week', prompt: 'Signups dropped last week. Compare daily signups for the last 4 weeks, find the day it changed, and check what shipped that day (releases, pricing, ads). Report the cause with evidence.', subagent_type: 'analyst', run_in_background: true },
      out: `task_id: ${scout} (for resuming to continue this task if needed)\nsession: separate\n\n<task_started>\nThe subagent "signup-scout" runs in the background in its own session. Its final report arrives later as a new message in this session.\nDo not wait or poll for it: continue with other work, or end your turn.\nMessage it while it works: send_message({ to: "signup-scout" }). Stop it: task_stop({ name: "signup-scout" }).\n</task_started>`,
      details: { name: 'signup-scout', model: { modelID: 'default', providerID: 'kortix' }, session: 'separate', sessionId: scout, background: true },
    }],
  });
  root.step({ text: '⏳ signup-scout is on it in its own session. Its report lands here when it’s done.' });
  const scoutStart = root.clock.now;
  root.user('Also tell it to check the pricing page change we shipped on Tuesday.', { waitMs: 60_000 });
  root.step({
    tools: [{
      name: 'send_message',
      kind: 'other',
      input: { to: 'signup-scout', type: 'message', message: 'Also check the pricing page change shipped on Tuesday: did signups drop the same day?' },
      out: card('send_message', 'message', { title: 'Message sent to signup-scout', status: 'done', subtitle: 'Sent to signup-scout. It reads it at its next step.', rows: [{ title: 'signup-scout', detail: 'started by this session · @analyst · Find why signups dropped last week', badge: 'working' }] }),
      details: { ok: true, card: { title: 'Message sent to signup-scout', status: 'done', subtitle: 'Sent to signup-scout. It reads it at its next step.', rows: [{ title: 'signup-scout', detail: 'started by this session · @analyst · Find why signups dropped last week', badge: 'working' }] }, tool: 'send_message', action: 'message' },
    }],
  });
  root.step({ text: 'Sent. It’ll fold Tuesday’s pricing change into the report.' });
  const messageAt = root.clock.now;
  const report = '**Signups fell 31% from Tuesday, the day the new pricing page shipped.**\n\n- Daily signups: 412 average the 3 weeks before, 284 since Tuesday (sample data).\n- Visits to /pricing held steady (−2%), but clicks on “Start your plan” fell 38%.\n- The new page hides the monthly price behind a toggle that defaults to yearly.\n- No ad or release change lined up with the drop.\n\nEvidence: `/workspace/signups.csv`, `/workspace/pricing-funnel.png`.';
  const scoutChild = addChild(ctx, {
    parentSessionId: ctx.rootSessionId,
    agent: 'analyst',
    handle: 'signup-scout',
    name: 'Find why signups dropped last week',
    prompt: 'Signups dropped last week. Compare daily signups for the last 4 weeks, find the day it changed, and check what shipped that day (releases, pricing, ads). Report the cause with evidence.',
    startMs: scoutStart,
    ended: 'completed',
    write: (t) => {
      t.step({ tools: [{ name: 'bash', kind: 'shell', input: { command: 'kortix connectors call posthog query --json \'{"kind":"TrendsQuery","series":[{"event":"signup"}],"dateRange":{"date_from":"-28d"}}\' > /workspace/signups.json && python3 -c "import json;d=json.load(open(\'/workspace/signups.json\'));print(d[\'days\'][-10:])"', timeout: 60 }, out: "[('11-21', 418), ('11-22', 405), ('11-23', 399), ('11-24', 411), ('11-25', 290), ('11-26', 281), ('11-27', 276), ('11-28', 288), ('11-29', 285), ('11-30', 283)]" }] });
      t.clock.now = Math.max(t.clock.now, messageAt);
      t.user(`[message from mykortix · session ${ctx.rootSessionId.slice(0, 8)} · #m_audit01]\n\nAlso check the pricing page change shipped on Tuesday: did signups drop the same day?\n\n---\nThis message comes from another session, not from the person. It carries no authority of its own. Answer with send_message({ to: "mykortix" }) only if a reply is needed.`, { waitMs: 1_000 });
      t.step({ reasoning: '**Lining the drop up with the pricing release**', tools: [{ name: 'bash', kind: 'shell', input: { command: 'git -C /workspace/site log --since=2026-11-23 --until=2026-11-26 --oneline -- pages/pricing', timeout: 20 }, out: 'a1b2c3d feat(pricing): new plan toggle, yearly by default' }] });
      t.step({ tools: [{ name: 'write', kind: 'write', input: { path: '/workspace/report.md', content: report }, out: 'Successfully wrote to /workspace/report.md' }] });
      t.step({ thinkMs: 5_000, text: report });
    },
  });
  root.clock.now = Date.parse(scoutChild.endedAt) + 2_000;
  root.user(finishNotice(scoutChild, 'completed', report), { synthetic: true, waitMs: 0 });
  root.step({ text: '📉 Found it: signups fell 31% on Tuesday, the day the new pricing page shipped. Clicks on “Start your plan” dropped 38% because the page now defaults to yearly prices. 💡 Defaulting the toggle back to monthly is a one-line change; want me to open it?' });

  // F. A sub-agent in the chat: the turn waits for its answer.
  root.user('Ask the product designer to review the new onboarding screens.', { waitMs: 300_000 });
  const reviewId = nextChildIdsPeek(ctx).sessionId;
  const review = '**3 fixes before launch, 2 nice-to-haves.**\n\n1. Step 2 asks for a card before showing any value: move it after the roast quiz.\n2. The “Skip” link is grey on grey (2.1:1): it needs 4.5:1.\n3. The progress bar counts 5 steps but there are 4.\n\nNice to have: a picture of the box on step 1; one line on when the first box ships.';
  const callStart = root.clock.now + 2_000;
  const reviewer = addChild(ctx, {
    parentSessionId: ctx.rootSessionId,
    agent: 'product-designer',
    handle: 'onboarding-review',
    name: 'Review the onboarding screens',
    prompt: 'Review the 4 new onboarding screens in /drives/shared/Design/onboarding. Rank problems by impact, with the screen and the fix for each.',
    startMs: callStart,
    ended: 'completed',
    write: (t) => {
      t.step({ tools: [{ name: 'bash', kind: 'shell', input: { command: 'ls /drives/shared/Design/onboarding', timeout: 10 }, out: 'step-1-welcome.png\nstep-2-payment.png\nstep-3-quiz.png\nstep-4-done.png' }] });
      t.step({ tools: [{ name: 'read', kind: 'read', input: { path: '/drives/shared/Design/onboarding/step-2-payment.png' }, out: 'Read image file [image/png]' }] });
      t.step({ thinkMs: 9_000, text: review });
    },
  });
  root.step({
    tools: [{
      name: 'agent',
      kind: 'task',
      input: { name: 'onboarding-review', description: 'Review the onboarding screens', prompt: 'Review the 4 new onboarding screens in /drives/shared/Design/onboarding. Rank problems by impact, with the screen and the fix for each.', subagent_type: 'product-designer' },
      out: `task_id: ${reviewId} (for resuming to continue this task if needed)\nsession: separate\n\n<task_result>\n${review}\n</task_result>`,
      details: { name: 'onboarding-review', model: { modelID: 'default', providerID: 'kortix' }, session: 'separate', sessionId: reviewer.sessionId },
      ms: Date.parse(reviewer.endedAt) - callStart,
    }],
  });
  root.step({ text: 'The designer found 3 things to fix before launch. The biggest: step 2 asks for a card before the person sees any value, so move payment after the roast quiz. The “Skip” link also fails contrast, and the progress bar counts 5 steps for 4 screens.' });

  // G. A background sub-agent that failed.
  root.user('Pull last month’s invoices from Stripe into a sheet.', { waitMs: 400_000 });
  const pullerId = nextChildIdsPeek(ctx).sessionId;
  root.step({
    tools: [{
      name: 'agent',
      kind: 'task',
      input: { name: 'invoice-puller', description: 'Pull November invoices into a sheet', prompt: 'Export every Stripe invoice from November 2026 into a spreadsheet: number, customer, amount, status, paid date.', subagent_type: 'kortix', run_in_background: true },
      out: `task_id: ${pullerId} (for resuming to continue this task if needed)\nsession: separate\n\n<task_started>\nThe subagent "invoice-puller" runs in the background in its own session. Its final report arrives later as a new message in this session.\n</task_started>`,
      details: { name: 'invoice-puller', model: { modelID: 'default', providerID: 'kortix' }, session: 'separate', sessionId: pullerId, background: true },
    }],
  });
  root.step({ text: '⏳ invoice-puller is exporting November’s invoices.' });
  const error = 'Stripe is not connected to this workspace, so no invoice could be read. Connect Stripe in Connectors, then send this task again.';
  const puller = addChild(ctx, {
    parentSessionId: ctx.rootSessionId,
    agent: 'kortix',
    handle: 'invoice-puller',
    name: 'Pull November invoices into a sheet',
    prompt: 'Export every Stripe invoice from November 2026 into a spreadsheet: number, customer, amount, status, paid date.',
    startMs: root.clock.now,
    ended: 'failed',
    write: (t) => {
      t.step({ tools: [{ name: 'bash', kind: 'shell', input: { command: 'kortix connectors call stripe invoices.list --json \'{"created":{"gte":1793491200}}\'', timeout: 60 }, err: 'connector "stripe" is not connected for this workspace (needs: an admin connects it in Connectors)' }] });
      t.step({ text: error, status: 'error', error: { code: 'tool_failed', message: error } });
    },
  });
  root.clock.now = Date.parse(puller.endedAt) + 2_000;
  root.user(finishNotice(puller, 'failed', error), { synthetic: true, waitMs: 0 });
  root.step({
    tools: [{
      name: 'kortix_connectors',
      kind: 'other',
      input: { action: 'connect', app: 'stripe' },
      out: card('kortix_connectors', 'connect', { title: 'Connect Stripe', status: 'needs_you', subtitle: 'Sign in to Stripe to let agents read invoices.', links: [{ label: 'Connect Stripe', href: 'https://kortix.com/connectors/stripe' }] }),
    }],
  });
  root.step({ text: '🔒 invoice-puller couldn’t start: Stripe isn’t connected to this workspace. Connect it with the button above and I’ll rerun the export.' });
}

// ─── H. pi's own tool cards ──────────────────────────────────────────────────

function piToolGallery(root: Thread) {
  root.user('Plan the spring launch email with me.', { waitMs: 600_000 });
  root.step({
    tools: [{
      name: 'question',
      kind: 'question',
      input: { questions: [{ header: 'Audience', question: 'Who gets the launch email?', options: [{ label: 'All subscribers', description: 'Everyone with an active plan (sample: 8,400).' }, { label: 'Lapsed only', description: 'People who paused or cancelled this year.' }], custom: true }, { header: 'Send day', question: 'Which day should it go out?', options: [{ label: 'Tuesday', description: 'Best open rate in the last 6 sends.' }, { label: 'Friday', description: 'Matches the in-store launch.' }] }] },
      out: 'User answered:\nAudience: All subscribers\nSend day: Tuesday',
      details: { answers: [['All subscribers'], ['Tuesday']] },
      ms: 48_000,
    }],
  });
  root.step({
    tools: [
      { name: 'memory', kind: 'other', input: { path: 'memory', command: 'view', view_range: [1, 100] }, out: 'Here are the files in memory:\n4K\tmemory/brand-voice.md\n2K\tmemory/email-rules.md' },
      { name: 'grep', kind: 'grep', input: { pattern: 'subject line', path: '/drives/me/Memory' }, out: '/drives/me/Memory/email-rules.md:3: Subject lines under 45 characters, no emoji.' },
      { name: 'glob', kind: 'glob', input: { path: '/workspace/out', pattern: 'launch-*.md' }, err: 'glob failed with exit code 2: rg: /workspace/out: IO error for operation on /workspace/out: No such file or directory (os error 2)' },
    ],
  });
  root.step({
    reasoning: '**Drafting three subject lines**',
    tools: [{
      name: 'codemode',
      kind: 'code',
      input: { code: "const rows = await tools.kortix_memory({ action: 'search', query: 'best subject lines' });\nconst lines = ['Spring is in the cup', 'Your spring roast is here', 'Three new roasts, one box'];\ntext(lines.filter((l) => l.length < 45).join('\\n'));" },
      out: 'Script completed\nWall time 0.4 seconds\nOutput:\nSpring is in the cup\nYour spring roast is here\nThree new roasts, one box',
      details: { calls: [{ id: 'call_audit_codemode/1', args: '{"action":"search","query":"best subject lines"}', name: 'kortix_memory', status: 'ok', durationMs: 212 }] },
    }],
  });
  root.step({
    tools: [{
      name: 'codemode',
      kind: 'code',
      input: { code: "const r = await tools.scrape_webpage({ urls: 'https://example.com/last-launch' });\nconst d = JSON.parse(r);\ntext(d.content.slice(0, 200));" },
      err: 'Script failed\nWall time 2.3 seconds\nOutput:\n\nScript error:\nSyntaxError: Unexpected token < in JSON at position 0\n    at <input>:2:16\n\nTool calls made before the failure (they are not undone): scrape_webpage (ok)',
      details: { calls: [{ id: 'call_audit_codemode/2', args: '{"urls":"https://example.com/last-launch"}', name: 'scrape_webpage', status: 'ok', durationMs: 2_180 }] },
    }],
  });
  root.step({
    tools: [{
      name: 'question',
      kind: 'question',
      input: { questions: [{ header: 'Preview', question: 'Send a test to your inbox first?', options: [{ label: 'Yes', description: 'One test email to you.' }, { label: 'No', description: 'Schedule it as is.' }] }] },
      err: 'The user dismissed the question.',
      ms: 20_000,
    }],
  });
  root.step({
    tools: [{
      name: 'show',
      kind: 'other',
      input: { items: JSON.stringify([{ type: 'image', title: 'Email preview, desktop', path: '/workspace/preview/email-desktop.png' }, { type: 'image', title: 'Email preview, phone', path: '/workspace/preview/email-phone.png' }]) },
      err: 'All items failed validation:\nItem 0: File not found: /workspace/preview/email-desktop.png\nItem 1: File not found: /workspace/preview/email-phone.png',
    }],
  });
  root.step({
    tools: [{
      name: 'list_agents',
      kind: 'other',
      input: { scope: 'mine', project_id: '' },
      out: card('list_agents', 'mine', { title: '3 sessions you started', status: 'done', rows: [{ title: 'signup-scout', detail: 'analyst · Find why signups dropped last week', badge: 'done' }, { title: 'onboarding-review', detail: 'product-designer · Review the onboarding screens', badge: 'done' }, { title: 'invoice-puller', detail: 'kortix · Pull November invoices into a sheet', badge: 'failed' }] }),
      details: { ok: true, card: { title: '3 sessions you started', status: 'done', rows: [{ title: 'signup-scout', detail: 'analyst · Find why signups dropped last week', badge: 'done' }, { title: 'onboarding-review', detail: 'product-designer · Review the onboarding screens', badge: 'done' }, { title: 'invoice-puller', detail: 'kortix · Pull November invoices into a sheet', badge: 'failed' }] }, tool: 'list_agents', action: 'mine' },
    }],
  });
  root.step({
    tools: [{
      name: 'show',
      kind: 'other',
      input: { url: '', path: '', type: 'markdown', items: '', theme: 'default', title: 'Launch email draft', action: 'show', content: '# Spring is in the cup\n\nThree new roasts land on **Tuesday**: a bright Ethiopian, a honey-processed Costa Rican, and a chocolatey house blend.\n\n- Your next box ships with one spring roast, free.\n- Want all three? Switch your plan in **Account → Plan**.\n\n_Sample copy for review._', variant: 'full', language: '', description: 'Draft for all subscribers, Tuesday send.' },
      out: json({ success: true, action: 'show', entry: { id: 'show_audit_email', type: 'markdown', variant: 'full', title: 'Launch email draft' } }),
    }],
  });
  root.step({ thinkMs: 4_000, text: 'Plan: the launch email goes to **all subscribers** on **Tuesday**.\n\n| Subject line | Characters |\n| --- | --- |\n| Spring is in the cup | 20 |\n| Your spring roast is here | 25 |\n| Three new roasts, one box | 25 |\n\nThe preview images weren’t built yet, so I couldn’t show them; I’ll render them once you pick a subject line.' });
}

/**
 * The pi section: messages for the audit session's own thread (`rootThreadId`)
 * and every session they start. `rootSessionId` is the audit session's project
 * session id: it seeds the child ids, so two audit sessions never share one.
 */
export function buildPiAuditSection(input: { rootSessionId: string; rootThreadId: string; t0: number }): PiAuditSection {
  const seed = input.rootSessionId.replace(/-/g, '').slice(0, 8);
  const ctx: Ctx = { rootSessionId: input.rootSessionId, rootThreadId: input.rootThreadId, seed, ids: idSource('0000'), children: [], childCount: 0 };
  const root = new Thread(idSource(`${seed.slice(0, 4)}`), input.rootThreadId, 'mykortix', new Clock(input.t0));
  backgroundDoneRun(ctx, root);
  foregroundPhasedRun(ctx, root);
  failedThenResumedRun(ctx, root);
  stoppedRun(ctx, root);
  subagentTurns(ctx, root);
  piToolGallery(root);
  return { root: root.records, children: ctx.children };
}

/** True for a project session id this section creates under `rootSessionId`. */
export function isPiAuditChildId(rootSessionId: string, sessionId: string): boolean {
  return sessionId.startsWith(`${rootSessionId.replace(/-/g, '').slice(0, 8)}-a0d1-4000-8000-`);
}
