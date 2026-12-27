/**
 * The session browser (flag `platinum_browser`): the box's launch/close/status
 * routes, the person's Cloud browser panel routes and the workspace defaults.
 * Spec: tests/spec/end-to-end.md § Session browser. Source of truth:
 * apps/api/src/projects/routes/session-browser.ts and
 * apps/api/src/connectors/kortix-agent/browser/session.ts.
 *
 * The local profile points Platinum at an address nothing answers, so this
 * flow covers what runs without a browser: who may call what, the flag off
 * answering `local` to the box (its Chromium, as without the flag), a launch
 * whose browser cannot start answering `local` too, a person's panel with no
 * browser yet, and the defaults' server-side checks. A real browser (create,
 * live view, take control, delete, billing) runs in
 * session-browser.integration.test.ts and the feature's E2E on Platinum.
 */
import { flow } from '../core/flow';
import { log } from '../core/log';
import type { FlowContext } from '../core/types';
import { createDatabaseSession } from '../fixtures/database-project';
import { lockProjectFirst } from '../fixtures/token-binding-lock';
import { AgentPrincipalsWorld } from '../fixtures/agent-principals';

const R = {
  launch: '/v1/projects/:projectId/session-browser/launch',
  close: '/v1/projects/:projectId/session-browser/close',
  status: '/v1/projects/:projectId/session-browser',
  panel: '/v1/projects/:projectId/sessions/:sessionId/browser',
  live: '/v1/projects/:projectId/sessions/:sessionId/browser/live-url',
  takeover: '/v1/projects/:projectId/sessions/:sessionId/browser/takeover',
  release: '/v1/projects/:projectId/sessions/:sessionId/browser/release',
  defaults: '/v1/projects/:projectId/browser-defaults',
} as const;

function expectCode(r: { statusCode: number; json<T>(): T; text(): string }, status: number, code: string, field?: string) {
  if (r.statusCode !== status) throw new Error(`expected ${status} ${code}, got ${r.statusCode}: ${r.text()}`);
  const body = r.json<{ code?: string; field?: string }>();
  if (body.code !== code) throw new Error(`expected ${code}, got ${r.text()}`);
  if (field !== undefined && body.field !== field) throw new Error(`expected field ${field}, got ${r.text()}`);
}

async function openDb(ctx: FlowContext) {
  const { Client: PgClient } = await import('pg');
  const databaseUrl = ctx.env.databaseUrl!;
  const db = new PgClient({ connectionString: databaseUrl, ssl: /localhost|127\.0\.0\.1/.test(databaseUrl) ? false : { rejectUnauthorized: false } });
  await db.connect();
  return db;
}

