/**
 * "Used memory": the files a thread's agent was listed at its first turn
 * (`memory_thread_loads`, one row per session, written once; `layer_id` is
 * the layer key, `page_ids` are file page ids).
 */
import { AGENT_MEMORY_LAYER_KEY_RE, type MemoryLayerScope, type MemoryPageType, type MemoryUsage } from '@kortix/api-contract';
import { type MemoryThreadLoadLayer, memoryThreadLoads } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { pageIdOf, typeOf } from './files';
import { MemoryError, WORKSPACE_MEMORY_LAYER_KEY } from './layers';
import { getStorePage, type StoreLayer } from './stores';
import { threadTurnLayers } from './turn-context';

/** Record the layers and pages of a thread's first turn; later turns change nothing. */
export async function recordThreadLoad(sessionId: string, layers: MemoryThreadLoadLayer[]): Promise<void> {
  await db.insert(memoryThreadLoads).values({ sessionId, firstLoadedAt: new Date(), layers }).onConflictDoNothing();
}

/** Merge one successful v2 GET into the existing per-thread usage row. */
export async function recordStoreRead(sessionId: string, layer: StoreLayer, name: string, person: string | null): Promise<void> {
  const owner = layer.store === 'me' ? person : null;
  if (layer.store === 'me' && !owner) return;
  const layerId = owner ? `${layer.key}:${owner}` : layer.key;
  const loaded: MemoryThreadLoadLayer = {
    layer_id: layerId, scope: layer.scope, name: layer.name, version: 0, page_ids: [name],
    store: { kind: layer.store, agent: layer.agent, owner },
  };
  await db.insert(memoryThreadLoads).values({ sessionId, firstLoadedAt: new Date(), layers: [loaded] }).onConflictDoUpdate({
    target: memoryThreadLoads.sessionId,
    set: { layers: sql`CASE
      WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(${qualifiedColumn(memoryThreadLoads.layers)}) e WHERE e->>'layer_id' = ${layerId} AND e ? 'store')
      THEN (SELECT jsonb_agg(CASE WHEN e->>'layer_id' = ${layerId} AND e ? 'store' AND NOT (e->'page_ids' ? ${name})
        THEN jsonb_set(e, '{page_ids}', (e->'page_ids') || jsonb_build_array(${name}::text)) ELSE e END ORDER BY n)
        FROM jsonb_array_elements(${qualifiedColumn(memoryThreadLoads.layers)}) WITH ORDINALITY AS rows(e, n))
      ELSE ${qualifiedColumn(memoryThreadLoads.layers)} || ${JSON.stringify([loaded])}::jsonb END` },
  });
}

export async function threadStoreUsage(sessionId: string, viewerUserId: string, resolve: (store: StoreLayer['store'], agent?: string) => Promise<StoreLayer>): Promise<MemoryUsage> {
  const [load] = await db.select().from(memoryThreadLoads).where(eq(memoryThreadLoads.sessionId, sessionId)).limit(1);
  if (!load) return { mode: 'reads', loaded_at: null, layers: [] };
  const layers = await Promise.all(load.layers.map(async (layer): Promise<MemoryUsage['layers'][number] | null> => {
    const store = layer.store;
    if (!store || (store.owner && store.owner !== viewerUserId)) return null;
    try {
      const target = await resolve(store.kind, store.agent ?? undefined);
      const pages: MemoryUsage['layers'][number]['pages'] = [];
      for (const name of layer.page_ids) {
        const page = await getStorePage(target, name).catch((error: unknown) => {
          if (error instanceof MemoryError && error.status === 404) return null;
          throw error;
        });
        if (page) pages.push({ page_id: pageIdOf(target.key, page.path.slice(target.root.length + 1)), name: page.name, path: page.path,
          type: typeOf(page.type, page.path, null), title: page.title });
      }
      if (!pages.length) return null;
      return { layer_key: target.key, scope: layer.scope, name: layer.name, store: { kind: store.kind, agent: store.agent }, pages };
    } catch (error) {
      if (error instanceof MemoryError && error.status === 404) return null;
      throw error;
    }
  }));
  return { mode: 'reads', loaded_at: load.firstLoadedAt.toISOString(), layers: layers.filter((layer) => layer !== null) };
}

export interface UsageLayerRow {
  layerId: string;
  spaceId: string | null;
  /** The DM owner; null for Company and channels. */
  dmUserId: string | null;
}

export interface UsagePageRow {
  pageId: string;
  layerId: string;
  type: MemoryPageType;
  title: string;
}

/**
 * The usage as `viewerUserId` sees it (pure): layers and pages in load order,
 * current titles; pages deleted since and layers gone since are left out, and
 * so is a DM layer of anyone but the viewer (a private thread's owner reads
 * their DM; a manager who may open that thread does not see it).
 */
export function usageOf(
  load: { firstLoadedAt: Date; layers: MemoryThreadLoadLayer[] },
  layers: readonly UsageLayerRow[],
  livePages: readonly UsagePageRow[],
  viewerUserId: string,
): MemoryUsage {
  const layerById = new Map(layers.map((layer) => [layer.layerId, layer]));
  const pageById = new Map(livePages.map((page) => [page.pageId, page]));
  return {
    loaded_at: load.firstLoadedAt.toISOString(),
    layers: load.layers.flatMap((loaded) => {
      const layer = layerById.get(loaded.layer_id);
      if (loaded.store || !layer || (loaded.scope === 'dm' && layer.dmUserId !== viewerUserId)) return [];
      const pages = loaded.page_ids.flatMap((id) => {
        const page = pageById.get(id);
        return page && page.layerId === loaded.layer_id ? [{ page_id: page.pageId, type: page.type, title: page.title }] : [];
      });
      if (pages.length === 0) return [];
      return [{ layer_key: layer.spaceId ?? 'company', scope: loaded.scope as MemoryLayerScope, name: loaded.name, pages }];
    }),
  };
}

/**
 * The usage of `sessionId`; `loaded_at: null` before its first turn. Titles
 * and types come from the files as they are now (one listing per layer); a
 * file deleted since is left out. The caller checked the viewer may open the
 * thread. Workspace memory and an agent's own memory are left out unless
 * `mayRead` says the viewer reads that layer (asked only when the thread lists it).
 */
export async function threadUsage(sessionId: string, viewerUserId: string, mayRead: (layerKey: string) => Promise<boolean> = async () => false): Promise<MemoryUsage> {
  const [load] = await db.select().from(memoryThreadLoads).where(eq(memoryThreadLoads.sessionId, sessionId)).limit(1);
  if (!load) return { loaded_at: null, layers: [] };
  const thread = await threadTurnLayers(sessionId, null);
  const asked = (key: string) => key === WORKSPACE_MEMORY_LAYER_KEY || AGENT_MEMORY_LAYER_KEY_RE.test(key);
  const listed = thread?.layers ?? [];
  const readable = await Promise.all(listed.map((layer) => (asked(layer.key) ? mayRead(layer.key) : true)));
  const layers = listed.filter((_, n) => readable[n]);
  return usageOf(
    load,
    layers.map((layer) => ({ layerId: layer.key, spaceId: layer.key === 'company' ? null : layer.key, dmUserId: layer.dmUserId })),
    layers.flatMap((layer) => layer.files.map((file) => ({ pageId: pageIdOf(layer.key, file.rel), layerId: layer.key, type: file.type, title: file.title }))),
    viewerUserId,
  );
}
