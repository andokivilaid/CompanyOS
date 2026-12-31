/**
 * Review Center — per-project human-in-the-loop inbox. Maps to spec §11b (RV-1..11).
 *
 * Scope: native items (output/decision/batch). We assert the read endpoints, the
 * submit + act + bulk validation surfaces, and the access boundaries — all against
 * real handlers, without creating durable rows (validation paths only, like the
 * change-requests flow). Unknown :reviewItemId → 404; bad enums → 400.
 *
 * Review Center is on for every project: no step enables a feature flag first,
 * and RV-1 pins that `review_center` is no longer a flag the API accepts.
 *
 * RV-9 and RV-10 cover the review v2 person actions (#13410): the workspace
 * review policy, and a person's risk level and reply on a real change request.
 */
import { assert } from '../core/expect';
import { flow } from '../core/flow';
import { waitFor } from '../core/poll';
import { assertDenial } from '../fixtures/agent-principals';
import { bindDatabaseSessionCredential, createDatabaseSession } from '../fixtures/database-project';
import { dbSsl } from '../fixtures/db-ssl';

const RANDOM_UUID = '00000000-0000-4000-a000-0000000000d1';

function check(description: string, pass: boolean, expected: unknown, actual: unknown): void {
  assert({ kind: 'review', description, expected, actual, pass });
}

