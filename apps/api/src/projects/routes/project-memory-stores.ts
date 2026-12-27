import { createRoute, z } from '@hono/zod-openapi';
import {
  MEMORY_STORES, MemoryStoreSchema, MemoryStoreIndexSchema, MemoryStorePageSchema,
  MemoryStorePageInputSchema, MemoryStoreSearchResultSchema, MemoryStoreDeleteResultSchema, MemoryVersionListSchema,
  MyKortixMemoryNameSchema,
} from '@kortix/api-contract';
import { SLUG_RE } from '@kortix/manifest-schema';
import { canonicalAgentName } from '@kortix/shared';
import type { Context } from 'hono';
import { DriveStorageError, legacyDriveStatus } from '../../drives/volumes';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { authorName, MemoryError, notFound } from '../../memory';
import { migratePersonalStore } from '../../memory/store-migration';
import { recordStoreRead } from '../../memory/thread-loads';
import { memoryBoundPerson, memorySession, storeAccess, type StoreCaller } from '../../memory/store-access';
import { deleteStorePage, getStorePage, listStore, saveStorePage, searchStores, storePageHistory, type StoreLayer } from '../../memory/stores';
import { actorOf } from '../../middleware/actor';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { getRequestOnBehalfOf } from '../../middleware/on-behalf-of';
import { auth, errors, json } from '../../openapi';
import { recordAuditEvent } from '../../shared/audit';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { memoryValidationHook } from './project-memory';

const path = '/{workspaceId}/memory/stores/{store}' as const;
const params = z.object({ workspaceId: z.string(), store: MemoryStoreSchema });
const pages = params.extend({ name: MyKortixMemoryNameSchema });
const agentQuery = z.object({ agent: z.string().regex(SLUG_RE).optional() });
const ERRORS = errors(400, 403, 404, 409, 413, 422, 503);
const tags = ['memory'];
const base = { ...auth, 'x-kortix-action': 'none', 'x-kortix-exposure': 'agent', tags } as const;

type Access = Awaited<ReturnType<typeof storeAccess>>;
export type StoreRouteCaller = { access: Access; caller: StoreCaller; projectId: string };

export async function withStoreCaller<R>(c: Context<AppEnv>, run: (input: StoreRouteCaller) => Promise<R>) {
  try {
    const loaded = await loadProjectForUser(c, workspaceIdParam(c), 'read');
    if (!loaded || !resolveFeatureFlag(loaded.row.metadata, 'memory_v2')) throw notFound();
    const { row } = loaded;
    const sessionId = callerKortixSessionId(c);
    const [actor, session] = await Promise.all([
      actorOf(c, row.accountId),
      sessionId ? memorySession(row.projectId, sessionId) : null,
    ]);
    if (sessionId && !session) throw notFound();
    const authType = c.get('authType');
    const human = authType === 'supabase' || authType === 'oauth' || (authType === 'pat' && actor.credential.kind === 'pat' && !sessionId && actor.credential.projectId === null);
    const bound = session ? getRequestOnBehalfOf(c) : null;
    const person = session ? memoryBoundPerson(session, actor.userId, bound) : human ? actor.userId : null;
    const agent = session?.agent ?? (actor.credential.kind === 'agent_session' ? canonicalAgentName(actor.credential.agentGrant?.agent) ?? null : null);
    const caller = { actor, session, agent, person };
    const access = await storeAccess(row, caller, 'api');
    return await run({ access, caller, projectId: row.projectId });
  } catch (error) {
    if (error instanceof MemoryError) return c.json(error.body, error.status);
    if (error instanceof DriveStorageError) return c.json({ error: error.message, code: error.code ?? 'drive_storage_error', ...error.detail }, legacyDriveStatus(error));
    throw error;
  }
}

export async function storeAuthor({ caller }: StoreRouteCaller): Promise<string> {
  const { person, agent, session } = caller;
  const name = person ? await authorName(person) : null;
  if (!session && person) return name ?? 'A member';
  return `${agent ?? 'Automation'} (agent)${name ? ` for ${name}` : ''}`;
}

export async function auditStorePage(input: StoreRouteCaller, layer: StoreLayer, name: string, operation: 'saved' | 'deleted') {
  const { caller, projectId } = input;
  await recordAuditEvent({
    accountId: caller.actor.accountId, projectId, sessionId: caller.session?.id ?? null,
    actorUserId: caller.person, onBehalfOfUserId: caller.session ? caller.person : null,
    actorType: caller.session ? 'agent' : caller.person ? 'human' : 'service_account',
    agentName: caller.agent, action: operation === 'saved' ? 'memory.page.saved' : 'memory.page.deleted', resourceType: 'project', resourceId: projectId,
    outcome: 'success',
    // Personal page names can themselves contain personal information. Do not put them in the workspace audit feed.
    outputSummary: { store: layer.store, agent: layer.agent, ...(layer.store === 'me' ? {} : { name }) },
  });
}

async function allStores(access: Access, requestedAgent?: string): Promise<StoreLayer[]> {
  const choices = await Promise.all([
    access.resolve('workspace').catch(hiddenStore), access.resolve('me').catch(hiddenStore),
    requestedAgent ? [requestedAgent] : access.agentNames(),
  ]);
  const agents = await Promise.all(choices[2].map((name) => access.resolve('agent', name).catch(hiddenStore)));
  return [choices[0], choices[1], ...agents].filter((layer) => layer !== null);
}

