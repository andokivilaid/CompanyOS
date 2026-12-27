/**
 * Workspace region (spec §4 "Workspace region", REGION-*): where a
 * workspace's Files and its sessions' sandboxes run: the `us_region` feature
 * flag "US sandboxes", `GET|PATCH /v1/workspaces/:id/region`, and `region` on
 * a create. The local profile has
 * no cloud sandboxes, so it offers Europe alone; the two-region rules (the
 * change, the lock once the workspace holds data, the Drive row following, the
 * EU data boundary) are the DB suite apps/api/src/projects/workspace-region.integration.test.ts.
 *
 * Source of truth: apps/api/src/projects/workspace-region.ts and
 * apps/api/src/platform/services/sandbox-region.ts.
 */
import { assert } from '../core/expect';
import { flow } from '../core/flow';

const REGION = '/v1/workspaces/:workspaceId/region';

interface RegionView {
  region: 'eu' | 'us';
  regions: Array<{ id: 'eu' | 'us'; name: string }>;
  can_change: boolean;
  locked_by: 'data_boundary' | 'in_use' | null;
}

/** Records one value check: `actual` must deep-equal `expected`. */
function same(description: string, actual: unknown, expected: unknown): void {
  assert({ kind: 'value', description, expected, actual, pass: JSON.stringify(actual) === JSON.stringify(expected) });
}

flow(
  'REGION-1',
  {
    domain: 'projects',
    routes: ['GET /v1/platform/regions', 'GET /v1/workspaces/:workspaceId/region', 'PATCH /v1/workspaces/:workspaceId/region', 'POST /v1/workspaces'],
  },
  async (ctx) => {
    const owner = ctx.client.as(ctx.P.OWNER);
    const team = await ctx.fixtures.team();
    const project = await team.project();
    const params = { workspaceId: project.id };
    let offered: RegionView['regions'] = [];

    await ctx.step('GET /v1/platform/regions lists Europe first, and the default is one of the listed regions', async () => {
      const body = (await owner.get('/v1/platform/regions')).status(200).json<{ regions: RegionView['regions']; default: string }>();
      offered = body.regions;
      same('the first region', body.regions[0], { id: 'eu', name: 'Europe' });
      same('the default is listed', body.regions.some((r) => r.id === body.default), true);
    });

    await ctx.step('the owner reads the region of a new workspace: a listed region, nothing locks it, and it can change only when there is a second region', async () => {
      const view = (await owner.get(REGION, { params })).status(200).json<RegionView>();
      same('the regions', view.regions, offered);
      same('the region is listed', offered.some((r) => r.id === view.region), true);
      same('locked_by', view.locked_by, null);
      same('can_change', view.can_change, offered.length > 1);
    });

    await ctx.step('a region that does not exist answers 400 invalid_region; the region it has answers 200 and nothing moves', async () => {
      const before = (await owner.get(REGION, { params })).status(200).json<RegionView>().region;
      (await owner.patch(REGION, { region: 'mars' }, { params })).status(400).body().has('$.code', 'invalid_region');
      (await owner.patch(REGION, {}, { params })).status(400).body().has('$.code', 'invalid_region');
      (await owner.patch(REGION, { region: before }, { params })).status(200).body().has('$.region', before);
    });

    await ctx.step('a member with read access reads the region and may not change it; a nonmember gets 403', async () => {
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'viewer');
      const current = (await ctx.client.as(member).get(REGION, { params })).status(200).json<RegionView>().region;
      (await ctx.client.as(member).patch(REGION, { region: current }, { params })).status(403);
      (await ctx.client.as(ctx.P.NONMEMBER).get(REGION, { params })).status(403).body().has('$.code', 'workspace_access_denied');
    });

    await ctx.step('us where this deployment offers it: the owner moves the new workspace to us and back to eu', async () => {
      if (!offered.some((r) => r.id === 'us')) return;
      (await owner.patch(REGION, { region: 'us' }, { params })).status(200).body().has('$.region', 'us');
      (await owner.patch(REGION, { region: 'eu' }, { params })).status(200).body().has('$.region', 'eu');
    });

    await ctx.step('us where this deployment does not offer it: the PATCH and a create naming it answer 400 invalid_region, and no workspace is created', async () => {
      if (offered.some((r) => r.id === 'us')) return;
      (await owner.patch(REGION, { region: 'us' }, { params })).status(400).body().has('$.code', 'invalid_region');
      const fresh = ctx.client.as(await ctx.fixtures.user({ label: 'REGION-1', noAccount: true }));
      const name = ctx.fixtures.name('region-us');
      (await fresh.post('/v1/workspaces', { name, region: 'us' })).status(400).body().has('$.code', 'invalid_region');
      (await fresh.post('/v1/workspaces', { name, region: 'mars' })).status(400).body().has('$.code', 'invalid_region');
      const names = (await fresh.get('/v1/workspaces')).status(200).json<Array<{ name: string }>>().map((w) => w.name);
      same('the refused workspace is not listed', names.includes(name), false);
    });
  },
);

flow(
  'REGION-2',
  {
    domain: 'projects',
    requires: ['managedGit'],
    serial: true,
    routes: ['POST /v1/workspaces', 'GET /v1/workspaces/:workspaceId/region'],
  },
  async (ctx) => {
    const owner = ctx.client.as(ctx.P.OWNER);

    await ctx.step("POST /v1/workspaces with region 'eu' → 201, and the new workspace reads region eu", async () => {
      const created = (await owner.post('/v1/workspaces', { name: ctx.fixtures.name('region-eu'), region: 'eu' }))
        .status(201)
        .json<{ workspace_id: string }>();
      ctx.track('project', created.workspace_id);
      (await owner.get(REGION, { params: { workspaceId: created.workspace_id } })).status(200).body().has('$.region', 'eu');
    });
  },
);
