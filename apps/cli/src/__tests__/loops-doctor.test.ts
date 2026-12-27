import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectLoopChecks, isQuickTunnel, type Check } from '../onboarding/loops-doctor.ts';
import { createApiClient } from '../api/client.ts';
import { manifestNeeds } from '../onboarding/manifest-needs.ts';
import { githubEventsOfFilter } from '../onboarding/manifest-needs.ts';

// The tunnel line exists only for a quick tunnel: its URL changes on every
// restart, and then every webhook and sandbox callback misses the API.
let dir = '';
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

test('a quick tunnel is only a *.trycloudflare.com API base', () => {
  expect(isQuickTunnel('https://synthetic-words.trycloudflare.com')).toBe(true);
  expect(isQuickTunnel('https://synthetic-words.trycloudflare.com/v1')).toBe(true);
  expect(isQuickTunnel('https://api.kortix.com')).toBe(false);
  expect(isQuickTunnel('http://localhost:8008/v1')).toBe(false);
  expect(isQuickTunnel(null)).toBe(false);
});

test('an unreachable tunnel is a red line that probes /v1/health; a reachable one is green', async () => {
  dir = mkdtempSync(join(tmpdir(), 'kortix-loops-doctor-'));
  writeFileSync(join(dir, 'kortix.yaml'), 'default_agent: mykortix\nbuiltin_agents:\n  my_kortix: true\n');
  const probed: string[] = [];
  const base = { root: dir, manifestFile: join(dir, 'kortix.yaml'), needs: null, client: null, projectId: null, repo: null, apiBase: 'https://synthetic-words.trycloudflare.com' };
  const down = await collectLoopChecks({ ...base, fetchHealth: async (url) => (probed.push(url), 530) });
  expect(probed).toEqual(['https://synthetic-words.trycloudflare.com/v1/health']);
  expect(down.find((c) => c.name === 'public URL')).toMatchObject({ state: 'fail' });
  const up = await collectLoopChecks({ ...base, fetchHealth: async () => 200 });
  expect(up.find((c) => c.name === 'public URL')).toMatchObject({ state: 'ok' });
  const cloud = await collectLoopChecks({ ...base, apiBase: 'https://api.kortix.com', fetchHealth: async () => 0 });
  expect(cloud.find((c) => c.name === 'public URL')).toBeUndefined();
});

test('GitHub events come from headers.github_event: one event, { in: [...] }, or nested headers', () => {
  expect(githubEventsOfFilter({ 'headers.github_event': 'issues' })).toEqual(['issues']);
  expect(githubEventsOfFilter({ 'headers.github_event': { in: ['pull_request_review', 'issue_comment'] } })).toEqual(['pull_request_review', 'issue_comment']);
  expect(githubEventsOfFilter({ headers: { github_event: 'push' } })).toEqual(['push']);
  expect(githubEventsOfFilter({ 'body.action': 'labeled' })).toEqual([]);
  expect(githubEventsOfFilter(undefined)).toEqual([]);
});


