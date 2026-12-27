import { cliCommand } from '../__tests__/support/cli-command.ts';
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pid = '11111111-1111-4111-8111-111111111111';
const aid = '22222222-2222-4222-8222-222222222222';

type Sent = { method: string; path: string; body: { files?: Record<string, { content?: string; content_base64?: string }>; entry?: string } };

/** Runs `kortix artifacts <args>` against a fake API and returns what it sent. */
async function publish(args: string[], cwd: string, env: Record<string, string> = {}, answer: (path: string, method: string) => Response | null = () => null) {
  const sent: Sent[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      sent.push({ method: request.method, path, body: request.method === 'GET' ? {} : await request.json() });
      const special = answer(path, request.method);
      if (special) return special;
      return Response.json({
        entry_version: `v-${sent.length}`,
        artifact_id: aid, type: 'file', kind: 'slides', visibility: 'private', title: 'Pitch', path: '/Artifacts/pitch',
        entry: 'Pitch.pptx', web_url: 'https://app/a', view_url: 'https://app/v/', public_url: null,
      });
    },
  });
  const home = mkdtempSync(join(tmpdir(), 'kortix-publish-'));
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const child = Bun.spawn([...cliCommand, 'artifacts', ...args], {
      cwd, stdout: 'pipe', stderr: 'pipe', env: {
        PATH: process.env.PATH ?? '', HOME: home, CI: '1', KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
        KORTIX_CONFIG_FILE: join(home, 'config.json'), KORTIX_DEFAULT_API_BASE: base,
        KORTIX_API_URL: `${base}/v1`, KORTIX_TOKEN: 'kortix_pat_synthetic', KORTIX_PROJECT_ID: pid, ...env,
      },
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exitCode, stdout, stderr, sent: sent.filter((s) => s.method !== 'GET') };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

function workdir() {
  const dir = mkdtempSync(join(tmpdir(), 'kortix-publish-src-'));
  writeFileSync(join(dir, 'Pitch.pptx'), Buffer.from('PK\u0003\u0004deck'));
  writeFileSync(join(dir, 'Pitch.pdf'), Buffer.from('%PDF-1.7 deck'));
  writeFileSync(join(dir, 'Budget.xlsx'), Buffer.from('PK\u0003\u0004sheet'));
  writeFileSync(join(dir, 'page.html'), '<title>Page</title>');
  return dir;
}

test('publish of one .pptx keeps its name and sends its bytes', async () => {
  const dir = workdir();
  try {
    const result = await publish(['publish', 'Pitch.pptx'], dir);
    expect(result.exitCode).toBe(0);
    expect(result.sent).toHaveLength(1);
    expect(result.sent[0]!.path).toBe(`/v1/workspaces/${pid}/artifacts`);
    expect(Object.keys(result.sent[0]!.body.files ?? {})).toEqual(['Pitch.pptx']);
    expect(Buffer.from(result.sent[0]!.body.files!['Pitch.pptx']!.content_base64!, 'base64').toString()).toBe('PK\u0003\u0004deck');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publish of one .xlsx keeps its name; one .html still becomes index.html', async () => {
  const dir = workdir();
  try {
    const sheet = await publish(['publish', 'Budget.xlsx'], dir);
    expect(Object.keys(sheet.sent[0]!.body.files ?? {})).toEqual(['Budget.xlsx']);
    const page = await publish(['publish', 'page.html'], dir);
    expect(Object.keys(page.sent[0]!.body.files ?? {})).toEqual(['index.html']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publish of a folder sends the deck and its PDF copy; --entry names the file a reader opens', async () => {
  const dir = workdir();
  const deck = join(dir, 'deck');
  mkdirSync(deck);
  writeFileSync(join(deck, 'Pitch.pptx'), Buffer.from('PK\u0003\u0004deck'));
  writeFileSync(join(deck, 'Pitch.pdf'), Buffer.from('%PDF-1.7 deck'));
  try {
    const result = await publish(['publish', 'deck', '--entry', 'Pitch.pdf'], dir);
    expect(result.exitCode).toBe(0);
    expect(Object.keys(result.sent[0]!.body.files ?? {}).sort()).toEqual(['Pitch.pdf', 'Pitch.pptx']);
    expect(result.sent[0]!.body.entry).toBe('Pitch.pdf');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publishing the same path again saves into the same artifact, from the version it last saved; --new makes another', async () => {
  const dir = workdir();
  const state = { KORTIX_STATE_DIR: mkdtempSync(join(tmpdir(), 'kortix-published-')) };
  try {
    const first = await publish(['publish', 'page.html'], dir, state);
    expect(first.sent.map((s) => `${s.method} ${s.path}`)).toEqual([`POST /v1/workspaces/${pid}/artifacts`]);
    // Claude republishes an Artifact by its file path; the link stays the same.
    const again = await publish(['publish', 'page.html'], dir, state);
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain('Saved');
    expect(again.sent).toHaveLength(1);
    expect(again.sent[0]!.path).toContain(`/artifacts/${aid}`);
    expect((again.sent[0]!.body as { base_version?: string }).base_version).toBe('v-2');
    const fresh = await publish(['publish', 'page.html', '--new'], dir, state);
    expect(fresh.sent.map((s) => `${s.method} ${s.path}`)).toEqual([`POST /v1/workspaces/${pid}/artifacts`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(state.KORTIX_STATE_DIR, { recursive: true, force: true });
  }
});

test('an artifact deleted since it was published here is published anew', async () => {
  const dir = workdir();
  const state = { KORTIX_STATE_DIR: mkdtempSync(join(tmpdir(), 'kortix-published-')) };
  try {
    await publish(['publish', 'page.html'], dir, state);
    const gone = (path: string, method: string) => (method !== 'GET' && path.endsWith(`/artifacts/${aid}`) ? Response.json({ error: 'not found' }, { status: 404 }) : null);
    const again = await publish(['publish', 'page.html'], dir, state, gone);
    expect(again.exitCode).toBe(0);
    expect(again.sent.map((s) => s.path)).toEqual([`/v1/workspaces/${pid}/artifacts/${aid}`, `/v1/workspaces/${pid}/artifacts`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(state.KORTIX_STATE_DIR, { recursive: true, force: true });
  }
});