/** JSON with object keys sorted: a value read back from jsonb keeps no key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v,
  );
}

interface ReviewRow {
  review_item_id: string;
  status: string;
}

flow(
  'RV-1',
  {
    domain: 'review',
    tags: ['smoke'],
    routes: [
      'PATCH /v1/workspaces/:projectId/features',
      'GET /v1/workspaces/:projectId/review/items',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('Review Center is not a feature flag: toggling review_center → 400 unknown flag', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).patch(
        '/v1/workspaces/:projectId/features',
        { feature: 'review_center', enabled: false },
        { params: { projectId: p.id } },
      );
      r.status(400);
    });
    await ctx.step('OWNER lists review items with no flag override → 200 with envelope', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get('/v1/workspaces/:projectId/review/items', { params: { projectId: p.id } });
      r.status(200).body().exists('$.review_items');
    });
    await ctx.step('invalid segment → 400', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
        params: { projectId: p.id },
        query: { segment: 'soon' },
      });
      r.status(400);
    });
    await ctx.step('invalid kind → 400', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
        params: { projectId: p.id },
        query: { kind: 'wizard' },
      });
      r.status(400);
    });
  },
);

flow(
  'RV-2',
  {
    domain: 'review',
    routes: [
      'GET /v1/workspaces/:projectId/review/items/:reviewItemId',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('unknown reviewItemId → 404', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get('/v1/workspaces/:projectId/review/items/:reviewItemId', {
          params: { projectId: p.id, reviewItemId: RANDOM_UUID },
        });
      r.status(404);
    });
  },
);

flow(
  'RV-3',
  {
    domain: 'review',
    routes: [
      'POST /v1/workspaces/:projectId/review/items',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('missing title → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items',
          { kind: 'output' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step('non-submittable kind (change) → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items',
          { kind: 'change', title: ctx.fixtures.name('rv') },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step('invalid risk → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items',
          { kind: 'output', title: ctx.fixtures.name('rv'), risk: 'nuclear' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
  },
);

flow(
  'RV-4',
  {
    domain: 'review',
    routes: [
      'POST /v1/workspaces/:projectId/review/items/:reviewItemId/act',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('invalid verdict → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items/:reviewItemId/act',
          { verdict: 'merge' },
          { params: { projectId: p.id, reviewItemId: RANDOM_UUID } },
        );
      r.status(400);
    });
    await ctx.step('valid verdict on unknown id → 404', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items/:reviewItemId/act',
          { verdict: 'approve' },
          { params: { projectId: p.id, reviewItemId: RANDOM_UUID } },
        );
      r.status(404);
    });
  },
);

flow(
  'RV-5',
  {
    domain: 'review',
    routes: [
      'POST /v1/workspaces/:projectId/review/items',
      'POST /v1/workspaces/:projectId/review/bulk',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('missing ids → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/bulk',
          { verdict: 'approve' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step('invalid verdict → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/bulk',
          { ids: [RANDOM_UUID], verdict: 'merge' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step('51 ids → 400 (at most 50 per request)', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/bulk',
          { ids: Array.from({ length: 51 }, () => RANDOM_UUID), verdict: 'approve' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    // A pending connector call needs a live governed call from an agent session,
    // which the local profile cannot raise (IAM-30). Resolved, expired,
    // preview_unavailable and forbidden calls are pinned in the DB suite
    // apps/api/src/__tests__/integration-review-bulk-approvals.test.ts.
    const fresh = await ctx.fixtures.project({ name: ctx.fixtures.name('rv5') });
    let nativeId = '';
    await ctx.step('OWNER submits one native item', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/items',
        { kind: 'output', title: ctx.fixtures.name('rv5') },
        { params: { projectId: fresh.id } },
      );
      r.status(201);
      nativeId = r.json<{ review_item_id: string }>().review_item_id;
    });
    await ctx.step('bulk approve over native, cr: and call: ids → one result per id, in request order', async () => {
      const ids = [nativeId, `cr:${RANDOM_UUID}`, `call:${RANDOM_UUID}`, 'call:not-a-uuid'];
      const r = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/bulk',
        { ids, verdict: 'approve' },
        { params: { projectId: fresh.id } },
      );
      r.status(200).body().has('$.updated', 1);
      const expected = [
        { id: nativeId, ok: true },
        { id: ids[1], ok: false, code: 'not_bulk_actionable' },
        { id: ids[2], ok: false, code: 'not_found' },
        { id: ids[3], ok: false, code: 'not_found' },
      ];
      const results = r.json<{ results: unknown }>().results;
      check('bulk results', JSON.stringify(results) === JSON.stringify(expected), expected, results);
    });
    await ctx.step('dismiss on a call: id → not_bulk_actionable (calls take approve or reject only)', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/bulk',
        { ids: [`call:${RANDOM_UUID}`], verdict: 'dismiss' },
        { params: { projectId: fresh.id } },
      );
      r.status(200).body().has('$.updated', 0);
      const results = r.json<{ results: unknown }>().results;
      const expected = [{ id: `call:${RANDOM_UUID}`, ok: false, code: 'not_bulk_actionable' }];
      check('dismiss on call', JSON.stringify(results) === JSON.stringify(expected), expected, results);
    });
  },
);

flow(
  'RV-6',
  { domain: 'review', routes: ['GET /v1/workspaces/:projectId/review/items'] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('NONMEMBER cannot list → 403/404', async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get('/v1/workspaces/:projectId/review/items', { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step('ANON cannot list → 401', async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get('/v1/workspaces/:projectId/review/items', { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// KRTX-2316: the always-mounted badges read counts, not the inbox.
flow(
  'RV-7',
  {
    domain: 'review',
    routes: [
      'GET /v1/workspaces/:projectId/review/summary',
      'POST /v1/workspaces/:projectId/review/items',
      'POST /v1/workspaces/:projectId/review/items/:reviewItemId/act',
      'GET /v1/workspaces/:projectId/review/items',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.project({ name: ctx.fixtures.name('rv7') });
    const summary = async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get('/v1/workspaces/:projectId/review/summary', { params: { projectId: p.id } });
      r.status(200);
      return { body: r.json<{ needs_you_total: number; needs_you_by_session: Record<string, number> }>(), bytes: r.text().length };
    };
    await ctx.step('an empty inbox → 200 {needs_you_total: 0, needs_you_by_session: {}}', async () => {
      const { body } = await summary();
      check('zero counts', body.needs_you_total === 0 && Object.keys(body.needs_you_by_session).length === 0, { needs_you_total: 0, needs_you_by_session: {} }, body);
    });
    const ids: string[] = [];
    await ctx.step('OWNER submits 3 items → 201 each', async () => {
      for (const kind of ['output', 'decision', 'batch']) {
        const r = await ctx.client.as(ctx.P.OWNER).post(
          '/v1/workspaces/:projectId/review/items',
          { kind, title: ctx.fixtures.name(`rv7-${kind}`) },
          { params: { projectId: p.id } },
        );
        r.status(201);
        ids.push(r.json<{ review_item_id: string }>().review_item_id);
      }
    });
    await ctx.step('the summary counts the 3 → needs_you_total 3; items with no session count in the total only', async () => {
      const { body, bytes } = await summary();
      check('needs_you_total', body.needs_you_total === 3, 3, body.needs_you_total);
      check('no session keys', Object.keys(body.needs_you_by_session).length === 0, {}, body.needs_you_by_session);
      check('under 2 KB', bytes < 2_048, '< 2048', bytes);
    });
    await ctx.step('approving one → needs_you_total 2, equal to the needs_you segment of the list', async () => {
      const act = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/items/:reviewItemId/act',
        { verdict: 'approve' },
        { params: { projectId: p.id, reviewItemId: ids[0] } },
      );
      act.status(200).body().has('$.status', 'approved');
      const { body } = await summary();
      check('needs_you_total', body.needs_you_total === 2, 2, body.needs_you_total);
      const list = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
        params: { projectId: p.id },
        query: { segment: 'needs_you' },
      });
      list.status(200);
      const rows = list.json<{ review_items: ReviewRow[] }>().review_items;
      check('list and summary agree', rows.length === body.needs_you_total, body.needs_you_total, rows.length);
    });
    await ctx.step('NONMEMBER → 403/404; ANON → 401', async () => {
      const outsider = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get('/v1/workspaces/:projectId/review/summary', { params: { projectId: p.id } });
      outsider.status([403, 404]);
      const anon = await ctx.client
        .as(ctx.P.ANON)
        .get('/v1/workspaces/:projectId/review/summary', { params: { projectId: p.id } });
      anon.status(401);
    });
  },
);

// KRTX-2316: the inbox is bounded: one page, a cursor, a ceiling.
flow(
  'RV-8',
  {
    domain: 'review',
    routes: [
      'POST /v1/workspaces/:projectId/review/items',
      'POST /v1/workspaces/:projectId/review/bulk',
      'GET /v1/workspaces/:projectId/review/items',
      'GET /v1/workspaces/:projectId/review/items/:reviewItemId',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.project({ name: ctx.fixtures.name('rv8') });
    const ids: string[] = [];
    await ctx.step('OWNER submits 5 items and dismisses 2 → 3 Needs you, 2 Done', async () => {
      for (let i = 0; i < 5; i += 1) {
        const r = await ctx.client.as(ctx.P.OWNER).post(
          '/v1/workspaces/:projectId/review/items',
          { kind: 'output', title: ctx.fixtures.name(`rv8-${i}`) },
          { params: { projectId: p.id } },
        );
        r.status(201);
        ids.push(r.json<{ review_item_id: string }>().review_item_id);
      }
      const bulk = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/bulk',
        { ids: ids.slice(0, 2), verdict: 'dismiss' },
        { params: { projectId: p.id } },
      );
      bulk.status(200).body().has('$.updated', 2);
    });
    await ctx.step('limit=2 pages through all 5 once: Needs you first, then Done; the last page has next_cursor null', async () => {
      const seen: ReviewRow[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page += 1) {
        const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
          params: { projectId: p.id },
          query: cursor ? { limit: '2', cursor } : { limit: '2' },
        });
        r.status(200);
        const body = r.json<{ review_items: ReviewRow[]; next_cursor: string | null }>();
        check('page size ≤ 2', body.review_items.length <= 2, '<= 2', body.review_items.length);
        seen.push(...body.review_items);
        cursor = body.next_cursor;
        if (!cursor) break;
      }
      check('cursor ended', cursor === null, null, cursor);
      const got = seen.map((row) => row.review_item_id);
      check('every item once', new Set(got).size === 5 && got.every((id) => ids.includes(id)), [...ids].sort(), [...got].sort());
      const order = seen.map((row) => row.status).join(',');
      const expected = 'needs_you,needs_you,needs_you,dismissed,dismissed';
      check('Needs you before Done', order === expected, expected, order);
    });
    await ctx.step('segment=done → the 2 dismissed items, next_cursor null', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
        params: { projectId: p.id },
        query: { segment: 'done' },
      });
      r.status(200).body().has('$.next_cursor', null);
      const rows = r.json<{ review_items: ReviewRow[] }>().review_items;
      check('2 done items', rows.length === 2 && rows.every((row) => row.status === 'dismissed'), 2, rows.length);
    });
    await ctx.step('limit above the 200 ceiling → 400; 200 → 200; 0, a word and a forged cursor → 400', async () => {
      const get = (query: Record<string, string>) =>
        ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', { params: { projectId: p.id }, query });
      (await get({ limit: '201' })).status(400);
      (await get({ limit: '200' })).status(200);
      (await get({ limit: '0' })).status(400);
      (await get({ limit: 'many' })).status(400);
      (await get({ cursor: 'not-a-cursor' })).status(400);
      (await get({ session_id: 'not-a-uuid' })).status(400);
    });
    await ctx.step('a native item reads by id, off any page → 200; a cr: id with no change request → 404', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items/:reviewItemId', {
        params: { projectId: p.id, reviewItemId: ids[0] },
      });
      r.status(200).body().has('$.review_item.review_item_id', ids[0]);
      const missing = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items/:reviewItemId', {
        params: { projectId: p.id, reviewItemId: `cr:${RANDOM_UUID}` },
      });
      missing.status(404);
    });
  },
);

// ── RV-9 — the workspace review policy (review v2 C4) ────────────────────────

interface ReviewPolicy {
  reminders: boolean;
  stale_dismiss_days: number | null;
}

/**
 * RV-9 — the review policy: whether Kortix reminds people of waiting changes,
 * and after how many idle days it dismisses one. Anyone who reads the
 * workspace's changes reads it; only a person with `project.gitops.merge`
 * changes it, and never through a project-bound key.
 */
