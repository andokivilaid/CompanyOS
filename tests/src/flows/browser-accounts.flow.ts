/**
 * The Browser connector (`/v1/projects/:projectId/browser-accounts/*`, flag
 * `platinum_browser`). Spec: tests/spec/end-to-end.md § Browser connector.
 * Source of truth: apps/api/src/projects/routes/browser-accounts.ts and
 * apps/api/src/connectors/kortix-agent/browser/.
 *
 * The local profile points Platinum at an address nothing answers, so this
 * flow covers what runs without a browser: the flag gate, the sign-in page and
 * browser settings checks (server-side, each refusal naming its field), an add
 * whose browser cannot open leaving no account behind, and 404 for accounts
 * that do not exist. The sign-in, an agent's browser and
 * the removal of a Platinum profile run against real Platinum browsers (the
 * feature's E2E) and in browser-accounts.integration.test.ts.
 */
import { flow } from '../core/flow';
import type { FlowContext } from '../core/types';
import { AgentPrincipalsWorld } from '../fixtures/agent-principals';

const R = {
  list: '/v1/projects/:projectId/browser-accounts',
  one: '/v1/projects/:projectId/browser-accounts/:connectionId',
  connect: '/v1/projects/:projectId/browser-accounts/:connectionId/connect',
  complete: '/v1/projects/:projectId/browser-accounts/:connectionId/connect/complete',
  cancel: '/v1/projects/:projectId/browser-accounts/:connectionId/connect/cancel',
} as const;

function expectCode(r: { statusCode: number; json<T>(): T; text(): string }, status: number, code: string, field?: string) {
  if (r.statusCode !== status) throw new Error(`expected ${status} ${code}, got ${r.statusCode}: ${r.text()}`);
  const body = r.json<{ code?: string; field?: string }>();
  if (body.code !== code) throw new Error(`expected ${code}, got ${r.text()}`);
  if (field !== undefined && body.field !== field) throw new Error(`expected field ${field}, got ${r.text()}`);
}

async function openWorld(ctx: FlowContext) {
  const team = await ctx.fixtures.team();
  const project = await team.project({ managedGit: true });
  const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
  return { project, world, owner: ctx.client.as(ctx.P.OWNER) };
}

flow(
  'BRW-1',
  {
    domain: 'connectors',
    requires: ['database'],
    timeoutMs: 120_000,
    routes: [
      `GET ${R.list}`,
      `POST ${R.list}`,
      `GET ${R.one}`,
      `DELETE ${R.one}`,
      `PATCH ${R.one}`,
      `POST ${R.connect}`,
      `POST ${R.complete}`,
      `POST ${R.cancel}`,
      'PATCH /v1/projects/:projectId/features',
    ],
  },
  async (ctx) => {
    const { project, world, owner } = await openWorld(ctx);
    const params = { projectId: project.id };

    await ctx.step('ANON → 401; with platinum_browser off (the default) every route → 403 feature_disabled', async () => {
      (await ctx.client.as(ctx.P.ANON).get(R.list, { params })).status(401);
      const off = await owner.get(R.list, { params });
      off.status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'platinum_browser');
      expectCode(await owner.post(R.list, { site_url: 'https://www.example.com' }, { params }), 403, 'feature_disabled');
    });

    await world.setFeature('platinum_browser', true);

    await ctx.step('flag on: GET lists no account yet, the countries, the regions, and the default browser settings', async () => {
      const body = (await owner.get(R.list, { params }))
        .status(200)
        .json<{ accounts: unknown[]; countries: string[]; regions: unknown[]; default_settings: Record<string, unknown> }>();
      if (body.accounts.length !== 0) throw new Error(JSON.stringify(body.accounts));
      if (!body.countries.includes('US') || !body.countries.includes('DE')) throw new Error(JSON.stringify(body.countries));
      // No Platinum here: no region is listed, so the UI offers no region choice.
      if (!Array.isArray(body.regions) || body.regions.length !== 0) throw new Error(JSON.stringify(body.regions));
      const d = body.default_settings;
      if (d.proxy !== 'managed' || d.display !== 'headless' || d.os !== 'auto' || d.country !== 'US' || d.idle_minutes !== 0 || d.max_minutes !== 60) {
        throw new Error(`defaults: ${JSON.stringify(d)}`);
      }
    });

    await ctx.step('a bad sign-in page or country → 400 before any browser opens', async () => {
      expectCode(await owner.post(R.list, { site_url: 'http://www.example.com' }, { params }), 400, 'browser_account_site_invalid');
      expectCode(await owner.post(R.list, { site_url: 'https://localhost/login' }, { params }), 400, 'browser_account_site_invalid');
      expectCode(await owner.post(R.list, { site_url: 'https://10.0.0.7' }, { params }), 400, 'browser_account_site_invalid');
      expectCode(await owner.post(R.list, { site_url: 'https://user:pw@www.example.com' }, { params }), 400, 'browser_account_site_invalid');
      expectCode(await owner.post(R.list, { site_url: 'https://www.example.com', country: 'XX' }, { params }), 400, 'browser_account_settings_invalid', 'country');
    });

    await ctx.step('bad browser settings → 400 naming the field, before any browser opens', async () => {
      const add = (settings: Record<string, unknown>) => owner.post(R.list, { site_url: 'https://www.example.com', settings }, { params });
      expectCode(await add({ display: 'vr' }), 400, 'browser_account_settings_invalid', 'display');
      expectCode(await add({ os: 'android' }), 400, 'browser_account_settings_invalid', 'os');
      expectCode(await add({ locale: 'German' }), 400, 'browser_account_settings_invalid', 'locale');
      expectCode(await add({ timezone: 'Mars/Olympus' }), 400, 'browser_account_settings_invalid', 'timezone');
      expectCode(await add({ idle_minutes: 1000 }), 400, 'browser_account_settings_invalid', 'idle_minutes');
      expectCode(await add({ max_minutes: 1 }), 400, 'browser_account_settings_invalid', 'max_minutes');
      expectCode(await add({ proxy: 'custom' }), 400, 'browser_account_settings_invalid', 'custom_proxy');
      expectCode(await add({ proxy: 'custom', custom_proxy: { server: 'socks5://127.0.0.1:1080' } }), 400, 'browser_account_settings_invalid', 'custom_proxy');
      // A region needs the org's region list; with none readable a new region is refused.
      expectCode(await add({ region: 'eu-west' }), 400, 'browser_account_settings_invalid', 'region');
    });

    await ctx.step('an add whose browser cannot open (no Platinum here) → 503, and leaves no account behind', async () => {
      const r = await owner.post(R.list, { site_url: 'www.kortix-flow.example.com/login', label: 'Flow site' }, { params });
      expectCode(r, 503, 'browser_account_platform_error');
      const body = (await owner.get(R.list, { params })).status(200).json<{ accounts: unknown[] }>();
      if (body.accounts.length !== 0) throw new Error(`a failed add left ${JSON.stringify(body.accounts)}`);
    });

    await ctx.step('an account that does not exist → 404 on every per-account route', async () => {
      const missing = { ...params, connectionId: '00000000-0000-4000-8000-000000000000' };
      for (const r of [
        await owner.get(R.one, { params: missing }),
        await owner.post(R.connect, {}, { params: missing }),
        await owner.post(R.complete, {}, { params: missing }),
        await owner.post(R.cancel, {}, { params: missing }),
        await owner.patch(R.one, { settings: { display: 'headless' } }, { params: missing }),
        await owner.del(R.one, { params: missing }),
      ]) {
        expectCode(r, 404, 'browser_account_not_found');
      }
    });
  },
);
