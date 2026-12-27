/**
 * The workspace event log over HTTP and the real CLI. Spec: tests/spec/end-to-end.md § 38.
 * Source of truth: apps/api/src/projects/routes/events.ts, apps/api/src/events/log.ts.
 * The append, the router and the producers are proved in
 * apps/api/src/events/integration-event-log.test.ts; this flow pins the contract.
 */
import { flow } from '../core/flow';
import { AgentPrincipalsWorld, manifest } from '../fixtures/agent-principals';
import { CliSandbox } from '../fixtures/cli';

const EVENTS = '/v1/workspaces/:projectId/events';
const ONE = '/v1/workspaces/:projectId/events/:eventId';
const TYPES = '/v1/workspaces/:projectId/events/types';

type Emitted = { id: string; position: number; type: string; depth: number; deduped: boolean; handlers: number };
type Detail = { event: Event; handled: string; handlers: Array<{ trigger: string; source: string; status: string }> };
type Event = { id: string; position: number; cursor: string; type: string; source: string; subject: string | null; actor: { type: string } | null; data: Record<string, unknown> };

flow(
  'EVT-1',
  {
    domain: 'triggers',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      `GET ${EVENTS}`,
      `POST ${EVENTS}`,
      `GET ${ONE}`,
      `GET ${TYPES}`,
      'GET /v1/workspaces/:projectId/events/stream',
      'POST /v1/workspaces/:projectId/triggers/runtime',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const sandbox = new CliSandbox('evt1');
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { projectId: project.id };
    try {
      await world.writeManifest(manifest('runtime-triggers'), 'ke2e: events agent');
      const session = await world.mintAgentSession({ agent: 'kortix', launcher: ctx.P.OWNER });
      let first: Emitted | undefined;

      await ctx.step('a custom event is recorded once; its own id makes a retry a no-op', async () => {
        const body = { type: 'deal.stage.changed', subject: 'deal-7', data: { stage: 'won' }, id: 'crm-1' };
        const created = (await owner.post(EVENTS, body, { params })).status(201).json<{ events: Emitted[] }>().events;
        first = created[0];
        if (!first || first.deduped || first.position < 1) throw new Error(`emit wrong: ${JSON.stringify(created)}`);
        const again = (await owner.post(EVENTS, body, { params })).status(201).json<{ events: Emitted[] }>().events[0];
        if (!again?.deduped || again.id !== first.id || again.position !== first.position) throw new Error(`retry not deduped: ${JSON.stringify(again)}`);
      });

      await ctx.step('a reserved or malformed type is refused with 400 invalid_event', async () => {
        (await owner.post(EVENTS, { type: 'email.message.received' }, { params })).status(400).body().has('$.code', 'invalid_event');
        (await owner.post(EVENTS, { type: 'NoDots' }, { params })).status(400);
      });

      await ctx.step('the log lists it by type glob; a page before its cursor holds older events only; a malformed cursor is 400', async () => {
        const page = (await owner.get(`${EVENTS}?type=deal.*`, { params })).status(200).json<{ events: Event[]; head_cursor: string }>();
        const listed = page.events.find((e) => e.id === first!.id);
        if (!listed || !listed.source.startsWith('person:') || listed.actor?.type !== 'person' || !/^\d+\.\d+$/.test(page.head_cursor) || !/^\d+\.\d+$/.test(listed.cursor)) {
          throw new Error(`list wrong: ${JSON.stringify(page).slice(0, 600)}`);
        }
        const older = (await owner.get(`${EVENTS}?before=${listed.cursor}`, { params })).status(200).json<{ events: Event[] }>().events;
        if (older.some((e) => e.id === first!.id)) throw new Error('a page before the cursor holds the event itself');
        (await owner.get(`${EVENTS}?after=12`, { params })).status(400);
      });

      await ctx.step('one event reads with its causes, effects and handled state; no handler names it: ignored; an unknown id is 404', async () => {
        (await owner.get(ONE, { params: { ...params, eventId: first!.id } })).status(200)
          .body().has('$.event.id', first!.id).has('$.causes.length', 0).has('$.effects.length', 0)
          .has('$.handled', 'ignored').has('$.handlers.length', 0);
        (await owner.get(ONE, { params: { ...params, eventId: crypto.randomUUID() } })).status(404);
      });

      await ctx.step('the types list counts it', async () => {
        const types = (await owner.get(TYPES, { params })).status(200).json<{ types: Array<{ type: string; count: number }> }>().types;
        if (!types.some((t) => t.type === 'deal.stage.changed' && t.count >= 1)) throw new Error(`types: ${JSON.stringify(types)}`);
      });

      let handlerSlug = '';
      await ctx.step('an agent session wires its own handler: a runtime trigger on the log', async () => {
        const agent = ctx.client.as({ ...ctx.P.OWNER, label: 'EVT1_AGENT_SESSION', auth: { mode: 'bearer', token: session.secret } });
        const created = (await agent.post('/v1/workspaces/:projectId/triggers/runtime', {
          prompt: 'A deal moved: {{ event.data.stage }}', source: { type: 'log', event: 'deal.*' }, target: { session_id: session.sessionId },
        }, { params })).status(201).json<{ id: string; source: { type: string; events?: string[] } }>();
        if (created.source.type !== 'log' || created.source.events?.[0] !== 'deal.*') throw new Error(`runtime trigger source: ${JSON.stringify(created.source)}`);
        handlerSlug = created.id;
      });

      await ctx.step('the real CLI emits as the session and reads the log back', async () => {
        const env = { KORTIX_TOKEN: session.secret, KORTIX_API_URL: ctx.env.apiUrl, KORTIX_PROJECT_ID: project.id, KORTIX_SESSION_ID: session.sessionId };
        const emitted = await sandbox.run(['events', 'emit', 'deal.stage.changed', '--subject', 'deal-8', '--data', '{"stage":"lost"}', '--json'], { env });
        if (emitted.exitCode !== 0) throw new Error(`emit exit ${emitted.exitCode}: ${emitted.all.slice(0, 600)}`);
        const event = JSON.parse(emitted.stdout) as Emitted;
        // The handler the session wired hears it: one run, queued in the same transaction as the event.
        if (event.handlers !== 1) throw new Error(`the deal.* handler did not get a run: ${emitted.stdout.slice(0, 400)}`);
        const detail = (await owner.get(ONE, { params: { ...params, eventId: event.id } })).status(200).json<Detail>();
        if (detail.handled === 'ignored' || detail.handlers[0]?.trigger !== handlerSlug || detail.handlers[0]?.source !== 'log') {
          throw new Error(`handled state: ${JSON.stringify({ handled: detail.handled, handlers: detail.handlers })}`);
        }
        const listed = await sandbox.run(['events', 'ls', '--type', 'deal.*', '--json'], { env });
        if (listed.exitCode !== 0) throw new Error(`ls exit ${listed.exitCode}: ${listed.all.slice(0, 600)}`);
        const row = (JSON.parse(listed.stdout) as { events: Event[] }).events.find((e) => e.id === event.id);
        if (row?.source !== `session:${session.sessionId}` || row.subject !== 'deal-8') throw new Error(`ls row: ${JSON.stringify(row)}`);
        const shown = await sandbox.run(['events', 'show', event.id, '--json'], { env });
        if (shown.exitCode !== 0 || (JSON.parse(shown.stdout) as { event: Event }).event.id !== event.id) throw new Error(`show: ${shown.all.slice(0, 600)}`);
      });

      await ctx.step("a claim holds the handler: the session's own claim keeps its own wake-up; a teammate's claim holds it, a release frees it", async () => {
        const env = { KORTIX_TOKEN: session.secret, KORTIX_API_URL: ctx.env.apiUrl, KORTIX_PROJECT_ID: project.id, KORTIX_SESSION_ID: session.sessionId };
        // The session claims deal-9 and waits on it: its own wake-up is not a second run of the work.
        const own = await sandbox.run(['events', 'claim', 'deal-9', '--for', '2h', '--note', 'negotiating'], { env });
        if (own.exitCode !== 0 || !own.stdout.includes('Claimed')) throw new Error(`claim: ${own.all.slice(0, 400)}`);
        const woken = (await owner.post(EVENTS, { type: 'deal.stage.changed', subject: 'deal-9', data: { stage: 'call' } }, { params })).status(201).json<{ events: Emitted[] }>().events[0]!;
        if (woken.handlers !== 1) throw new Error(`the claimer's own wake-up queued ${woken.handlers} runs`);
        // A teammate (the owner, as a person) claims it: the session's handler holds off.
        (await owner.post(EVENTS, { type: 'work.claimed', subject: 'deal-9', data: { ttl_seconds: 7200, note: 'negotiating' } }, { params })).status(201);
        const held = (await owner.post(EVENTS, { type: 'deal.stage.changed', subject: 'deal-9', data: { stage: 'proposal' } }, { params })).status(201).json<{ events: Emitted[] }>().events[0]!;
        if (held.handlers !== 0) throw new Error(`a claimed subject still queued ${held.handlers} runs`);
        const detail = (await owner.get(ONE, { params: { ...params, eventId: held.id } })).status(200).json<Detail & { handlers: Array<{ reason: string | null }> }>();
        if (detail.handled !== 'skipped' || !detail.handlers[0]?.reason?.includes('deal-9 is claimed')) throw new Error(`held: ${JSON.stringify(detail.handlers)}`);
        (await owner.post(EVENTS, { type: 'work.released', subject: 'deal-9' }, { params })).status(201);
        const freed = (await owner.post(EVENTS, { type: 'deal.stage.changed', subject: 'deal-9', data: { stage: 'won' } }, { params })).status(201).json<{ events: Emitted[] }>().events[0]!;
        if (freed.handlers !== 1) throw new Error(`after release: ${freed.handlers} runs`);
      });

      await ctx.step('the live tail streams an event emitted after it opened', async () => {
        const auth = ctx.P.OWNER.auth;
        if (auth.mode !== 'bearer') throw new Error('the owner has no bearer token');
        await auth.ensureFresh?.();
        const controller = new AbortController();
        const response = await fetch(`${ctx.env.apiUrl}/workspaces/${project.id}/events/stream?type=tail.check.*`, {
          headers: { authorization: `Bearer ${auth.token}` },
          signal: controller.signal,
        });
        if (response.status !== 200 || !response.headers.get('content-type')?.includes('text/event-stream')) {
          throw new Error(`stream answered ${response.status} ${response.headers.get('content-type')}: ${(await response.text()).slice(0, 300)}`);
        }
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        const emitted = (await owner.post(EVENTS, { type: 'tail.check.sent', data: { n: 1 } }, { params })).status(201)
          .json<{ events: Emitted[] }>().events[0]!;
        let text = '';
        const deadline = Date.now() + 15_000;
        try {
          while (!text.includes(emitted.id) && Date.now() < deadline) {
            const chunk = await Promise.race([
              reader.read(),
              new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), deadline - Date.now())),
            ]);
            if (chunk.done) break;
            text += decoder.decode(chunk.value, { stream: true });
          }
        } finally {
          controller.abort();
        }
        if (!/id: \d+\.\d+\n/.test(text) || !text.includes(emitted.id)) throw new Error(`the tail did not deliver the event: ${text.slice(0, 400)}`);
      });

      await ctx.step('one person holds at most 8 open tails: the 9th answers 429 too_many_tails, and a closed tail frees its slot', async () => {
        const auth = ctx.P.OWNER.auth;
        if (auth.mode !== 'bearer') throw new Error('the owner has no bearer token');
        await auth.ensureFresh?.();
        const open = async () => {
          const controller = new AbortController();
          const response = await fetch(`${ctx.env.apiUrl}/workspaces/${project.id}/events/stream`, { headers: { authorization: `Bearer ${auth.token}` }, signal: controller.signal });
          return { response, close: () => controller.abort() };
        };
        const tails: Array<Awaited<ReturnType<typeof open>>> = [];
        try {
          for (let i = 0; i < 8; i++) {
            const tail = await open();
            tails.push(tail);
            if (tail.response.status !== 200) throw new Error(`tail ${i + 1} answered ${tail.response.status}`);
          }
          const ninth = await open();
          tails.push(ninth);
          const body = ninth.response.status === 429 ? await ninth.response.json() as { code?: string } : null;
          if (body?.code !== 'too_many_tails') throw new Error(`the 9th tail answered ${ninth.response.status} ${JSON.stringify(body)}`);
          tails.shift()!.close();
          let again = 0;
          for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
            const tail = await open();
            tails.push(tail);
            again = tail.response.status;
            if (again === 200) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          if (again !== 200) throw new Error(`a tail after one closed answered ${again}`);
        } finally {
          for (const tail of tails) tail.close();
        }
      });

      await ctx.step('ANON → 401', async () => {
        (await ctx.client.as(ctx.P.ANON).get(EVENTS, { params })).status(401);
      });
    } finally {
      await world.close();
    }
  },
);