test('ordered verdicts preserve failed reads, optional gates and concurrent request batching', async () => {
  dir = mkdtempSync(join(tmpdir(), 'kortix-loop-verdicts-'));
  const manifestFile = join(dir, 'kortix.yaml');
  writeFileSync(manifestFile, 'default_agent: mykortix\nbuiltin_agents:\n  my_kortix: true\n');
  const needs = manifestNeeds({});
  needs.secrets = [
    { name: 'HOOK', sources: [], required: true, webhook: true },
    { name: 'PERSON', sources: [], required: true, webhook: false },
    { name: 'OPTIONAL', sources: [], required: false, webhook: false },
  ];
  needs.triggers = [{ slug: 'nightly', enabled: true, webhook: false }];
  needs.sandbox_templates = ['ready', 'building', 'failed', 'missing'];
  needs.connectors = ['connected', 'active', 'needs_auth', 'missing'].map((slug) => ({ slug, provider: 'mcp' }));
  needs.uses_slack = true;
  const requests: string[] = [];
  const pending: Array<() => void> = [];
  let failedReads = false;
  let batchSize = 6;
  let available = false;
  let configured = false;
  let missingTrigger = false;
  const server = Bun.serve({ port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    requests.push(path);
    await new Promise<void>((resolve) => {
      pending.push(resolve);
      if (pending.length === batchSize) pending.splice(0).forEach((release) => release());
    });
    if (failedReads) return new Response('{}', { status: 403 });
    const body = path.endsWith('/secrets') ? { items: configured ? [{ name: 'HOOK', configured: true }, { name: 'PERSON', configured: true }] : [] }
      : path.endsWith('/triggers') ? { triggers: missingTrigger ? [] : [{ slug: 'nightly', enabled: true }], triggers_paused: true }
      : path.endsWith('/snapshots') ? { templates: [{ slug: 'ready', ready: true }], builds: [{ slug: 'building', status: 'building' }, { template_slug: 'failed', status: 'failed', error: 'bad build\nprivate detail' }] }
      : path.endsWith('/connectors') ? { connectors: [{ slug: 'connected', state: 'connected' }, { slug: 'active', status: 'active' }, { slug: 'needs_auth', state: 'needs_auth' }] }
      : path.endsWith('/installation') ? null : { defaultModel: 'synthetic/model', models: { 'synthetic/model': { available } } };
    return Response.json(body);
  } });
  try {
    const ctx = { root: dir, manifestFile, needs, client: createApiClient({ apiBase: server.url.toString(), token: 'synthetic' }), projectId: 'synthetic', apiBase: null, repo: null };
    const prefix: Check[] = [{ name: 'manifest', state: 'ok', detail: 'valid' }, { name: 'workspace', state: 'ok', detail: 'synthetic' }];
    const result = await collectLoopChecks(ctx);
    expect([...requests].sort()).toEqual(['/v1/workspaces/synthetic/secrets', '/v1/workspaces/synthetic/triggers', '/v1/workspaces/synthetic/snapshots', '/v1/connectors/workspaces/synthetic/connectors', '/v1/workspaces/synthetic/channels/slack/installation', '/v1/workspaces/synthetic/model-picker'].sort());
    expect(result).toEqual([...prefix,
      { name: 'webhook secrets', state: 'fail', detail: 'not set: HOOK', fix: 'kortix doctor --loops --fix (generates them)', phase: 'secrets' },
      { name: 'secrets', state: 'fail', detail: 'not set: PERSON', fix: 'kortix secrets request PERSON --scope runtime', phase: 'secrets' },
      { name: 'triggers', state: 'warn', detail: 'live, but paused for the workspace', fix: 'kortix triggers resume' },
      { name: 'sandbox ready', state: 'ok', detail: 'image built' },
      { name: 'sandbox building', state: 'fail', detail: 'build running', fix: 'kortix sandboxes build building --wait', phase: 'sandbox' },
      { name: 'sandbox failed', state: 'fail', detail: 'last build failed: bad build', fix: 'kortix sandboxes build failed --wait', phase: 'sandbox' },
      { name: 'sandbox missing', state: 'fail', detail: 'not built yet', fix: 'kortix sandboxes build missing --wait', phase: 'sandbox' },
      { name: 'connector connected', state: 'ok', detail: 'connected' },
      { name: 'connector active', state: 'ok', detail: 'connected' },
      { name: 'connector needs_auth', state: 'fail', detail: 'needs auth', fix: 'kortix connectors connect needs_auth', phase: 'connectors' },
      { name: 'connector missing', state: 'fail', detail: 'not on the workspace yet', fix: 'kortix connectors connect missing', phase: 'ship' },
      { name: 'slack', state: 'fail', detail: 'kortix.yaml uses Slack; the workspace has no Slack connection', fix: 'kortix channels connect', phase: 'slack' },
      { name: 'model', state: 'fail', detail: 'synthetic/model is not connected', fix: 'kortix providers login claude --start --share workspace' },
    ]);
    configured = true;
    available = true;
    missingTrigger = true;
    const alternate = await collectLoopChecks(ctx);
    expect(alternate.slice(0, 4)).toEqual([...prefix,
      { name: 'secrets', state: 'warn', detail: 'optional not set: OPTIONAL' },
      { name: 'triggers', state: 'fail', detail: 'not on the workspace yet: nightly', fix: 'kortix ship', phase: 'ship' },
    ]);
    expect(alternate.slice(4, -1)).toEqual(result.slice(5, -1));
    expect(alternate.at(-1)).toEqual({ name: 'model', state: 'ok', detail: 'synthetic/model' });
    failedReads = true;
    needs.sandbox_templates = [];
    needs.connectors = [];
    needs.uses_slack = false;
    // Release the three mandatory requests when optional reads are gated off.
    batchSize = 3;
    try {
      expect(await collectLoopChecks(ctx)).toEqual([...prefix,
        { name: 'secrets', state: 'fail', detail: 'cannot read the workspace secrets' },
        { name: 'triggers', state: 'fail', detail: 'cannot read the workspace triggers' },
        { name: 'model', state: 'fail', detail: 'no default model', fix: 'kortix providers login claude --start --share workspace' },
      ]);
    } finally { batchSize = 6; }
    expect(requests.slice(12).sort()).toEqual(['/v1/workspaces/synthetic/secrets', '/v1/workspaces/synthetic/triggers', '/v1/workspaces/synthetic/model-picker'].sort());
    expect(await collectLoopChecks({ ...ctx, manifestFile: null })).toEqual([{ name: 'manifest', state: 'fail', detail: 'no kortix.yaml in this repository', fix: 'write kortix.yaml (kortix init, or adapt a reference repository from kortix plan)' }]);
    expect(await collectLoopChecks({ ...ctx, client: null })).toEqual([prefix[0], { name: 'workspace', state: 'fail', detail: 'this folder is not linked to a Kortix workspace', fix: 'kortix ship', phase: 'ship' }]);
    expect(await collectLoopChecks({ ...ctx, needs: null })).toEqual(prefix);
    expect(requests).toHaveLength(15);
  } finally { server.stop(true); }
});
