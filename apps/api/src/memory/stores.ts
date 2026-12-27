import { createHash } from 'node:crypto';
import {
  MEMORY_LIMITS, MEMORY_STORE_TYPES, MY_KORTIX_MEMORY_LIMITS, MyKortixMemoryNameSchema, StoreSourceSchema,
  type MemoryStore, type MemoryStoreEntry, type MemoryStoreIndex, type MemoryStorePage, type MemoryStorePageInput,
  type MemoryStoreSearchResult,
} from '@kortix/api-contract';
import { oneLine } from '../drives/folders';
import { DriveStorageError } from '../drives/volumes';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import { checkSecrets, headOf, isDeletedMemoryPage, isPageRel, layerFiles, pagePath, parsePage, safeRel, type PageFile, type ParsedPage, updatedOf } from './files';
import { joinFrontMatter, setFrontMatter, type FrontMatterItem } from './front-matter';
import { pageHistory } from './history';
import { assertWrites, MemoryError, notFound, type Layer } from './layers';
import { assertMemoryName, nameOf, pageString, titleOfName } from './page-names';
import { snippetOf, textOf } from './search';
import { volumeOps } from './volume-ops';

export interface StoreLayer extends Layer {
  store: MemoryStore;
  agent: string | null;
  personal: 'none' | 'private' | 'shared';
}

type Entry = MemoryStoreEntry;
type Page = MemoryStorePage;
type Hit = { file: PageFile; entry: Entry; shareable: boolean; declaredName: string; migratedFrom: string; deleted: boolean };
const cap = (store: MemoryStore) => store === 'me' ? MY_KORTIX_MEMORY_LIMITS.pages : MEMORY_LIMITS.pages_per_layer;
const safeSharedType = (type: string) => type === 'profile' || type === 'preferences';
const shareable = (page: ParsedPage) => safeSharedType(pageString(page, 'type'));
const canSee = (layer: StoreLayer, hit: Hit) => !hit.deleted && (layer.personal !== 'shared' || hit.shareable);

const legacyTypes: Partial<Record<MemoryStore, Record<string, Entry['type']>>> = {
  workspace: { people: 'person', decisions: 'decision', playbooks: 'playbook', workstreams: 'workstream', customers: 'customer' },
  me: { user: 'profile', project: 'work' },
};

function entryOf(store: MemoryStore, file: PageFile, page: ParsedPage): Entry {
  const types: readonly Entry['type'][] = MEMORY_STORE_TYPES[store];
  const declared = pageString(page, 'type');
  const mapped = legacyTypes[store]?.[declared || (file.rel.includes('/') ? file.rel.split('/')[0] ?? '' : '')];
  const type = types.find((type) => type === declared) ?? mapped ?? 'note';
  const successor = MyKortixMemoryNameSchema.safeParse(pageString(page, 'superseded_by'));
  return {
    name: nameOf(page, file.rel), title: page.title, type,
    description: oneLine(pageString(page, 'description') || page.summary || page.title).slice(0, MEMORY_LIMITS.summary_chars),
    pin: pageString(page, 'pin') === 'true',
    status: pageString(page, 'status') === 'superseded' ? 'superseded' : 'current',
    ...(successor.success ? { superseded_by: successor.data } : {}),
    updated_by: pageString(page, 'updated_by') || null, updated_at: updatedOf(page, file.mtime).at, path: file.path,
  };
}

/** Legacy personal notes remain readable in place; a copied page's receipt takes over its source. */
export const legacyPersonalPage = (rel: string) => safeRel(rel) && isPageRel(rel) && rel.includes('/') && rel.split('/')[0] !== 'bots';

const isFlat = (rel: string) => !rel.includes('/');

function hitOf(store: MemoryStore, file: PageFile, page: ParsedPage): Hit {
  const entry = entryOf(store, file, page);
  const migratedFrom = pageString(page, 'migrated_from');
  return { file, entry, shareable: shareable(page), declaredName: entry.name, migratedFrom, deleted: isDeletedMemoryPage(page) };
}

function pathAlias({ file, declaredName, migratedFrom }: Hit): string {
  const suffix = createHash('sha256').update(migratedFrom || file.rel).digest('hex').slice(0, 12);
  return `${declaredName.slice(0, 47).replace(/-+$/, '')}-${suffix}`;
}