flow(
  'RV-9',
  {
    domain: 'review',
    routes: [
      'GET /v1/workspaces/:projectId/review-policy',
      'PATCH /v1/workspaces/:projectId/review-policy',
      'GET /v1/projects/:projectId/review-policy',
      'PATCH /v1/projects/:projectId/review-policy',
      'POST /v1/workspaces/:projectId/cli-token',
      'POST /v1/accounts/tokens',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project();
    // Reads the workspace's changes (project.gitops.read), holds no project.gitops.merge.
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const params = { projectId: project.id };
    const path = '/v1/workspaces/:projectId/review-policy';
    const legacy = '/v1/projects/:projectId/review-policy';
    const owner = ctx.client.as(ctx.P.OWNER);
    const read = async (): Promise<ReviewPolicy> =>
      (await owner.get(path, { params })).status(200).json<{ review_policy: ReviewPolicy }>().review_policy;
    const expectPolicy = async (label: string, expected: ReviewPolicy) => {
      const actual = await read();
      check(label, canonical(actual) === canonical(expected), expected, actual);
    };

    await ctx.step('OWNER reads the policy of a new workspace → 200 {review_policy: {reminders: true, stale_dismiss_days: 7}}, the defaults', async () => {
      (await owner.get(path, { params }))
        .status(200)
        .body()
        .has('$.review_policy', { reminders: true, stale_dismiss_days: 7 });
    });

    await ctx.step('OWNER turns reminders off and sets stale_dismiss_days 14 → 200 with both; GET reads them back', async () => {
      (await owner.patch(path, { reminders: false, stale_dismiss_days: 14 }, { params }))
        .status(200)
        .body()
        .has('$.review_policy', { reminders: false, stale_dismiss_days: 14 });
      await expectPolicy('policy after the write', { reminders: false, stale_dismiss_days: 14 });
    });

    await ctx.step('through the legacy /v1/projects alias: PATCH {stale_dismiss_days: null} → 200, reminders stays false; GET on the alias reads {reminders: false, stale_dismiss_days: null}', async () => {
      (await owner.patch(legacy, { stale_dismiss_days: null }, { params }))
        .status(200)
        .body()
        .has('$.review_policy', { reminders: false, stale_dismiss_days: null });
      (await owner.get(legacy, { params }))
        .status(200)
        .body()
        .has('$.review_policy', { reminders: false, stale_dismiss_days: null });
    });

    await ctx.step('a body the policy refuses → 400 REVIEW_POLICY_INVALID each: {}, stale_dismiss_days 0, 366 and 1.5, reminders "yes", an unknown key; the policy is unchanged', async () => {
      for (const body of [
        {},
        { stale_dismiss_days: 0 },
        { stale_dismiss_days: 366 },
        { stale_dismiss_days: 1.5 },
        { reminders: 'yes' },
        { auto_merge: true },
      ]) {
        const r = await owner.patch(path, body, { params });
        r.status(400).body().has('$.code', 'REVIEW_POLICY_INVALID').exists('$.error');
      }
      await expectPolicy('policy after refused writes', { reminders: false, stale_dismiss_days: null });
    });

    await ctx.step('a member without project.gitops.merge reads the policy → 200, and PATCH → 403 action project.gitops.merge; the policy is unchanged', async () => {
      const as = ctx.client.as(member);
      (await as.get(path, { params }))
        .status(200)
        .body()
        .has('$.review_policy', { reminders: false, stale_dismiss_days: null });
      (await as.patch(path, { reminders: true }, { params })).status(403).body().has('$.action', 'project.gitops.merge');
      await expectPolicy('policy after the member', { reminders: false, stale_dismiss_days: null });
    });

    await ctx.step("the owner's project-bound CLI key reads → 200 and PATCH → 403 agent_human_only_action; the owner's unscoped personal key PATCH {reminders: true, stale_dismiss_days: 30} → 200", async () => {
      const minted = await owner.post('/v1/workspaces/:projectId/cli-token', { name: ctx.fixtures.name('rv9-cli') }, { params });
      minted.status(201);
      const projectKey = minted.json<{ secret_key: string; token_id: string }>();
      ctx.track('token', projectKey.token_id);
      const bound = ctx.client.withBearer(projectKey.secret_key, 'PAT_PROJ');
      (await bound.get(path, { params })).status(200);
      assertDenial(await bound.patch(path, { reminders: true }, { params }), 'agent_human_only_action', 'project.gitops.merge');
      await expectPolicy('policy after the project-bound key', { reminders: false, stale_dismiss_days: null });

      const personal = await owner.post('/v1/accounts/tokens', { name: ctx.fixtures.name('rv9-pat') });
      personal.status(201);
      const personalKey = personal.json<{ secret_key: string; token_id: string }>();
      ctx.track('token', personalKey.token_id);
      (await ctx.client.withBearer(personalKey.secret_key, 'PAT').patch(path, { reminders: true, stale_dismiss_days: 30 }, { params }))
        .status(200)
        .body()
        .has('$.review_policy', { reminders: true, stale_dismiss_days: 30 });
      await expectPolicy('policy after the personal key', { reminders: true, stale_dismiss_days: 30 });
    });

    await ctx.step('NONMEMBER GET and PATCH → 403/404; ANON → 401; the policy is unchanged', async () => {
      const outsider = ctx.client.as(ctx.P.NONMEMBER);
      (await outsider.get(path, { params })).status([403, 404]);
      (await outsider.patch(path, { reminders: false }, { params })).status([403, 404]);
      const anon = ctx.client.as(ctx.P.ANON);
      (await anon.get(path, { params })).status(401);
      (await anon.patch(path, { reminders: false }, { params })).status(401);
      await expectPolicy('policy after outsiders', { reminders: true, stale_dismiss_days: 30 });
    });
  },
);

// ── RV-10 — a person's risk level and reply on a change request (C9, C5) ─────

interface ChangeReviewItem {
  risk: string;
  feedback: string | null;
  detail: {
    risk_head_sha?: string;
    risk_reasons?: Array<{ code: string }>;
    risk_override?: { level: string; by: string; note: string | null };
    computed_risk?: string | null;
    replies?: Array<{ mode: string; by: string | null }>;
    requested_changes: Array<{ text: string; by: string; anchors?: unknown[] }>;
  };
}

/**
 * RV-10 — on a real change request: `PATCH …/:crId/risk` sets a person's risk
 * level for the current head (raise always; lower only a change to content),
 * and `POST …/:crId/reply` sends one prompt to the change's origin session and
 * records it on the change. Both are a person's only. The local profile has no
 * sandbox, so the reply is read back where the API keeps it: the session's
 * prompt queue, the change's metadata and its Review item.
 */
flow(
  'RV-10',
  {
    domain: 'review',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'POST /v1/workspaces/:projectId/change-requests',
      'GET /v1/workspaces/:projectId/change-requests/:crId',
      'POST /v1/workspaces/:projectId/change-requests/:crId/close',
      'GET /v1/workspaces/:projectId/review/items/:reviewItemId',
      'PATCH /v1/workspaces/:projectId/change-requests/:crId/risk',
      'PATCH /v1/projects/:projectId/change-requests/:crId/risk',
      'POST /v1/workspaces/:projectId/change-requests/:crId/reply',
      'POST /v1/projects/:projectId/change-requests/:crId/reply',
      'GET /v1/workspaces/:projectId/sessions/:sessionId/prompts',
      'POST /v1/workspaces/:projectId/cli-token',
    ],
  },
  async (ctx) => {
    if (ctx.env.target !== 'local') return; // the branches are pushed straight to the bare repository
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { Client: PgClient } = await import('pg');
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    // Reads the workspace's changes, holds no project.gitops.merge, and may not open the owner's private session.
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const owner = ctx.client.as(ctx.P.OWNER);
    const ownerId = ctx.P.OWNER.userId!;
    const params = { projectId: project.id };
    // The agent session the notes change came from: the reply's target.
    const sessionId = await createDatabaseSession(ctx.env, { projectId: project.id, accountId: team.id, userId: ownerId, visibility: 'private' });
    ctx.track('session', sessionId, { projectId: project.id });
    const db = new PgClient({ connectionString: ctx.env.databaseUrl!, ssl: dbSsl(ctx.env.databaseUrl) });
    await db.connect();
    const work = mkdtempSync(join(tmpdir(), 'ke2e-rv10-'));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: work, stdio: 'pipe' }).toString().trim();
    const crPath = '/v1/workspaces/:projectId/change-requests';
    const riskPath = `${crPath}/:crId/risk`;
    const replyPath = `${crPath}/:crId/reply`;
    const legacyCrPath = '/v1/projects/:projectId/change-requests';
    type Change = { cr_id: string; number: number; head: string };
    const at = (cr: Change | string) => ({ ...params, crId: typeof cr === 'string' ? cr : cr.cr_id });
    const reviewItem = async (cr: Change): Promise<ChangeReviewItem> =>
      (await owner.get('/v1/workspaces/:projectId/review/items/:reviewItemId', { params: { ...params, reviewItemId: `cr:${cr.cr_id}` } }))
        .status(200)
        .json<{ review_item: ChangeReviewItem }>().review_item;
    const crMetadata = async (cr: Change) =>
      (await owner.get(`${crPath}/:crId`, { params: at(cr) })).status(200).json<{ change_request: { metadata: Record<string, any> } }>()
        .change_request.metadata;
    /** Push one commit with `files` on a new branch from main, and open a change request from it. */
    const openChange = async (branch: string, files: Record<string, string>, sessionIdOrNull: string | null): Promise<Change> => {
      git('fetch', '-q', 'origin');
      git('checkout', '-q', '-B', branch, 'origin/HEAD');
      for (const [file, content] of Object.entries(files)) writeFileSync(join(work, file), content);
      git('add', '-A');
      git('-c', 'user.name=KE2E', '-c', 'user.email=ke2e@kortix.invalid', 'commit', '-qm', `ke2e: ${branch}`);
      const head = git('rev-parse', 'HEAD');
      git('push', '-q', 'origin', branch);
      const r = await owner.post(
        crPath,
        { title: `ke2e ${branch}`, head_ref: branch, ...(sessionIdOrNull ? { session_id: sessionIdOrNull } : {}) },
        { params },
      );
      r.status(201).body().has('$.status', 'open').has('$.origin_session_id', sessionIdOrNull).has('$.head_commit_sha', head);
      const body = r.json<{ cr_id: string; number: number }>();
      return { cr_id: body.cr_id, number: body.number, head };
    };
    const projectKey = async () => {
      const minted = await owner.post('/v1/workspaces/:projectId/cli-token', { name: ctx.fixtures.name('rv10-cli') }, { params });
      minted.status(201);
      const key = minted.json<{ secret_key: string; token_id: string }>();
      ctx.track('token', key.token_id);
      return ctx.client.withBearer(key.secret_key, 'PAT_PROJ');
    };

    try {
      let notes: Change = { cr_id: '', number: 0, head: '' };
      let code: Change = { cr_id: '', number: 0, head: '' };
      await ctx.step('push notes.md and tool.ts on two branches; OWNER opens the notes change naming its agent session (session_id) and the code change with no session → 201 open each', async () => {
        const { rows } = await db.query('SELECT repo_url FROM kortix.projects WHERE project_id = $1', [project.id]);
        git('clone', '-q', String(rows[0]?.repo_url), '.');
        notes = await openChange('ke2e-rv10-notes', { 'notes.md': 'Release notes, first draft.\n' }, sessionId);
        code = await openChange('ke2e-rv10-code', { 'tool.ts': 'export const answer = 42;\n' }, null);
      });

      await ctx.step('reading each change in Review rates it for its head (polled up to 30 s): notes.md → risk low with no reasons; tool.ts → risk medium with reason runs_code', async () => {
        const rated = (cr: Change) =>
          waitFor(() => reviewItem(cr), {
            until: (item) => item.detail.risk_head_sha === cr.head,
            timeoutMs: 30_000,
            intervalMs: 500,
            description: `the risk rating of change #${cr.number}`,
          });
        const notesItem = await rated(notes);
        check('notes change risk', notesItem.risk === 'low' && (notesItem.detail.risk_reasons ?? []).length === 0, { risk: 'low', reasons: [] }, { risk: notesItem.risk, reasons: notesItem.detail.risk_reasons });
        const codeItem = await rated(code);
        const codes = (codeItem.detail.risk_reasons ?? []).map((reason) => reason.code);
        check('code change risk', codeItem.risk === 'medium' && JSON.stringify(codes) === '["runs_code"]', { risk: 'medium', reasons: ['runs_code'] }, { risk: codeItem.risk, reasons: codes });
      });

      const note = 'Read the wording before it merges.';
      await ctx.step('OWNER raises the notes change to high with a note → 200: review_item.risk high, detail.risk_override {level high, by OWNER, note}, detail.computed_risk low; Review and the change request read it back', async () => {
        (await owner.patch(riskPath, { level: 'high', note }, { params: at(notes) }))
          .status(200)
          .body()
          .has('$.review_item.review_item_id', `cr:${notes.cr_id}`)
          .has('$.review_item.risk', 'high')
          .has('$.review_item.detail.risk_override.level', 'high')
          .has('$.review_item.detail.risk_override.by', ownerId)
          .has('$.review_item.detail.risk_override.note', note)
          .has('$.review_item.detail.computed_risk', 'low');
        const item = await reviewItem(notes);
        check('Review reads the override', item.risk === 'high' && item.detail.risk_override?.level === 'high', 'high', item.risk);
        const override = (await crMetadata(notes)).risk_override;
        check(
          'metadata.risk_override',
          override?.level === 'high' && override?.by === ownerId && override?.head_sha === notes.head && override?.note === note,
          { level: 'high', by: ownerId, head_sha: notes.head, note },
          override,
        );
      });

      await ctx.step('through the legacy /v1/projects alias OWNER sets the notes change to low → 200 risk low: low is its computed level, so the content change may go back to it', async () => {
        (await owner.patch(`${legacyCrPath}/:crId/risk`, { level: 'low' }, { params: at(notes) }))
          .status(200)
          .body()
          .has('$.review_item.risk', 'low')
          .has('$.review_item.detail.risk_override.level', 'low')
          .has('$.review_item.detail.risk_override.note', null);
      });

      await ctx.step('lowering the code change (runs_code) to low → 409 CR_RISK_OVERRIDE_REFUSED, reason not_content, reasons [runs_code]; Review still reads medium with no override', async () => {
        (await owner.patch(riskPath, { level: 'low' }, { params: at(code) }))
          .status(409)
          .body()
          .has('$.code', 'CR_RISK_OVERRIDE_REFUSED')
          .has('$.reason', 'not_content')
          .has('$.reasons', ['runs_code']);
        const item = await reviewItem(code);
        check('code change unchanged', item.risk === 'medium' && item.detail.risk_override === undefined, 'medium, no override', item);
      });

      await ctx.step('a risk body it refuses → 400 CR_RISK_OVERRIDE_INVALID (level "severe", no level, a 501-character note); an unknown change → 404', async () => {
        for (const body of [{ level: 'severe' }, { note: 'no level' }, { level: 'high', note: 'n'.repeat(501) }]) {
          (await owner.patch(riskPath, body, { params: at(notes) })).status(400).body().has('$.code', 'CR_RISK_OVERRIDE_INVALID');
        }
        (await owner.patch(riskPath, { level: 'high' }, { params: at(RANDOM_UUID) })).status(404);
      });

      await ctx.step("who may set the risk: a member without project.gitops.merge → 403 action project.gitops.merge; the owner's project-bound CLI key → 403 agent_human_only_action; NONMEMBER → 403/404; ANON → 401; the notes change stays low", async () => {
        (await ctx.client.as(member).patch(riskPath, { level: 'high' }, { params: at(notes) })).status(403).body().has('$.action', 'project.gitops.merge');
        assertDenial(await (await projectKey()).patch(riskPath, { level: 'high' }, { params: at(notes) }), 'agent_human_only_action', 'project.gitops.merge');
        (await ctx.client.as(ctx.P.NONMEMBER).patch(riskPath, { level: 'high' }, { params: at(notes) })).status([403, 404]);
        (await ctx.client.as(ctx.P.ANON).patch(riskPath, { level: 'high' }, { params: at(notes) })).status(401);
        const item = await reviewItem(notes);
        check('notes change still low', item.risk === 'low', 'low', item.risk);
      });

      const askText = 'Why does notes.md call this a first draft?';
      const askId = `rv10-ask-${notes.cr_id.slice(0, 8)}`;
      let promptId = '';
      await ctx.step('OWNER asks the agent a question on the notes change → 200 {sent: true, session_id: the origin session, prompt_id, deduped: false}; the session queues one prompt by OWNER that names the change and carries the text', async () => {
        const r = await owner.post(replyPath, { mode: 'ask', text: askText, client_message_id: askId }, { params: at(notes) });
        r.status(200).body().has('$.sent', true).has('$.session_id', sessionId).has('$.deduped', false).exists('$.prompt_id');
        promptId = r.json<{ prompt_id: string }>().prompt_id;
        const queue = await owner.get('/v1/workspaces/:projectId/sessions/:sessionId/prompts', { params: { ...params, sessionId } });
        queue.status(200);
        const prompts = queue.json<{ prompts: Array<{ prompt_id: string; full_text: string; client_message_id: string; author_user_id?: string | null }> }>().prompts;
        const queued = prompts.find((p) => p.prompt_id === promptId);
        const header = `[Review] Reply on change request #${notes.number} ("ke2e ke2e-rv10-notes"), head ${notes.head.slice(0, 12)}.`;
        check(
          'the queued reply prompt',
          !!queued && queued.full_text.startsWith(header) && queued.full_text.endsWith(askText) && queued.client_message_id === askId && queued.author_user_id === ownerId,
          { prompt_id: promptId, starts: header, ends: askText, client_message_id: askId, author_user_id: ownerId },
          queued ?? prompts.map((p) => p.prompt_id),
        );
      });

      await ctx.step('Review lists one reply {mode ask, by OWNER}; the change records it with chars, head_sha and no anchors', async () => {
        const item = await reviewItem(notes);
        check('Review replies', JSON.stringify(item.detail.replies?.map((x) => [x.mode, x.by])) === JSON.stringify([['ask', ownerId]]), [['ask', ownerId]], item.detail.replies);
        const replies = (await crMetadata(notes)).replies as Array<Record<string, unknown>>;
        check(
          'metadata.replies',
          replies?.length === 1 && replies[0]!.mode === 'ask' && replies[0]!.by === ownerId && replies[0]!.chars === askText.length &&
            replies[0]!.head_sha === notes.head && JSON.stringify(replies[0]!.anchors) === '[]',
          { mode: 'ask', by: ownerId, chars: askText.length, head_sha: notes.head, anchors: [] },
          replies,
        );
      });

      await ctx.step('the same client_message_id again → 200 deduped: true with the same prompt_id; the change still records one reply', async () => {
        (await owner.post(replyPath, { mode: 'ask', text: askText, client_message_id: askId }, { params: at(notes) }))
          .status(200)
          .body()
          .has('$.deduped', true)
          .has('$.prompt_id', promptId)
          .has('$.session_id', sessionId);
        const replies = (await crMetadata(notes)).replies as unknown[];
        check('one reply after a retry', replies?.length === 1, 1, replies?.length);
      });

      const changesText = 'Drop "first draft" from the opening line.';
      const anchor = { path: 'notes.md', line: 1, note: 'This line.' };
      await ctx.step('through the legacy /v1/projects alias OWNER asks for changes with a note on notes.md line 1 → 200 deduped false; Review reads feedback = the text, a requested_changes entry {text, by OWNER, anchors}, and replies [ask, changes]', async () => {
        (await owner.post(`${legacyCrPath}/:crId/reply`, { mode: 'changes', text: changesText, anchors: [anchor] }, { params: at(notes) }))
          .status(200)
          .body()
          .has('$.sent', true)
          .has('$.session_id', sessionId)
          .has('$.deduped', false);
        const item = await reviewItem(notes);
        const last = item.detail.requested_changes.at(-1);
        check('feedback', item.feedback === changesText, changesText, item.feedback);
        check(
          'requested_changes entry',
          last?.text === changesText && last?.by === ownerId && canonical(last?.anchors) === canonical([anchor]),
          { text: changesText, by: ownerId, anchors: [anchor] },
          last,
        );
        check('Review replies', JSON.stringify(item.detail.replies?.map((x) => x.mode)) === '["ask","changes"]', ['ask', 'changes'], item.detail.replies);
      });

      await ctx.step('a reply body it refuses → 400 CR_REPLY_INVALID (mode "wizard", blank text, a 4001-character text, an anchor with no note, cell "B"); an unknown change → 404; the change still records 2 replies', async () => {
        for (const body of [
          { mode: 'wizard', text: 'hello' },
          { mode: 'ask', text: '   ' },
          { mode: 'ask', text: 'x'.repeat(4001) },
          { mode: 'ask', text: 'hello', anchors: [{ path: 'notes.md' }] },
          { mode: 'ask', text: 'hello', anchors: [{ path: 'notes.md', cell: 'B', note: 'n' }] },
        ]) {
          (await owner.post(replyPath, body, { params: at(notes) })).status(400).body().has('$.code', 'CR_REPLY_INVALID');
        }
        (await owner.post(replyPath, { mode: 'ask', text: 'hello' }, { params: at(RANDOM_UUID) })).status(404);
        const replies = (await crMetadata(notes)).replies as unknown[];
        check('2 replies after refusals', replies?.length === 2, 2, replies?.length);
      });

      await ctx.step('a change with no origin session → 409 CR_NO_SESSION; it records no reply', async () => {
        (await owner.post(replyPath, { mode: 'ask', text: 'Who wrote this?' }, { params: at(code) })).status(409).body().has('$.code', 'CR_NO_SESSION');
        const replies = (await crMetadata(code)).replies;
        check('no reply recorded', replies === undefined, undefined, replies);
      });

      await ctx.step("who may reply: a member who may not open the owner's private origin session → 404 (the change reads as missing); the owner's project-bound CLI key → 403 agent_human_only_action; NONMEMBER → 403/404; ANON → 401; the change still records 2 replies", async () => {
        (await ctx.client.as(member).post(replyPath, { mode: 'ask', text: 'hello' }, { params: at(notes) })).status(404);
        assertDenial(await (await projectKey()).post(replyPath, { mode: 'ask', text: 'hello' }, { params: at(notes) }), 'agent_human_only_action', 'project.gitops.read');
        (await ctx.client.as(ctx.P.NONMEMBER).post(replyPath, { mode: 'ask', text: 'hello' }, { params: at(notes) })).status([403, 404]);
        (await ctx.client.as(ctx.P.ANON).post(replyPath, { mode: 'ask', text: 'hello' }, { params: at(notes) })).status(401);
        const replies = (await crMetadata(notes)).replies as unknown[];
        check('2 replies after outsiders', replies?.length === 2, 2, replies?.length);
      });

      await ctx.step('OWNER closes the code change → 200; setting its risk → 409 CR_NOT_OPEN; asking for changes on it → 409 CR_NOT_OPEN', async () => {
        (await owner.post(`${crPath}/:crId/close`, {}, { params: at(code) })).status(200);
        (await owner.patch(riskPath, { level: 'high' }, { params: at(code) })).status(409).body().has('$.code', 'CR_NOT_OPEN').has('$.status', 'closed');
        (await owner.post(replyPath, { mode: 'changes', text: 'Revise it.' }, { params: at(code) })).status(409).body().has('$.code', 'CR_NOT_OPEN');
      });
    } finally {
      // The queued replies never reach a runtime in the local profile: remove them with the session.
      await db.query('DELETE FROM kortix.session_lifecycle_commands WHERE session_id = $1', [sessionId]).catch(() => undefined);
      rmSync(work, { recursive: true, force: true });
      await db.end();
    }
  },
);

