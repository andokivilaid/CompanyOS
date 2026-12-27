import { cliCommand } from '../__tests__/support/cli-command.ts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderSuggested } from './chat-suggest';

// Style codes exist only on a TTY; the assertions read the plain text.
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TASK = { task_id: '0c5f6f0e-4f0b-4a55-9d3c-2f0f7b1a9e11', title: 'Review pull request 12', state: 'suggested', status: 'suggested' };

describe('renderSuggested', () => {
  test('a new suggestion is named, and the agent is told nothing started', () => {
    const out = plain(renderSuggested({ task: TASK, created: true }));
    expect(out).toContain('Suggested: Review pull request 12');
    expect(out).toContain('The person starts it.');
  });

  test('a task the chat already held is not announced as new', () => {
    const out = plain(renderSuggested({ task: TASK, created: false }));
    expect(out).toContain('Already listed: Review pull request 12');
    expect(out).not.toContain('Suggested:');
  });
});

// ── The real CLI process against a fake chat-suggestions API ─────────────────

interface Req {
  method: string;
  path: string;
  auth: string;
  body: Record<string, unknown>;
}

const requests: Req[] = [];
let server: ReturnType<typeof Bun.serve>;
let home = '';

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'chat-suggest-cli-')));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization') ?? '';
      const body = req.method === 'POST' ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
      requests.push({ method: req.method, path: url.pathname, auth, body });
      if (url.pathname === '/v1/workspaces/p1/sessions/sess-1/chat-suggestions' && req.method === 'POST') {
        if (body.title === 'Full list') {
          return Response.json({ error: 'This chat holds 10 suggestions. The person starts or dismisses one before you add more.', code: 'bot_suggestion_limit' }, { status: 409 });
        }
        const held = body.title === 'Review pull request 12 again';
        return Response.json({ task: { ...TASK, task_id: body.suggestion_id, title: held ? TASK.title : body.title }, created: !held }, { status: held ? 200 : 201 });
      }
      if (url.pathname.includes('/chat-suggestions')) {
        // The API's error shape (routes/bots.ts): the text in `error`, the reason in `code`.
        return Response.json({ error: 'This session is not an agent chat or one of its tasks.', code: 'bot_not_found' }, { status: 404 });
      }
      return Response.json({ error: 'unexpected', message: `${req.method} ${url.pathname}` }, { status: 500 });
    },
  });
});

afterAll(() => server.stop(true));

async function cli(args: string[], run: { session?: string; flags?: string } = {}) {
  const proc = Bun.spawn([...cliCommand, 'board', 'suggest', ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`,
      KORTIX_TOKEN: 'agent-token',
      KORTIX_PROJECT_ID: 'p1',
      KORTIX_SESSION_ID: run.session ?? 'sess-1',
      KORTIX_FEATURE_FLAGS: run.flags ?? 'kortix_v2_ux',
      NO_COLOR: '1',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr, out: stdout + stderr };
}

const last = () => requests.at(-1)!;
const suggestionRequests = () => requests.filter((request) => request.path.includes('/chat-suggestions')).length;

describe('kortix board suggest (inside a session)', () => {
  test('records the suggestion on its own session with the session token and a generated id', async () => {
    const run = await cli(['Review pull request 12', '--detail', 'Read the diff and post review comments on the pull request.']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Suggested: Review pull request 12');
    expect(last()).toMatchObject({
      method: 'POST',
      path: '/v1/workspaces/p1/sessions/sess-1/chat-suggestions',
      auth: 'Bearer agent-token',
      body: { title: 'Review pull request 12', brief: 'Read the diff and post review comments on the pull request.' },
    });
    expect(Object.keys(last().body).sort()).toEqual(['brief', 'suggestion_id', 'title']);
    expect(String(last().body.suggestion_id)).toMatch(UUID);
  });

  test('no --detail sends no brief; each call sends a new id; --json prints the answer', async () => {
    const first = await cli(['Sort the unread mail', '--json']);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ created: true, task: { title: 'Sort the unread mail' } });
    expect(Object.keys(last().body).sort()).toEqual(['suggestion_id', 'title']);
    const firstId = last().body.suggestion_id;
    expect((await cli(['Sort the unread mail'])).code).toBe(0);
    expect(last().body.suggestion_id).not.toBe(firstId);
  });

  test('a task the chat already holds exits 0 and says it is already listed', async () => {
    const run = await cli(['Review pull request 12 again']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Already listed: Review pull request 12');
  });

  test('a title that starts with a dash goes after --', async () => {
    const run = await cli(['--detail', 'In the tracker.', '--', '-1 priority: close the stale tickets']);
    expect(run.code).toBe(0);
    expect(last().body).toMatchObject({ title: '-1 priority: close the stale tickets', brief: 'In the tracker.' });
  });

  test('a full list and a session that is no agent chat exit 1 with the API message', async () => {
    const full = await cli(['Full list']);
    expect(full.code).toBe(1);
    expect(full.out).toContain('This chat holds 10 suggestions.');
    const other = await cli(['Review pull request 12'], { session: 'sess-other' });
    expect(other.code).toBe(1);
    expect(other.out).toContain('This session is not an agent chat or one of its tasks.');
  });
});

describe('kortix board suggest input', () => {
  test('bad input exits 2 before any request', async () => {
    const before = requests.length;
    const cases: Array<[string[], string]> = [
      [[], 'the title'],
      [['   '], 'the title'],
      [['Review', 'pull', 'request'], 'one quoted argument'],
      [['x'.repeat(201)], 'at most 200'],
      [['Review pull request 12', '--detail', 'y'.repeat(8001)], 'at most 8000'],
      [['Review pull request 12', '--now'], 'Unknown option --now'],
      // An agent that looks for a list by analogy with `remind ls` records no task named "ls".
      [['ls'], 'has no "ls"'],
      [['LIST'], 'nothing to list first'],
      [['cancel'], 'takes one task title'],
    ];
    for (const [args, message] of cases) {
      const run = await cli(args);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(message);
    }
    expect(requests.length).toBe(before);
  });

  test('outside a session it is refused without a suggestion request; a workspace without kortix_v2_ux exits 1', async () => {
    // A shell with a token asks the API which session the token belongs to (`/me`); it sends no suggestion request.
    const before = suggestionRequests();
    const outside = await cli(['Review pull request 12'], { session: '' });
    expect(outside.code).toBe(2);
    expect(outside.stderr).toContain('Only an agent suggests a task');
    const off = await cli(['Review pull request 12'], { flags: 'reminders' });
    expect(off.code).toBe(1);
    expect(off.out).toContain('kortix_v2_ux');
    expect(suggestionRequests()).toBe(before);
  });

  test('--help prints the board help, which names suggest', async () => {
    const run = await cli(['--help']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('suggest "<title>"');
    expect(run.stdout).toContain('--detail <text>');
  });
});
