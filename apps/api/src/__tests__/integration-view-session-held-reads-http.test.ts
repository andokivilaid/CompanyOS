/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): in view mode an agent session reads its
 * own held change requests and searches the config at its level
 * (Drive-style Access Plan A4.6, owner decision M1).
 *
 * M1 makes git admin-only: a session in view mode never gets the repository.
 * Its config push that its level holds answers 202 and tells it
 * "kortix cr show N". So, at the config volume head and at its level:
 * - The change request list names only the session's own held change
 *   requests (`held:<session_id>`); show and diff read one of them. Each
 *   names no path below read for the session: not in the record, the files,
 *   the counts or the patch.
 * - `files/search` (names and content) answers only config paths the
 *   session reads: never workspace content, a file the manifest does not
 *   name, or a path at none, whatever its config grants.
 * - The merge preview of its own held change answers and names no path
 *   (`conflicts: []`): the CLI reads it before `kortix cr merge`, whose
 *   answer is that a person merges it (integration-view-session-agent-routes).
 * - Every other change request and a search at an older version keep 403
 *   `session_repository_access_denied` (`git_needs_manage`).
 *
 * Also pinned here (A3.1, decided by A8.3): an agent push at level none is
 * held (202), never 404, and its answer reads the same for a path the
 * version holds and for one it does not.
 *
 * The sessions' agent `worker` holds, by config grants: write on
 * `/Config/agents/b.yaml`, read on `/Config/skills`, nothing on `/Config`. Every fixture
 * is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants } = await import('./helpers/path-access-fixtures');
const { viewModeFixtures, CONFIG, CONTENT, GIT_NEEDS_MANAGE, LIST, VIEW_SESSION } = await import('./helpers/view-mode-fixtures');
const { config } = await import('../config');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-view-held-reads-' });
const { workspace, push, get, refusal } = viewModeFixtures(fake, fx);
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through KORTIX_DB_SUITE_WORKERS=1 bun tests/bin/db-suites.ts integration-view-session-held-reads-http');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await allowConfigGrants();
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  fx.remove();
});

type Row = { cr_id: string; number: number; metadata?: { held_change?: { detail?: string | null } } };
const SKILL_EDIT = '---\nname: triage\ndescription: edited by the session\n---\n';

/** A config push held for a person: its change request. */
function heldOf(r: { status: number; body: Record<string, unknown> }) {
  expect([r.status, r.body.status]).toEqual([202, 'held']);
  return r.body.change_request as { cr_id: string; number: number };
}

/** The change requests `token` lists (status all), by id. */
async function listed(w: Workspace, token: string, query = '') {
  const r = await get(w, token, `change-requests?status=all${query}`);
  return { status: r.status, rows: ((r.body.change_requests ?? []) as Row[]), text: JSON.stringify(r.body) };
}

/** The diff of change request `crId` as `token`: status, its files (sorted) and the body as text. */
async function diffOf(w: Workspace, token: string, crId: string) {
  const r = await get(w, token, `change-requests/${crId}/diff`);
  return { status: r.status, ref: String(r.body.files_ref), files: ((r.body.files ?? []) as Array<{ path: string }>).map((f) => f.path).sort(), text: JSON.stringify(r.body) };
}