// ── RV-11 — an artifact as a review output ──────────────────────────────────

interface OutputItem {
  review_item_id: string;
  status: string;
  risk: string;
  created_at: string;
  origin_session_title: string | null;
  metadata: { work: { revision: number; reviewer_id: string; files: Array<{ path: string; ref: string; artifact_id?: string }> } };
}

/**
 * RV-11 — a session submits an artifact it made. The artifact lives in Review
 * and not in Artifacts until a person keeps it. The person asks for changes,
 * the session sends version 2, and the person approves it.
 */
flow(
  'RV-11',
  {
    domain: 'review',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'GET /v1/workspaces/:projectId',
      'PATCH /v1/workspaces/:projectId/features',
      'POST /v1/workspaces/:projectId/cli-token',
      'GET /v1/workspaces/:projectId/artifacts',
      'POST /v1/workspaces/:projectId/artifacts',
      'GET /v1/workspaces/:projectId/artifacts/:artifactId',
      'PUT /v1/workspaces/:projectId/artifacts/:artifactId',
      'PATCH /v1/workspaces/:projectId/artifacts/:artifactId',
      'GET /v1/workspaces/:projectId/needs-you',
      'GET /v1/workspaces/:projectId/review/items/:reviewItemId',
      'POST /v1/workspaces/:projectId/review/items',
      'POST /v1/workspaces/:projectId/review/items/:reviewItemId/act',
    ],
  },
  async (ctx) => {
    const ARTIFACTS = '/v1/workspaces/:projectId/artifacts';
    const ARTIFACT = `${ARTIFACTS}/:artifactId`;
    const ITEMS = '/v1/workspaces/:projectId/review/items';
    const ITEM = `${ITEMS}/:reviewItemId`;
    const NEEDS_YOU = '/v1/workspaces/:projectId/needs-you';
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const owner = ctx.client.as(ctx.P.OWNER);
    const ownerId = ctx.P.OWNER.userId!;
    const params = { projectId: project.id };

    await ctx.step('a new workspace has review_outcome on; OWNER turns it off and on again', async () => {
      const read = async (on: boolean) => (await owner.get('/v1/workspaces/:projectId', { params })).status(200).body().has('$.experimental.review_outcome', on);
      await read(true);
      for (const enabled of [false, true]) {
        (await owner.patch('/v1/workspaces/:projectId/features', { feature: 'review_outcome', enabled }, { params })).status(200);
        await read(enabled);
      }
    });

    const probe = await owner.post(ARTIFACTS, { files: { 'index.md': { content: '# probe' } } }, { params });
    if (probe.statusCode === 403 || probe.statusCode === 503) {
      await ctx.step('no volume storage on this target: the publish is refused → 403 feature_disabled or 503 drive_storage_unavailable', async () => {
        probe.body().has('$.code', probe.statusCode === 403 ? 'feature_disabled' : 'drive_storage_unavailable');
      });
      return;
    }
    probe.status(201);

    const sessionId = await createDatabaseSession(ctx.env, { projectId: project.id, accountId: team.id, userId: ownerId, visibility: 'private', metadata: { name: 'Launch page' } });
    ctx.track('session', sessionId, { projectId: project.id });
    const minted = (await owner.post('/v1/workspaces/:projectId/cli-token', { name: ctx.fixtures.name('rv11') }, { params })).status(201).json<{ token_id: string; secret_key: string }>();
    ctx.track('token', minted.token_id);
    await bindDatabaseSessionCredential(ctx.env, { tokenId: minted.token_id, commandId: crypto.randomUUID(), sessionId, accountId: team.id, projectId: project.id });
    const agent = ctx.client.withBearer(minted.secret_key, 'PAT_PROJ');

    const page = (text: string) => ({ files: { 'index.html': { content: `<!doctype html><title>Launch page</title><p>${text}</p>` } } });
    const listed = async (query?: Record<string, string>) =>
      (await owner.get(ARTIFACTS, { params, query })).status(200).json<{ artifacts: Array<{ artifact_id: string; purpose: string | null; created_by_session_title: string | null }> }>().artifacts;
    const waiting = async (session: string) =>
      (await owner.get(NEEDS_YOU, { params, query: { session } })).status(200).json<{ total: number; items: Array<Record<string, unknown>> }>();
    const read = async (id: string) => (await owner.get(ITEM, { params: { ...params, reviewItemId: id } })).status(200).json<{ review_item: OutputItem }>().review_item;
    const act = (id: string, body: Record<string, unknown>, as = owner) => as.post(`${ITEM}/act`, body, { params: { ...params, reviewItemId: id } });
    const submit = (artifactId: string, more: Record<string, unknown> = {}) =>
      agent.post(
        ITEMS,
        { kind: 'output', title: 'Launch page', summary: 'The page for the launch', session_id: sessionId, work: { key: crypto.randomUUID(), next: 'Publish the page', files: [{ artifact_id: artifactId }], ...more } },
        { params },
      );

    const queued = async () => {
      const { Client: PgClient } = await import('pg');
      const db = new PgClient({ connectionString: ctx.env.databaseUrl!, ssl: dbSsl(ctx.env.databaseUrl) });
      await db.connect();
      try {
        const { rows } = await db.query<{ text: string }>(
          "SELECT payload ->> 'text' AS text FROM kortix.session_lifecycle_commands WHERE session_id = $1 AND payload ->> 'text' LIKE '[Review]%' ORDER BY created_at",
          [sessionId],
        );
        return rows.map((row) => row.text);
      } finally {
        await db.end();
      }
    };

    let artifactId = '';
    let itemId = '';
    let first: OutputItem;
    await ctx.step('the session publishes a page and submits it by artifact id → 201 risk none, version 1, the file pinned as <folder>/index.html, reviewer the session owner', async () => {
      artifactId = (await agent.post(ARTIFACTS, page('First'), { params })).status(201).json<{ artifact_id: string }>().artifact_id;
      const r = (await submit(artifactId)).status(201);
      first = r.json<OutputItem>();
      itemId = first.review_item_id;
      const [file] = first.metadata.work.files;
      check('the pinned file', first.risk === 'none' && first.metadata.work.revision === 1 && first.metadata.work.reviewer_id === ownerId && file?.artifact_id === artifactId && /^[^/]+\/index\.html$/.test(file.path) && !!file.ref, { risk: 'none', revision: 1, artifact_id: artifactId }, first);
    });

    await ctx.step('an artifact the session never submits stays in GET /artifacts with the title of its session; one a person made → null', async () => {
      const other = (await agent.post(ARTIFACTS, page('Not submitted'), { params })).status(201).json<{ artifact_id: string }>().artifact_id;
      const rows = await listed();
      const row = rows.find((a) => a.artifact_id === other);
      check('listed with its session title', row?.purpose === null && row.created_by_session_title === 'Launch page', 'Launch page', row);
      check('a person made the others', rows.filter((a) => a.artifact_id !== other).every((a) => a.created_by_session_title === null), null, rows);
    });

    await ctx.step('GET /artifacts leaves it out; ?session_id lists it with purpose review; GET by id reads purpose review', async () => {
      check('not listed', !(await listed()).some((a) => a.artifact_id === artifactId), 'absent', artifactId);
      check('listed for its session', (await listed({ session_id: sessionId })).find((a) => a.artifact_id === artifactId)?.purpose === 'review', 'review', await listed({ session_id: sessionId }));
      (await owner.get(ARTIFACT, { params: { ...params, artifactId } })).status(200).body().has('$.purpose', 'review');
    });

    await ctx.step('GET /needs-you?session=<the session> lists the output with its kind, risk, reviewer and session; another session → 0; a value that is no id → 400 needs_you_invalid', async () => {
      const mine = await waiting(sessionId);
      const item = mine.items.find((i) => i.id === `review:${itemId}`);
      check('the waiting output', mine.total === 1 && item?.review_kind === 'output' && item.risk === 'none' && item.reviewer_id === ownerId && item.surface_session_id === sessionId, { total: 1, review_kind: 'output', risk: 'none', reviewer_id: ownerId }, mine);
      check('another session', (await waiting(RANDOM_UUID)).total === 0, 0, await waiting(RANDOM_UUID));
      (await owner.get(NEEDS_YOU, { params, query: { session: 'mine' } })).status(400).body().has('$.code', 'needs_you_invalid');
    });

    await ctx.step('a member who may not open the private session reads neither the output nor the artifact, and cannot decide → 404 each; ANON → 401', async () => {
      const other = ctx.client.as(member);
      (await other.get(ITEM, { params: { ...params, reviewItemId: itemId } })).status(404);
      (await other.get(ARTIFACT, { params: { ...params, artifactId } })).status(404);
      (await act(itemId, { key: 'member', revision: 1, verdict: 'approve' }, other)).status([403, 404]);
      (await ctx.client.as(ctx.P.ANON).get(ITEM, { params: { ...params, reviewItemId: itemId } })).status(401);
    });

    await ctx.step('OWNER asks for changes → 200 waiting; the session gets one message that opens with the plain sentence; Needs you → 0', async () => {
      (await act(itemId, { key: 'changes', revision: 1, verdict: 'changes', feedback: 'Shorter title', anchor: { path: first.metadata.work.files[0]!.path } })).status(200).body().has('$.status', 'waiting');
      const messages = await queued();
      check('the message', messages.length === 1 && messages[0]!.startsWith('[Review] Changes requested on Launch page (version 1): Shorter title'), 'one message', messages);
      check('nothing waits', (await waiting(sessionId)).total === 0, 0, await waiting(sessionId));
    });

    await ctx.step('the session edits the page and submits version 2 → the same item, the same path at another version, a new age, back in Needs you', async () => {
      (await agent.put(ARTIFACT, page('Second'), { params: { ...params, artifactId } })).status(200);
      const second = (await submit(artifactId, { review_item_id: itemId, expected_revision: 1 })).status([200, 201]).json<OutputItem>();
      const [before] = first.metadata.work.files;
      const [after] = second.metadata.work.files;
      check('version 2', second.review_item_id === itemId && second.metadata.work.revision === 2 && after!.path === before!.path && after!.ref !== before!.ref && second.created_at > first.created_at, { revision: 2, path: before!.path }, second);
      check('back in Needs you', (await waiting(sessionId)).total === 1, 1, await waiting(sessionId));
    });

    await ctx.step('with review_outcome off OWNER still approves version 2 → 200 approved; a new submission → 403 feature_disabled; the artifact lists again while it is off', async () => {
      (await owner.patch('/v1/workspaces/:projectId/features', { feature: 'review_outcome', enabled: false }, { params })).status(200);
      (await act(itemId, { key: 'approve', revision: 2, verdict: 'approve' })).status(200).body().has('$.status', 'approved');
      check('read back', (await read(itemId)).status === 'approved', 'approved', await read(itemId));
      (await submit(artifactId)).status(403).body().has('$.code', 'feature_disabled');
      check('listed with the flag off', (await listed()).some((a) => a.artifact_id === artifactId), 'listed', artifactId);
      (await owner.patch('/v1/workspaces/:projectId/features', { feature: 'review_outcome', enabled: true }, { params })).status(200);
      check('hidden with the flag on', !(await listed()).some((a) => a.artifact_id === artifactId), 'absent', artifactId);
    });

    await ctx.step('PATCH {purpose: "review"} → 400; {purpose: null} keeps it in Artifacts → 200 and it lists again', async () => {
      const at = { params: { ...params, artifactId } };
      (await owner.patch(ARTIFACT, { purpose: 'review' }, at)).status(400);
      (await owner.patch(ARTIFACT, { purpose: null }, at)).status(200).body().has('$.purpose', null);
      check('listed again', (await listed()).some((a) => a.artifact_id === artifactId && a.purpose === null), 'listed', await listed());
    });
  },
);