function findByName(rows: Hit[], name: string): Hit | undefined {
  // Already-issued disambiguated URLs still open the same path after the
  // other same-named page is removed. New real names retain precedence.
  const exact = rows.find(({ entry }) => entry.name === name);
  if (exact) return exact;
  const issued = /^(.*-[0-9a-f]{12})(?:-[1-9][0-9]*)?$/.exec(name)?.[1];
  return issued ? rows.find((hit) => pathAlias(hit) === issued) : undefined;
}

/**
 * Every page of a store, before anyone's view of it. `cacheWithoutVersion`: a turn's index accepts an unchanged mtime and size as an
 * unchanged header where storage lists no version (a Disk); a shared personal view confirms those (`confirmShared`).
 */
export async function collect(layer: StoreLayer, cacheWithoutVersion = false): Promise<Hit[]> {
  // List live files: edits through Files, another replica, or a mount do not go through this service.
  const { pages } = await layerFiles(layer);
  const files = layer.store === 'me' ? pages.filter(({ rel }) => isFlat(rel) || legacyPersonalPage(rel)) : pages;
  const rows = await mapWithConcurrency(files, 8, async (file) => hitOf(layer.store, file, await headOf(layer, file, cacheWithoutVersion)));
  const copied = new Set(rows.filter(({ file, migratedFrom }) => isFlat(file.rel) && migratedFrom).map(({ migratedFrom }) => migratedFrom));
  const visible = rows.filter(({ entry, file }) => entry.name && (layer.store !== 'me' || !copied.has(file.rel)));
  // Use the source path for a copy so a pre-migration My Kortix address keeps
  // the same priority over a different page with the same declared name.
  const origin = (hit: Hit) => hit.migratedFrom || hit.file.rel;
  const priority = (rel: string) => layer.store === 'me' && rel.startsWith('mykortix/') ? 0 : rel.includes('/') ? 2 : 1;
  visible.sort((a, b) => priority(origin(a)) - priority(origin(b)) || origin(a).localeCompare(origin(b)));
  const names = new Set(visible.map(({ entry }) => entry.name));
  const seen = new Set<string>();
  for (const hit of visible) {
    const { entry } = hit;
    if (seen.has(entry.name)) {
      const alias = pathAlias(hit);
      let alternate = alias;
      for (let n = 1; names.has(alternate); n++) alternate = `${alias}-${n}`;
      entry.name = alternate;
      names.add(alternate);
    }
    seen.add(entry.name);
  }
  const hits = visible.sort((a, b) => Number(b.entry.pin) - Number(a.entry.pin) || b.entry.updated_at.localeCompare(a.entry.updated_at) || a.file.rel.localeCompare(b.file.rel));
  return cacheWithoutVersion && layer.personal === 'shared' ? confirmShared(layer, hits) : hits;
}

/**
 * A shared view shows a personal page by its type, and a header of a file without a version may be old: read again
 * each page such a header would show. One it hides stays hidden.
 */
export function confirmShared(layer: StoreLayer, hits: Hit[]): Promise<Hit[]> {
  return mapWithConcurrency(hits, 8, async (hit) => {
    if (hit.file.version || !hit.shareable) return hit;
    const fresh = hitOf(layer.store, hit.file, await headOf(layer, hit.file, false));
    return { ...fresh, entry: { ...fresh.entry, name: hit.entry.name } };
  });
}

export async function listStore(layer: StoreLayer, pages = collect(layer)): Promise<MemoryStoreIndex> {
  const visible = (await pages).filter((hit) => canSee(layer, hit) && hit.entry.status === 'current');
  const n = cap(layer.store);
  return { entries: visible.slice(0, n).map(({ entry }) => entry), folder: layer.root, can_write: layer.canWrite, truncated: visible.length > n };
}

function withBody(entry: Entry, page: ParsedPage, etag: string | null): Page {
  const sources = page.sources.flatMap((source): Page['sources'] => {
    const parsed = StoreSourceSchema.safeParse(source.session_id ? { session: source.session_id, ...(source.message_id ? { message: source.message_id } : {}) } : { url: source.url });
    return parsed.success ? [parsed.data] : [];
  });
  return { ...entry, body: page.body.trimEnd(), etag, sources };
}

