/**
 * What My Kortix remembers about the caller:
 * `/v1/projects/:projectId/memory/me/agent/:agent[/pages/:name]`. `:agent` is
 * `mykortix` (its old slug `meta` too); any other agent is 404.
 *
 * Every route reads and writes the caller's own `/Users/<person>/Memory/mykortix`
 * folder, never another person's: a person with their login, or their My
 * Kortix session with its session token (the person is the token's
 * `on_behalf_of`). Any other session token gets 403 `my_kortix_only`. The
 * rules (one page per name, caps, secrets) are `../../memory/my-memory.ts`.
 * Files off: 403 `feature_disabled`, as on every memory route.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  MyKortixMemoryDeleteResultSchema,
  MyKortixMemoryIndexSchema,
  MyKortixMemoryPageSchema,
  MyKortixMemorySaveInputSchema,
  MyKortixMemorySaveResultSchema,
} from '@kortix/api-contract';
import {
  assertMemoryName,
  assertMyKortixAgent,
  authorName,
  deleteMyMemory,
  listMyMemory,
  MY_KORTIX_AUTHOR,
  myKortixLayer,
  saveMyMemory,
  viewMyMemory,
} from '../../memory';
import { MY_KORTIX_MEMORY_LAYER_KEY } from '@kortix/api-contract';
import { requestProjectMetadata } from '../../feature-flags/for-project';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { isMyKortixAgentName } from '@kortix/shared';
import { notFound } from '../../memory';
import { legacyEntry, legacyIndexText, legacyInput } from '../../memory/store-my-kortix';
import { deleteStorePage, getStorePage, listStore, saveStorePage, type StoreLayer } from '../../memory/stores';
import { recordStoreRead } from '../../memory/thread-loads';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import type { Context } from 'hono';
import { auditStorePage, storeAuthor, withStoreCaller, type StoreRouteCaller } from './project-memory-stores';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json } from '../../openapi';
import { projectsApp } from '../lib/app';
import { memoryValidationHook, withMemoryCaller } from './project-memory';

const agentParams = z.object({ workspaceId: z.string(), agent: z.string() });
const pageParams = agentParams.extend({ name: z.string() });
const ERRORS = errors(400, 403, 404, 409, 413, 422, 503);
const MINE = { myKortixSession: true } as const;

async function usingLegacyMemory<Legacy, Store>(c: Context<AppEnv>, fallback: () => Promise<Legacy>, use: (input: StoreRouteCaller, layer: StoreLayer) => Promise<Store>) {
  if (!resolveFeatureFlag(await requestProjectMetadata(workspaceIdParam(c)), 'memory_v2')) return fallback();
  return withStoreCaller(c, async (input) => {
    if (input.caller.session && !isMyKortixAgentName(input.caller.agent)) throw notFound();
    return use(input, await input.access.resolve('me'));
  });
}

export function registerProjectMyMemoryRoutes(): void {
  // GET /v1/projects/:projectId/memory/me/agent/:agent
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/memory/me/agent/{agent}',
      operationId: 'memory.me.agent.get',
      'x-kortix-action': 'project.session.start',
      'x-kortix-exposure': 'agent',
      tags: ['memory'],
      summary: 'List what My Kortix remembers about you',
      description:
        'The caller’s own pages in `/Users/<person>/Memory/mykortix`, newest first, at most 200, and the index text a My Kortix turn starts with. ' +
        'A person, or their My Kortix session.',
      ...auth,
      request: { params: agentParams },
      responses: { 200: json(MyKortixMemoryIndexSchema, 'The index'), ...ERRORS },
    }),
    (c) => usingLegacyMemory(c, () => withMemoryCaller(
        c,
        async ({ project, viewer }) => {
          assertMyKortixAgent(c.req.valid('param').agent);
          return c.json(await listMyMemory(await myKortixLayer(project, viewer)), 200);
        },
        MINE,
      ), async (_input, layer) => {
        assertMyKortixAgent(c.req.valid('param').agent);
        const index = await listStore(layer);
        const body = MyKortixMemoryIndexSchema.parse({ layer_id: MY_KORTIX_MEMORY_LAYER_KEY, folder: index.folder,
          entries: index.entries.map((entry) => legacyEntry(layer, entry)), truncated: index.truncated, index: legacyIndexText(index) });
        return c.json(body, 200);
      }),
    memoryValidationHook,
  );

  // GET /v1/projects/:projectId/memory/me/agent/:agent/pages/:name
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/memory/me/agent/{agent}/pages/{name}',
      operationId: 'memory.me.agent.pages.get',
      'x-kortix-action': 'project.session.start',
      'x-kortix-exposure': 'agent',
      tags: ['memory'],
      summary: 'Read one thing My Kortix remembers about you',
      description: '`name` is the page’s slug. 404 `memory_not_found` when no page of the caller has it.',
      ...auth,
      request: { params: pageParams },
      responses: { 200: json(MyKortixMemoryPageSchema, 'The page'), ...ERRORS },
    }),
    (c) => usingLegacyMemory(c, () => withMemoryCaller(
        c,
        async ({ project, viewer }) => {
          const { agent, name } = c.req.valid('param');
          assertMyKortixAgent(agent);
          assertMemoryName(name);
          return c.json(await viewMyMemory(await myKortixLayer(project, viewer), name), 200);
        },
        MINE,
      ), async ({ caller }, layer) => {
        const { agent, name } = c.req.valid('param');
        assertMyKortixAgent(agent);
        const page = await getStorePage(layer, name);
        if (caller.session) await recordStoreRead(caller.session.id, layer, name, caller.person);
        return c.json({ ...legacyEntry(layer, page), body: page.body }, 200);
      }),
    memoryValidationHook,
  );

  // PUT /v1/projects/:projectId/memory/me/agent/:agent/pages/:name
  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/memory/me/agent/{agent}/pages/{name}',
      operationId: 'memory.me.agent.pages.set',
      'x-kortix-action': 'project.session.start',
      'x-kortix-exposure': 'agent',
      tags: ['memory'],
      summary: 'Save one thing My Kortix remembers about you',
      description:
        'Replaces the caller’s page with that `name`, or creates `<folder>/<name>.md`: one page per name. 201 when created, 200 when updated. ' +
        '409 `memory_full` past 200 pages; 413 `page_too_large` over 16,384 bytes; 422 `secret_detected`.',
      ...auth,
      request: { params: pageParams, body: { content: { 'application/json': { schema: MyKortixMemorySaveInputSchema } } } },
      responses: { 200: json(MyKortixMemorySaveResultSchema, 'Updated'), 201: json(MyKortixMemorySaveResultSchema, 'Created'), ...ERRORS },
    }),
    (c) => usingLegacyMemory(c, () => withMemoryCaller(
        c,
        async ({ project, viewer }) => {
          const { agent, name } = c.req.valid('param');
          assertMyKortixAgent(agent);
          assertMemoryName(name);
          const layer = await myKortixLayer(project, viewer);
          // A My Kortix session writes as My Kortix; a person writes under their own name.
          const author = callerKortixSessionId(c) ? MY_KORTIX_AUTHOR : await authorName(viewer.userId);
          const saved = await saveMyMemory(layer, name, author, c.req.valid('json'));
          return saved.created ? c.json(saved, 201) : c.json(saved, 200);
        },
        MINE,
      ), async (input, layer) => {
        const { agent, name } = c.req.valid('param');
        assertMyKortixAgent(agent);
        const saved = await saveStorePage(layer, name, await storeAuthor(input), legacyInput(c.req.valid('json')));
        await auditStorePage(input, layer, name, 'saved');
        const body = { created: saved.created, page: { ...legacyEntry(layer, saved.page), body: saved.page.body } };
        return saved.created ? c.json(body, 201) : c.json(body, 200);
      }),
    memoryValidationHook,
  );

  // DELETE /v1/projects/:projectId/memory/me/agent/:agent/pages/:name
  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/memory/me/agent/{agent}/pages/{name}',
      operationId: 'memory.me.agent.pages.delete',
      'x-kortix-action': 'project.session.start',
      'x-kortix-exposure': 'agent',
      tags: ['memory'],
      summary: 'Forget one thing My Kortix remembers about you',
      description: 'Deletes the caller’s page with that `name` for good (a Drive delete). 404 `memory_not_found` when there is none.',
      ...auth,
      request: { params: pageParams },
      responses: { 200: json(MyKortixMemoryDeleteResultSchema, 'Deleted'), ...ERRORS },
    }),
    (c) => usingLegacyMemory(c, () => withMemoryCaller(
        c,
        async ({ project, viewer }) => {
          const { agent, name } = c.req.valid('param');
          assertMyKortixAgent(agent);
          assertMemoryName(name);
          return c.json(await deleteMyMemory(await myKortixLayer(project, viewer), name), 200);
        },
        MINE,
      ), async (input, layer) => {
        const { agent, name } = c.req.valid('param');
        assertMyKortixAgent(agent);
        const page = await getStorePage(layer, name);
        await deleteStorePage(layer, name, page.etag ?? undefined);
        await auditStorePage(input, layer, name, 'deleted');
        return c.json({ ok: true as const, name, title: page.title }, 200);
      }),
    memoryValidationHook,
  );
}