flow(
  'EVT-2',
  {
    domain: 'triggers',
    requires: ['database'],
    timeoutMs: 120_000,
    routes: [
      'GET /v1/workspaces/:projectId/events/catalog',
      'POST /v1/workspaces/:projectId/apps/:appId/connector-events',
      'GET /v1/workspaces/:projectId/apps/:appId/connector-subscriptions',
      'GET /v1/workspaces/:projectId/apps/:appId/connector-account',
    ],
  },
  async (ctx) => {
    const project = await ctx.fixtures.project({ managedGit: true });
    const owner = ctx.client.as(ctx.P.OWNER);
    const anon = ctx.client.as(ctx.P.ANON);
    const params = { projectId: project.id };
    const appSlug = ctx.fixtures.name('crm').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40).replace(/-+$/, '');
    const CATALOG = '/v1/workspaces/:projectId/events/catalog';
    const APP_ROUTE = (route: string) => `/v1/workspaces/:projectId/apps/:appId/${route}`;
    let appId = '';
    let token = '';
    const asApp = (bearer: string | null = token): { headers: Record<string, string> } => ({ headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });

    await ctx.step("the catalog lists Kortix's own event types first, each with a title; ANON gets 401", async () => {
      const sources = (await owner.get(CATALOG, { params })).status(200).json<{ sources: Array<{ kind: string; connector: string | null; events: Array<{ type: string; title: string }> }> }>().sources;
      const kortix = sources[0];
      if (kortix?.kind !== 'kortix' || kortix.connector !== null || !kortix.events.some((event) => event.type === 'change_request.merged' && event.title)) {
        throw new Error(`catalog: ${JSON.stringify(sources).slice(0, 400)}`);
      }
      (await anon.get(CATALOG, { params })).status(401);
    });

    await ctx.step('an App and a provider: app connector bound to it; the App holds its event token', async () => {
      const created = await owner.post('/v1/workspaces/:projectId/apps', { slug: appSlug, name: 'crm' }, { params });
      created.status(201);
      appId = created.json<{ app_id: string }>().app_id;
      (await owner.post('/v1/connectors/projects/:workspaceId/connectors', { slug: 'crm', name: 'CRM', provider: 'app', app: appSlug }, { params: { workspaceId: project.id } })).status([200, 201]);
      token = (await owner.get(APP_ROUTE('events/credentials'), { params: { ...params, appId } })).status(200).json<{ token: string }>().token;
    });

    await ctx.step('each App connector route refuses a missing or wrong token: 401 app_token_invalid', async () => {
      const p = { params: { ...params, appId } };
      (await anon.post(APP_ROUTE('connector-events'), { type: 'item.created' }, { ...p, ...asApp(null) })).status(401).body().has('$.code', 'app_token_invalid');
      (await anon.get(APP_ROUTE('connector-subscriptions'), { ...p, ...asApp('0'.repeat(64)) })).status(401).body().has('$.code', 'app_token_invalid');
      (await anon.get(APP_ROUTE('connector-account'), { ...p, ...asApp(null) })).status(401);
    });

    await ctx.step('the App learns no trigger listens yet; a type its manifest does not declare is refused with 400 and the fix', async () => {
      const p = { params: { ...params, appId } };
      const listened = (await anon.get(APP_ROUTE('connector-subscriptions'), { ...p, ...asApp() })).status(200).json<{ connectors: Array<{ connector: string; types: string[] }> }>();
      if (JSON.stringify(listened.connectors) !== JSON.stringify([{ connector: 'crm', types: [] }])) throw new Error(`subscriptions: ${JSON.stringify(listened)}`);
      (await anon.post(APP_ROUTE('connector-events'), { type: 'item.created', data: { name: 'x' } }, { ...p, ...asApp() }))
        .status(400).body().has('$.code', 'connector_event_refused');
      (await anon.post(APP_ROUTE('connector-events'), { events: [] }, { ...p, ...asApp() })).status(400);
      (await anon.post(APP_ROUTE('connector-events'), { type: 'item.created', connector: 'billing' }, { ...p, ...asApp() }))
        .status(400).body().has('$.code', 'connector_event_refused');
    });

    await ctx.step('the polling account route names the connector it serves; another connector is refused', async () => {
      const p = { params: { ...params, appId } };
      const account = await anon.get(APP_ROUTE('connector-account'), { ...p, ...asApp() });
      if (account.statusCode === 200) {
        const body = account.json<{ connector: string; label: string }>();
        if (body.connector !== 'crm' || !body.label) throw new Error(`account: ${account.text()}`);
      } else {
        account.status(404);
      }
      (await anon.get(APP_ROUTE('connector-account'), { ...p, ...asApp(), query: { connector: 'billing' } })).status(400);
    });
  },
);