async function readHit(layer: StoreLayer, hit: Hit) {
  const read = await volumeOps().read(layer.drive, hit.file.path);
  if (!read) throw notFound();
  const parsed = parsePage(read.text, hit.file.rel, null);
  const entry = entryOf(layer.store, hit.file, parsed);
  if (entry.name !== hit.declaredName || hit.deleted !== isDeletedMemoryPage(parsed) ||
    (layer.personal === 'shared' && !shareable(parsed) && !hit.deleted)) throw notFound();
  return { parsed, page: withBody({ ...entry, name: hit.entry.name }, parsed, read.etag) };
}

async function find(layer: StoreLayer, name: string) {
  assertMemoryName(name);
  const hit = findByName(await collect(layer), name);
  if (!hit || !canSee(layer, hit)) throw notFound();
  return hit;
}

export async function getStorePage(layer: StoreLayer, name: string): Promise<Page> {
  return (await readHit(layer, await find(layer, name))).page;
}

const versionConflict = () => new MemoryError(409, 'version_conflict', 'This page changed. Reload it to edit the current version.');
const storageConflict = (error: unknown) => error instanceof DriveStorageError && error.status === 409;

function validateSave(layer: StoreLayer, input: MemoryStorePageInput): void {
  const types: readonly Entry['type'][] = MEMORY_STORE_TYPES[layer.store];
  if (!types.includes(input.type) || (input.folder && (layer.store === 'me' || !input.folder.split('/').every((part) => MyKortixMemoryNameSchema.safeParse(part).success)))) {
    throw new MemoryError(400, 'invalid_input', 'Choose a page type and folder valid for this store.');
  }
  if (layer.personal === 'shared' && !safeSharedType(input.type)) throw notFound();
  const limit = layer.store === 'me' ? MY_KORTIX_MEMORY_LIMITS.body_bytes : MEMORY_LIMITS.body_bytes;
  if (Buffer.byteLength(input.body, 'utf8') > limit) throw new MemoryError(413, 'page_too_large', `A page can hold at most ${limit} bytes.`);
  checkSecrets(input.title ?? '', input.description, input.body, JSON.stringify(input.sources ?? []));
}

export async function saveStorePage(layer: StoreLayer, name: string, author: string, input: MemoryStorePageInput): Promise<{ created: boolean; page: Page }> {
  assertWrites(layer);
  assertMemoryName(name);
  validateSave(layer, input);
  for (let attempt = 0; ; attempt++) {
    const rows = await collect(layer);
    const hit = findByName(rows, name);
    const creating = !hit || hit.deleted;
    if (hit && layer.personal === 'shared' && (legacyPersonalPage(hit.file.rel) || (hit.deleted && (hit.migratedFrom || !hit.shareable)))) throw notFound();
    if (creating && input.etag) throw versionConflict();
    if (creating && rows.filter((row) => !row.deleted).length >= cap(layer.store)) {
      throw new MemoryError(409, 'memory_full', 'This store has reached its page limit.');
    }
    const rel = hit?.file.rel ?? `${input.folder ? `${input.folder}/` : ''}${name}.md`;
    if (!hit && layer.store === 'workspace' && input.folder?.split('/')[0] === 'agents') {
      throw new MemoryError(400, 'invalid_input', 'Use the agent store for the reserved agents folder.');
    }
    if (name === 'memory') throw new MemoryError(400, 'invalid_input', 'The legacy MEMORY.md name is reserved.');
    const path = pagePath(layer, rel);
    const previous = hit ? await readHit(layer, hit) : null;
    if (input.etag && input.etag !== previous?.page.etag) throw versionConflict();
    if (previous && !previous.page.etag) throw versionConflict();
    const title = oneLine(input.title ?? (creating ? titleOfName(name) : previous?.page.title ?? titleOfName(name)));
    const stamp = {
      name: hit?.declaredName ?? name, description: input.description, type: input.type,
      pin: input.pin === undefined ? previous?.page.pin ? 'true' : undefined : String(input.pin),
      status: input.status ?? previous?.page.status ?? 'current',
      superseded_by: input.status === 'current' ? undefined : input.superseded_by ?? previous?.page.superseded_by,
      updated_by: oneLine(author), updated_at: new Date().toISOString(),
      ...(hit?.deleted ? { memory_deleted: undefined } : {}),
      ...(input.sources === undefined ? {} : { sources: input.sources.map((source): FrontMatterItem => ({ ...source })) }),
    };
    const text = joinFrontMatter(setFrontMatter(previous?.parsed.split.entries ?? null, stamp), `# ${title}\n\n${input.body.trimEnd()}\n`);
    let etag: string | null;
    try {
      etag = await volumeOps().write(layer.drive, path, text, { overwrite: !!hit,
        ...(previous?.page.etag ? { ifMatch: previous.page.etag } : {}) });
    } catch (error) {
      if (!storageConflict(error)) throw error;
      if (attempt || input.etag) throw versionConflict();
      continue;
    }
    const file = { path, rel, mtime: Date.now(), size: Buffer.byteLength(text, 'utf8') };
    const parsed = parsePage(text, rel, null);
    const written = hitOf(layer.store, file, parsed);
    if (hit) written.entry.name = hit.entry.name;
    return { created: creating, page: withBody(written.entry, parsed, etag) };
  }
}