describe('view mode: a session reads its own held change requests at its level (A4.6)', () => {
  test('list, show, diff and merge preview answer its own held change request; a path at none is in none of them; another session\'s request stays refused', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const other = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    // Read on /Config/skills suggests; the push at none on /Config joins the same held change.
    const own = heldOf(await push(w, s.bearer.token, 'skills/triage/SKILL.md', SKILL_EDIT));
    expect(heldOf(await push(w, s.bearer.token, 'workflows/daily.md', '# Session edit\n')).cr_id).toBe(own.cr_id);
    const theirs = heldOf(await push(w, other.bearer.token, 'skills/triage/notes.md', '# Their notes\n'));

    // The list: its own request alone. Its record keeps no sentence (`detail`): one can name a path below read.
    const mine = await listed(w, s.bearer.token);
    expect([mine.status, mine.rows.map((r) => r.cr_id)]).toEqual([200, [own.cr_id]]);
    expect(mine.rows[0]!.metadata?.held_change?.detail).toBeNull();
    expect(['daily', 'Session edit', 'notes.md'].filter((word) => mine.text.includes(word))).toEqual([]);
    // The suggestion filter the CLI sends (`kortix cr ls --suggestions --from session`) answers the same.
    expect((await listed(w, s.bearer.token, '&held=session')).rows.map((r) => r.cr_id)).toEqual([own.cr_id]);

    // Show: the same record. Diff: the skill alone, with its new text, and nothing of the file at none.
    const show = await get(w, s.bearer.token, `change-requests/${own.cr_id}`);
    const record = (show.body.change_request as Row).metadata?.held_change;
    expect([show.status, record?.detail]).toEqual([200, null]);
    expect(JSON.stringify(show.body).includes('daily')).toBe(false);
    const diff = await diffOf(w, s.bearer.token, own.cr_id);
    expect([diff.status, diff.files]).toEqual([200, ['skills/triage/SKILL.md']]);
    expect([diff.text.includes('edited by the session'), diff.text.includes('daily'), diff.text.includes('# Daily'), diff.text.includes('Session edit')]).toEqual([true, false, false, false]);

    // The files it proposes, at the diff's ref: the skill as pushed; the file at none is a missing one, at the owner's ref too.
    const read = async (path: string, ref: string) => {
      const r = await get(w, s.bearer.token, `files/content?path=${path}&ref=${ref}`);
      return [r.status, r.body.content ?? r.body.error];
    };
    const whole = await diffOf(w, w.token, own.cr_id);
    expect(await read('skills/triage/SKILL.md', diff.ref)).toEqual([200, SKILL_EDIT]);
    expect(await read('workflows/daily.md', diff.ref)).toEqual([404, 'File not found']);
    expect(await read('workflows/daily.md', whole.ref)).toEqual([404, 'File not found']);

    // The merge preview of its own: version ids only, no path.
    const preview = await get(w, s.bearer.token, `change-requests/${own.cr_id}/merge-preview`);
    expect([preview.status, preview.body.conflicts]).toEqual([200, []]);
    expect(JSON.stringify(preview.body).includes('skills/') || JSON.stringify(preview.body).includes('daily')).toBe(false);

    // Another session's request, by id, and its merge preview: refused as git.
    const refused: Record<string, unknown> = {};
    for (const path of [`change-requests/${theirs.cr_id}`, `change-requests/${theirs.cr_id}/diff`, `change-requests/${theirs.cr_id}/merge-preview`, `files/content?path=skills/triage/notes.md&ref=held:${theirs.cr_id}:0`]) {
      refused[path] = await refusal(w, s.bearer.token, path);
    }
    expect(Object.values(refused)).toEqual([GIT_NEEDS_MANAGE, GIT_NEEDS_MANAGE, GIT_NEEDS_MANAGE, GIT_NEEDS_MANAGE]);

    // The owner reads both requests whole: both held files of the session's request.
    expect((await listed(w, w.token)).rows.map((r) => r.cr_id).sort()).toEqual([own.cr_id, theirs.cr_id].sort());
    expect(whole.files).toEqual(['skills/triage/SKILL.md', 'workflows/daily.md']);
  });

  test('flag off: a session without repository access lists no change request, as today', async () => {
    const w = await workspace(false);
    // Its token holds the git read; its session holds no repository access (its agent's list has no `project.gitops.read`).
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', { repository_access: false });
    const r = await get(w, s.bearer.token, 'change-requests?status=all');
    expect([r.status, r.body.code, r.body.reason]).toEqual([403, 'session_repository_access_denied', undefined]);
  });
});