function hiddenStore(error: unknown): null {
  if (error instanceof MemoryError && error.status === 404) return null;
  throw error;
}

export function registerProjectMemoryStoreRoutes(): void {
  projectsApp.openapi(createRoute({
    ...base, 'x-kortix-exposure': 'human', method: 'post', path: '/{workspaceId}/memory/stores/me/migrate',
    operationId: 'memory.stores.me.migrate', summary: 'Preview or copy your legacy personal memory pages',
    request: { params: params.pick({ workspaceId: true }), query: z.object({ apply: z.enum(['true', 'false']).optional() }) },
    responses: { 200: json(z.object({ dry_run: z.boolean(), scanned: z.number(), pages: z.array(z.object({
      source: z.string(), destination: z.string().nullable(), sha256: z.string(),
      outcome: z.enum(['copy', 'copied', 'already_copied', 'full', 'conflict']),
    })) }), 'Migration report'), ...ERRORS },
  }), (c) => withStoreCaller(c, async ({ access, caller }) => {
    if (caller.session || !caller.person) throw notFound();
    return c.json(await migratePersonalStore(await access.resolve('me'), c.req.valid('query').apply !== 'true'), 200);
  }), memoryValidationHook);

  projectsApp.openapi(createRoute({
    ...base, method: 'get', path, operationId: 'memory.stores.list', summary: 'List the current pages in a memory store',
    request: { params, query: agentQuery }, responses: { 200: json(MemoryStoreIndexSchema, 'Memory index'), ...ERRORS },
  }), (c) => withStoreCaller(c, async ({ access }) => c.json(await listStore(await access.resolve(c.req.valid('param').store, c.req.valid('query').agent)), 200)), memoryValidationHook);

  projectsApp.openapi(createRoute({
    ...base, method: 'get', path: `${path}/pages/{name}`, operationId: 'memory.stores.pages.get', summary: 'Read one memory page by name',
    request: { params: pages, query: agentQuery }, responses: { 200: json(MemoryStorePageSchema, 'Memory page'), ...ERRORS },
  }), (c) => withStoreCaller(c, async ({ access, caller }) => {
    const { store, name } = c.req.valid('param');
    const layer = await access.resolve(store, c.req.valid('query').agent);
    const page = await getStorePage(layer, name);
    if (caller.session) await recordStoreRead(caller.session.id, layer, name, caller.person);
    return c.json(page, 200);
  }), memoryValidationHook);

  projectsApp.openapi(createRoute({
    ...base, method: 'put', path: `${path}/pages/{name}`, operationId: 'memory.stores.pages.set', summary: 'Save a page in a memory store',
    request: { params: pages, query: agentQuery, body: { required: true, content: { 'application/json': { schema: MemoryStorePageInputSchema } } } },
    responses: { 200: json(MemoryStorePageSchema, 'Updated page'), 201: json(MemoryStorePageSchema, 'Created page'), ...ERRORS },
  }), (c) => withStoreCaller(c, async (input) => {
    const { store, name } = c.req.valid('param');
    const layer = await input.access.resolve(store, c.req.valid('query').agent);
    const saved = await saveStorePage(layer, name, await storeAuthor(input), c.req.valid('json'));
    await auditStorePage(input, layer, name, 'saved');
    return saved.created ? c.json(saved.page, 201) : c.json(saved.page, 200);
  }), memoryValidationHook);

  projectsApp.openapi(createRoute({
    ...base, method: 'delete', path: `${path}/pages/{name}`, operationId: 'memory.stores.pages.delete', summary: 'Delete a memory page',
    request: { params: pages, query: agentQuery.extend({ etag: z.string().max(256).optional() }) },
    responses: { 200: json(MemoryStoreDeleteResultSchema, 'Deleted page'), ...ERRORS },
  }), (c) => withStoreCaller(c, async (input) => {
    const { store, name } = c.req.valid('param');
    const { agent, etag } = c.req.valid('query');
    const layer = await input.access.resolve(store, agent);
    const result = await deleteStorePage(layer, name, etag);
    await auditStorePage(input, layer, name, 'deleted');
    return c.json(result, 200);
  }), memoryValidationHook);

  projectsApp.openapi(createRoute({
    ...base, method: 'get', path: `${path}/search`, operationId: 'memory.stores.search', summary: 'Search readable memory by text',
    request: { params: params.extend({ store: z.enum([...MEMORY_STORES, 'all']) }), query: agentQuery.extend({ q: z.string().trim().min(2).max(200) }) },
    responses: { 200: json(MemoryStoreSearchResultSchema, 'Matches'), ...ERRORS },
  }), (c) => withStoreCaller(c, async ({ access }) => {
    const { store } = c.req.valid('param');
    const { q, agent } = c.req.valid('query');
    const stores = store === 'all' ? await allStores(access, agent) : [await access.resolve(store, agent)];
    return c.json(await searchStores(stores, q), 200);
  }), memoryValidationHook);

  projectsApp.openapi(createRoute({
    ...base, method: 'get', path: `${path}/pages/{name}/history`, operationId: 'memory.stores.pages.history', summary: 'Read the Drive versions of a memory page',
    request: { params: pages, query: agentQuery }, responses: { 200: json(MemoryVersionListSchema, 'Page versions'), ...ERRORS },
  }), (c) => withStoreCaller(c, async ({ access }) => {
    const { store, name } = c.req.valid('param');
    return c.json(await storePageHistory(await access.resolve(store, c.req.valid('query').agent), name), 200);
  }), memoryValidationHook);
}