flow(
  'SBR-1',
  {
    domain: 'sessions',
    requires: ['database'],
    timeoutMs: 120_000,
    routes: [
      `POST ${R.launch}`,
      `POST ${R.close}`,
      `GET ${R.status}`,
      `GET ${R.panel}`,
      `POST ${R.live}`,
      `POST ${R.takeover}`,
      `POST ${R.release}`,
      `GET ${R.defaults}`,
      `PUT ${R.defaults}`,
      'PATCH /v1/projects/:projectId/features',
      'POST /v1/accounts/tokens',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { projectId: project.id };
    const sessionId = await createDatabaseSession(ctx.env, { projectId: project.id, accountId: team.id, userId: ctx.P.OWNER.userId! });
    const sessionParams = { ...params, sessionId };

    // A token bound to the session, as the box holds one.
    const minted = await owner.post('/v1/accounts/tokens', { name: 'SBR box', account_id: team.id });
    minted.status(201);
    const credential = minted.json<{ token_id: string; secret_key: string }>();
    const db = await openDb(ctx);
    try {
      await db.query("INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, status) VALUES ($1::uuid, $1, $2, $3, 'active')", [sessionId, team.id, project.id]);
      await db.query(lockProjectFirst('UPDATE kortix.account_tokens SET project_id = $2, session_id = $3, agent_grant = $4::jsonb, account_id = $5 WHERE token_id = $1'), [
        credential.token_id, project.id, sessionId, JSON.stringify({ agent: 'worker', permissions: 'all', connectors: 'all', env: 'all' }), team.id,
      ]);
    } finally {
      await db.end();
    }
    const box = ctx.client.withBearer(credential.secret_key, 'SESSION_BOX');

    try {
      await ctx.step('ANON → 401; flag off: the box is told to use its own Chromium, every person route → 403 feature_disabled', async () => {
        (await ctx.client.as(ctx.P.ANON).post(R.launch, {}, { params })).status(401);
        (await box.post(R.launch, { agent_browser_session: 'default' }, { params })).status(200).body().has('$.kind', 'local').has('$.reason', 'flag_off');
        (await box.get(R.status, { params })).status(200).body().has('$.enabled', false).has('$.browser', null);
        for (const r of [
          await owner.get(R.panel, { params: sessionParams }),
          await owner.post(R.live, {}, { params: sessionParams }),
          await owner.get(R.defaults, { params }),
        ]) {
          r.status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'platinum_browser');
        }
      });

      await world.setFeature('platinum_browser', true);

      await ctx.step('only the session launches its browser; only a person watches it', async () => {
        expectCode(await owner.post(R.launch, {}, { params }), 403, 'session_browser_session_only');
        expectCode(await owner.post(R.close, { run_id: '00000000-0000-4000-8000-000000000000' }, { params }), 403, 'session_browser_session_only');
        expectCode(await box.get(R.panel, { params: sessionParams }), 403, 'session_browser_people_only');
        expectCode(await box.post(R.takeover, {}, { params: sessionParams }), 403, 'session_browser_people_only');
        expectCode(await box.put(R.defaults, { settings: { display: 'headful' } }, { params }), 403, 'session_browser_people_only');
      });

      await ctx.step('flag on, no browser yet: the panel says so; a live link, take control and release → 409', async () => {
        (await owner.get(R.panel, { params: sessionParams })).status(200).body().has('$.enabled', true).has('$.browser', null);
        expectCode(await owner.post(R.live, { mode: 'view' }, { params: sessionParams }), 409, 'session_browser_none');
        expectCode(await owner.post(R.live, { mode: 'remote' }, { params: sessionParams }), 400, 'session_browser_mode_invalid');
        expectCode(await owner.post(R.takeover, {}, { params: sessionParams }), 409, 'session_browser_none');
        expectCode(await owner.post(R.release, {}, { params: sessionParams }), 409, 'session_browser_none');
        (await owner.get(R.panel, { params: { ...params, sessionId: '00000000-0000-4000-8000-000000000000' } })).status(404);
      });

      await ctx.step('a launch whose browser cannot start (no Platinum here): the box uses its own Chromium; close needs a run id', async () => {
        const launch = (await box.post(R.launch, { agent_browser_session: 'default', headed: true }, { params })).status(200).json<{ kind: string; reason?: string }>();
        if (launch.kind !== 'local') throw new Error(`expected local, got ${JSON.stringify(launch)}`);
        expectCode(await box.post(R.close, {}, { params }), 400, 'session_browser_run_invalid');
        (await box.post(R.close, { run_id: '00000000-0000-4000-8000-000000000000' }, { params })).status(200).body().has('$.closed', false);
      });

      await ctx.step('workspace defaults: the session defaults, every value checked server-side, a change kept', async () => {
        const d = (await owner.get(R.defaults, { params })).status(200).json<{ settings: Record<string, unknown>; countries: string[]; regions: unknown[] }>();
        const s = d.settings;
        if (s.country !== 'US' || s.proxy !== 'auto' || s.display !== 'headless' || s.idle_minutes !== 10 || s.max_minutes !== 240) {
          throw new Error(`defaults: ${JSON.stringify(s)}`);
        }
        if (!d.countries.includes('DE') || !Array.isArray(d.regions) || d.regions.length !== 0) throw new Error(JSON.stringify(d));
        const put = (settings: Record<string, unknown>) => owner.put(R.defaults, { settings }, { params });
        expectCode(await put({ display: 'vr' }), 400, 'browser_settings_invalid', 'display');
        expectCode(await put({ country: 'XX' }), 400, 'browser_settings_invalid', 'country');
        expectCode(await put({ max_minutes: 1 }), 400, 'browser_settings_invalid', 'max_minutes');
        expectCode(await put({ proxy: 'custom', custom_proxy: { server: 'socks5://127.0.0.1:1080' } }), 400, 'browser_settings_invalid', 'custom_proxy');
        // Proxy credentials live only on a Browser account: the workspace default refuses any custom proxy.
        expectCode(await put({ proxy: 'custom', custom_proxy: { server: 'socks5://user:pass@proxy.example.com:1080' } }), 400, 'browser_settings_invalid', 'proxy');
        (await put({ country: 'DE', proxy: 'none', display: 'headful', idle_minutes: 5 })).status(200).body().has('$.settings.country', 'DE').has('$.settings.proxy', 'none').has('$.settings.display', 'headful');
        (await owner.get(R.defaults, { params })).status(200).body().has('$.settings.country', 'DE').has('$.settings.proxy', 'none').has('$.settings.idle_minutes', 5).has('$.settings.max_minutes', 240);
        (await put({ proxy: 'auto' })).status(200).body().has('$.settings.proxy', 'auto');
        (await owner.get(R.defaults, { params })).status(200).body().has('$.settings.proxy', 'auto').has('$.settings.country', 'DE');
      });
    } finally {
      const cleanup = await openDb(ctx);
      await cleanup
        .query('DELETE FROM kortix.session_sandboxes WHERE account_id = $1 AND external_id IS NULL', [team.id])
        .catch((error) => log.warn(`teardown sandbox rows failed: ${(error as Error)?.message ?? error}`))
        .finally(() => cleanup.end().catch(() => {}));
    }
  },
);
