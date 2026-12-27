import { cliCommand } from '../__tests__/support/cli-command.ts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ChatReminder, reminderWhen, renderCreated, renderReminders } from './chat-remind';

// Style codes exist only on a TTY; the assertions read the plain text.
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

const ONCE: ChatReminder = { id: 'reminder.0a1b2c3d4e5f', prompt: 'Remind them to call the vendor.', state: 'active', next_fire_at: '2026-12-12T10:30:00.000Z', every: null, cron: null };
const DAILY: ChatReminder = { ...ONCE, id: 'reminder.ffffffffffff', prompt: 'Send the daily summary.\nSecond line.', every: '1d' };

describe('reminderWhen', () => {
  test('one fire names its instant; a repeating reminder names its period first', () => {
    expect(reminderWhen(ONCE)).toBe('2026-12-12 10:30 UTC');
    expect(reminderWhen(DAILY)).toBe('every 1d, next 2026-12-12 10:30 UTC');
    expect(reminderWhen({ next_fire_at: null, cron: '0 0 9 * * 1', every: null })).toBe('cron 0 0 9 * * 1, next no time set');
  });
});

describe('renderCreated', () => {
  test('says when it fires', () => {
    expect(plain(renderCreated(ONCE))).toContain('Reminder set (reminder.0a1b2c3d4e5f): 2026-12-12 10:30 UTC.');
  });

  test('a paused workspace is told the reminder does not fire, and never that it is set for a time', () => {
    const out = plain(renderCreated({ ...ONCE, scheduling: { paused: true, exempt: false } }));
    expect(out).toContain('triggers are paused for this workspace');
    expect(out).toContain('do not say it will fire');
    expect(out).not.toContain('Reminder set');
    // An exempt reminder fires through the pause.
    expect(plain(renderCreated({ ...ONCE, scheduling: { paused: true, exempt: true } }))).toContain('Reminder set');
  });
});

describe('renderReminders', () => {
  test('one block per active reminder with the first line of its text; a done one is left out', () => {
    const out = plain(renderReminders([ONCE, DAILY, { ...ONCE, id: 'reminder.done', state: 'done' }]));
    expect(out).toContain('reminder.0a1b2c3d4e5f  2026-12-12 10:30 UTC\n  Remind them to call the vendor.');
    expect(out).toContain('reminder.ffffffffffff  every 1d, next 2026-12-12 10:30 UTC\n  Send the daily summary.');
    expect(out).not.toContain('Second line.');
    expect(out).not.toContain('reminder.done');
    expect(plain(renderReminders([]))).toContain('No reminders on this chat.');
  });
});

// ── The real CLI process against a fake chat-reminders API ───────────────────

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
  home = realpathSync(mkdtempSync(join(tmpdir(), 'chat-remind-cli-')));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization') ?? '';
      const body = req.method === 'POST' ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
      requests.push({ method: req.method, path: url.pathname, auth, body });
      const base = '/v1/workspaces/p1/sessions/sess-1/chat-reminders';
      if (url.pathname === base && req.method === 'POST') {
        // A workspace with paused triggers stores the reminder and says so.
        const scheduling = body.prompt === 'paused' ? { paused: true, exempt: false } : { paused: false, exempt: false };
        return Response.json({ ...ONCE, prompt: body.prompt, every: body.every ?? null, scheduling }, { status: 201 });
      }
      if (url.pathname === base && req.method === 'GET') return Response.json({ reminders: [ONCE, DAILY] });
      if (url.pathname === `${base}/${ONCE.id}` && req.method === 'DELETE') return Response.json({ ok: true });
      if (url.pathname.startsWith(`${base}/`) && req.method === 'DELETE') {
        return Response.json({ error: 'No reminder with this id on this chat.', code: 'bot_reminder_not_found' }, { status: 404 });
      }
      if (url.pathname.includes('/chat-reminders')) {
        // The API's error shape (routes/bots.ts): the text in `error`, the reason in `code`.
        return Response.json({ error: 'This session is not an agent chat or one of its tasks.', code: 'bot_not_found' }, { status: 404 });
      }
      return Response.json({ error: 'unexpected', message: `${req.method} ${url.pathname}` }, { status: 500 });
    },
  });
});

afterAll(() => server.stop(true));