// ── RV-12 — snooze ──────────────────────────────────────────────────────────
/**
 * RV-12 — a person puts a review item off for later: it leaves their Needs you
 * list and its count, waits instead, and comes back when they say so.
 */
flow(
  'RV-12',
  {
    domain: 'review',
    routes: [
      'POST /v1/workspaces/:projectId/review/items',
      'PUT /v1/workspaces/:projectId/review/items/:reviewItemId/snooze',
      'DELETE /v1/workspaces/:projectId/review/items/:reviewItemId/snooze',
      'POST /v1/workspaces/:projectId/review/items/:reviewItemId/act',
      'GET /v1/workspaces/:projectId/review/summary',
      'GET /v1/workspaces/:projectId/review/items',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.project({ name: ctx.fixtures.name('rv12') });
    const owner = ctx.client.as(ctx.P.OWNER);
    const SNOOZE = '/v1/workspaces/:projectId/review/items/:reviewItemId/snooze';
    const counts = async () => {
      const r = await owner.get('/v1/workspaces/:projectId/review/summary', { params: { projectId: p.id } });
      r.status(200);
      const body = r.json<{ needs_you_total: number; segment_totals: Record<string, number> }>();
      return `${body.needs_you_total}/${body.segment_totals.waiting}`;
    };
    let params = { projectId: p.id, reviewItemId: '' };
    await ctx.step('OWNER submits a decision → 201, one item needs them', async () => {
      const r = await owner.post('/v1/workspaces/:projectId/review/items', { kind: 'decision', title: ctx.fixtures.name('rv12') }, { params: { projectId: p.id } });
      r.status(201);
      params = { projectId: p.id, reviewItemId: r.json<{ review_item_id: string }>().review_item_id };
      const now = await counts();
      check('needs you / waiting', now === '1/0', '1/0', now);
    });
    await ctx.step('a past time, a time over a year ahead and no time → 400; nothing moves', async () => {
      for (const body of [{ until: '2020-01-01T00:00:00Z' }, { until: '2999-01-01T00:00:00Z' }, {}]) {
        (await owner.put(SNOOZE, body, { params })).status(400);
      }
      const now = await counts();
      check('needs you / waiting', now === '1/0', '1/0', now);
    });
    await ctx.step('snoozed for an hour → 200 waiting with its end; the list and the count follow', async () => {
      const until = new Date(Date.now() + 3_600_000).toISOString();
      const r = await owner.put(SNOOZE, { until }, { params });
      r.status(200).body().has('$.status', 'waiting').has('$.snooze.until', until);
      const now = await counts();
      check('needs you / waiting', now === '0/1', '0/1', now);
      const list = await owner.get('/v1/workspaces/:projectId/review/items', { params: { projectId: p.id }, query: { segment: 'needs_you' } });
      list.status(200);
      const rows = list.json<{ review_items: ReviewRow[] }>().review_items;
      check('left the list', rows.length === 0, 0, rows.length);
    });
    await ctx.step('brought back → 200 needs_you with no snooze', async () => {
      const r = await owner.del(SNOOZE, { params });
      r.status(200).body().has('$.status', 'needs_you');
      const now = await counts();
      check('needs you / waiting', now === '1/0', '1/0', now);
    });
    await ctx.step('snoozed with no end it can still be answered → 200; an answered item cannot be snoozed → 409', async () => {
      (await owner.put(SNOOZE, { until: null }, { params })).status(200).body().has('$.status', 'waiting');
      (await owner.post('/v1/workspaces/:projectId/review/items/:reviewItemId/act', { verdict: 'answer', feedback: 'Fern' }, { params })).status(200);
      (await owner.put(SNOOZE, { until: null }, { params })).status(409);
    });
    await ctx.step('an unknown item → 404; NONMEMBER → 403/404; ANON → 401', async () => {
      (await owner.put(SNOOZE, { until: null }, { params: { projectId: p.id, reviewItemId: RANDOM_UUID } })).status(404);
      (await ctx.client.as(ctx.P.NONMEMBER).put(SNOOZE, { until: null }, { params })).status([403, 404]);
      (await ctx.client.as(ctx.P.ANON).put(SNOOZE, { until: null }, { params })).status(401);
    });
  },
);