export async function deleteStorePage(layer: StoreLayer, name: string, etag?: string): Promise<{ ok: true; name: string }> {
  assertWrites(layer);
  const hit = await find(layer, name);
  const { page } = await readHit(layer, hit);
  if (etag && etag !== page.etag) throw versionConflict();
  if (layer.personal === 'shared' && (legacyPersonalPage(hit.file.rel) || hit.migratedFrom)) throw notFound();
  // Drive can conditionally replace a file, but cannot conditionally unlink it.
  if (!page.etag) throw versionConflict();
  const receipt = joinFrontMatter(setFrontMatter(null, {
    name: hit.declaredName, type: page.type, migrated_from: hit.migratedFrom || undefined, memory_deleted: 'true',
  }), '');
  try {
    await volumeOps().write(layer.drive, hit.file.path, receipt, { overwrite: true, ifMatch: page.etag });
  } catch (error) {
    if (storageConflict(error)) throw versionConflict();
    throw error;
  }
  return { ok: true, name };
}

export async function storePageHistory(layer: StoreLayer, name: string) {
  // Versions can predate today's profile/preferences classification.
  if (layer.personal === 'shared') throw notFound();
  const hit = await find(layer, name);
  return pageHistory(layer, hit.file.rel, layer.store === 'me' && isFlat(hit.file.rel) && legacyPersonalPage(hit.migratedFrom) ? hit.migratedFrom : undefined);
}

export async function searchStores(layers: StoreLayer[], query: string): Promise<MemoryStoreSearchResult> {
  const q = query.toLowerCase();
  const listed = await Promise.all(layers.map(async (layer) => (await collect(layer)).filter((hit) => canSee(layer, hit) && hit.entry.status === 'current').map((hit) => ({ layer, hit }))));
  const files = listed.flat().sort((a, b) => b.hit.file.mtime - a.hit.file.mtime).slice(0, 300);
  const results = await mapWithConcurrency(files, 8, async ({ layer, hit }) => {
    // Re-check the fresh type before returning a search hit or its snippet.
    const parsed = parsePage(await textOf(layer, hit.file, false), hit.file.rel, null);
    const entry = { ...entryOf(layer.store, hit.file, parsed), name: hit.entry.name };
    if (isDeletedMemoryPage(parsed) || (layer.personal === 'shared' && !shareable(parsed)) || entry.status === 'superseded') return null;
    const inTitle = `${entry.name} ${entry.title}`.toLowerCase().includes(q);
    if (!inTitle && !`${entry.description}\n${parsed.body}`.toLowerCase().includes(q)) return null;
    return { inTitle, hit: { ...entry, store: layer.store, agent: layer.agent, snippet: snippetOf(parsed.body, query) } };
  });
  return { hits: results.filter((result) => result !== null).sort((a, b) => Number(b.inTitle) - Number(a.inTitle)).slice(0, 20).map(({ hit }) => hit) };
}