async function cli(args: string[], run: { session?: string; flags?: string } = {}) {
  const proc = Bun.spawn([...cliCommand, 'board', 'remind', ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`,
      KORTIX_TOKEN: 'agent-token',
      KORTIX_PROJECT_ID: 'p1',
      KORTIX_SESSION_ID: run.session ?? 'sess-1',
      KORTIX_FEATURE_FLAGS: run.flags ?? 'kortix_v2_ux,reminders',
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

describe('kortix board remind (inside a session)', () => {
  test('sets a reminder on its own session with the session token, and prints when it fires', async () => {
    const run = await cli(['Remind them to call the vendor.', '--in', '30s']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Reminder set (reminder.0a1b2c3d4e5f): 2026-12-12 10:30 UTC.');
    expect(last()).toMatchObject({
      method: 'POST',
      path: '/v1/workspaces/p1/sessions/sess-1/chat-reminders',
      auth: 'Bearer agent-token',
      body: { prompt: 'Remind them to call the vendor.', in: '30s' },
    });
    expect(Object.keys(last().body).sort()).toEqual(['in', 'prompt']);
  });

  test('--every repeats, --cron takes --timezone, --json prints the reminder', async () => {
    const every = await cli(['Send the daily summary.', '--every', '1d', '--json']);
    expect(every.code).toBe(0);
    expect(JSON.parse(every.stdout)).toMatchObject({ id: ONCE.id, every: '1d' });
    expect(last().body).toEqual({ prompt: 'Send the daily summary.', every: '1d' });
    expect((await cli(['Review the week.', '--cron', '0 0 15 * * 5', '--timezone', 'Europe/Berlin'])).code).toBe(0);
    expect(last().body).toEqual({ prompt: 'Review the week.', cron: '0 0 15 * * 5', timezone: 'Europe/Berlin' });
  });

  test('paused triggers: exit 0, and the output says it does not fire', async () => {
    const run = await cli(['paused', '--in', '5m']);
    expect(run.code).toBe(0);
    expect(run.out).toContain('triggers are paused for this workspace');
    expect(run.out).not.toContain('Reminder set');
  });

  test('ls lists the reminders; cancel removes one; an unknown id exits 1 with the API message', async () => {
    const listed = await cli(['ls']);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain('reminder.ffffffffffff  every 1d, next 2026-12-12 10:30 UTC');
    expect(last()).toMatchObject({ method: 'GET', path: '/v1/workspaces/p1/sessions/sess-1/chat-reminders' });
    const cancelled = await cli(['cancel', ONCE.id]);
    expect(cancelled.code).toBe(0);
    expect(cancelled.stdout).toContain(`Reminder ${ONCE.id} cancelled.`);
    expect(last()).toMatchObject({ method: 'DELETE', path: `/v1/workspaces/p1/sessions/sess-1/chat-reminders/${ONCE.id}` });
    const missing = await cli(['cancel', 'reminder.nope']);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain('No reminder with this id on this chat.');
  });

  test('a session that is no agent chat exits 1 with the API message', async () => {
    const run = await cli(['Check the build.', '--in', '10m'], { session: 'sess-other' });
    expect(run.code).toBe(1);
    expect(run.out).toContain('This session is not an agent chat or one of its tasks.');
  });
});

describe('kortix board remind input', () => {
  test('bad input exits 2 before any request', async () => {
    const before = requests.length;
    const cases: Array<[string[], string]> = [
      [[], 'the text'],
      [['Check the build.'], 'when: --in <duration>'],
      [['Check', 'the', 'build.', '--in', '5m'], 'one quoted argument'],
      [['Check the build.', '--in', '5m', '--timezone', 'Europe/Berlin'], '--timezone is for --cron'],
      [['Check the build.', '--soon'], 'Unknown option --soon'],
      [['cancel'], 'Name one reminder'],
      [['ls', '--in', '5m'], 'takes no text and no schedule'],
    ];
    for (const [args, message] of cases) {
      const run = await cli(args);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(message);
    }
    expect(requests.length).toBe(before);
  });

  test('outside a session it is refused without a reminder request; a workspace without kortix_v2_ux exits 1', async () => {
    // A shell with a token asks the API which session the token belongs to (`/me`); it sends no reminder request.
    const reminderRequests = () => requests.filter((request) => request.path.includes('/chat-reminders')).length;
    const before = reminderRequests();
    const outside = await cli(['Check the build.', '--in', '5m'], { session: '' });
    expect(outside.code).toBe(2);
    expect(outside.stderr).toContain('Only an agent sets a reminder on its chat');
    const off = await cli(['Check the build.', '--in', '5m'], { flags: 'reminders' });
    expect(off.code).toBe(1);
    expect(off.out).toContain('is behind the `kortix_v2_ux` feature flag');
    expect(reminderRequests()).toBe(before);
  });

  test('--help prints the board usage with the remind lines', async () => {
    const helped = await cli(['--help']);
    expect(helped.code).toBe(0);
    expect(helped.out).toContain('remind "<text>"');
    expect(helped.out).toContain('--in <duration>');
  });
});