describe('view mode: files/search answers the config at the session\'s level (A4.6)', () => {
  /** The paths `files/search` answers `token` for `q` (names, or with `content` the file text): status and sorted paths. */
  const search = async (w: Workspace, token: string, q: string, content = false) => {
    const r = await get(w, token, `files/search?q=${encodeURIComponent(q)}${content ? '&content=1' : ''}`);
    return [r.status, ((r.body.results ?? []) as Array<{ path: string }>).map((m) => m.path).sort()];
  };
  /** The volume holds the config, workspace content and a file the manifest does not name. */
  const files = { ...CONFIG, ...CONTENT, 'docs/open.md': 'Synthetic open doc.\n' };

  test('names and content: only the config paths the session reads; the owner finds every file', async () => {
    const w = await workspace(true, { files });
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    expect({
      yaml: await search(w, s.bearer.token, 'yaml'),
      md: await search(w, s.bearer.token, 'md'),
      text: await search(w, s.bearer.token, 'synthetic', true),
    }).toEqual({
      yaml: [200, ['agents/b.yaml']],
      md: [200, ['skills/triage/SKILL.md']],
      text: [200, ['agents/b.yaml', 'skills/triage/SKILL.md']],
    });
    expect({ md: await search(w, w.token, 'md'), text: await search(w, w.token, 'synthetic', true) }).toEqual({
      md: [200, ['docs/open.md', 'memory/notes.md', 'skills/triage/SKILL.md', 'workflows/daily.md']],
      text: [200, ['agents/b.yaml', 'agents/worker.yaml', 'docs/open.md', 'kortix.yaml', 'memory/notes.md', 'skills/triage/SKILL.md']],
    });
  });

  test('a read grant on /Config opens every config path, the agent files included (AD81), never workspace content or a file the manifest does not name', async () => {
    const w = await workspace(true, { files, reads: ['/Config'] });
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    expect({
      md: await search(w, s.bearer.token, 'md'),
      text: await search(w, s.bearer.token, 'synthetic', true),
      notes: await search(w, s.bearer.token, 'notes'),
      open: await search(w, s.bearer.token, 'open', true),
    }).toEqual({
      md: [200, ['skills/triage/SKILL.md', 'workflows/daily.md']],
      text: [200, ['agents/b.yaml', 'agents/worker.yaml', 'kortix.yaml', 'skills/triage/SKILL.md']],
      notes: [200, []],
      open: [200, []],
    });
  });

  test('a search at an older version stays refused as git', async () => {
    const w = await workspace(true);
    const initial = fx.headOf(w);
    expect((await push(w, w.token, 'workflows/daily.md', '# Owner edit\n')).status).toBe(200);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    expect(await refusal(w, s.bearer.token, `files/search?q=daily&ref=${initial}`)).toEqual(GIT_NEEDS_MANAGE);
  });
});

describe('an agent push at level none (A3.1, decided by A8.3)', () => {
  test('is held (202), not 404, and reads the same for a path the version holds and for a new one', async () => {
    const w = await workspace(true);
    const [first, second] = [await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION), await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION)];
    const existing = await push(w, first.bearer.token, 'workflows/daily.md', '# Edited\n');
    const fresh = await push(w, second.bearer.token, 'workflows/fresh.md', '# Edited\n');
    /** The answer with what differs by construction (the path, the request's id, number and URL) left out. */
    const shape = (r: { status: number; body: Record<string, unknown> }) =>
      JSON.stringify([r.status, r.body])
        .replaceAll('workflows/daily.md', '<path>')
        .replaceAll('workflows/fresh.md', '<path>')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
        .replace(/#\d+/g, '#<n>')
        .replace(/"number":\d+/g, '"number":0');
    expect([existing.status, (existing.body.reason as { code?: string }).code]).toEqual([202, 'config_level_insufficient']);
    expect(shape(fresh)).toBe(shape(existing));
    expect(JSON.stringify(existing.body).includes('# Daily')).toBe(false);
  });
});
