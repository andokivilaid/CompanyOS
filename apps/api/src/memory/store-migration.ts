import { createHash } from 'node:crypto';
import { MyKortixMemoryNameSchema, MY_KORTIX_MEMORY_LIMITS } from '@kortix/api-contract';
import { oneLine } from '../drives/folders';
import { DriveStorageError } from '../drives/volumes';
import { isDeletedMemoryPage, isPageRel, layerFiles, parsePage, slugOf } from './files';
import { joinFrontMatter, setFrontMatter } from './front-matter';
import { assertWrites, notFound } from './layers';
import { nameOf, pageString } from './page-names';
import { legacyPersonalPage, type StoreLayer } from './stores';
import { volumeOps } from './volume-ops';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/** Copy the legacy per-agent files into the person's v2 store. Sources remain for rollback. */
export async function migratePersonalStore(layer: StoreLayer, dryRun: boolean) {
  if (layer.store !== 'me' || layer.personal !== 'private') throw notFound();
  assertWrites(layer);
  const { pages } = await layerFiles(layer);
  const roots = pages.filter(({ rel }) => !rel.includes('/'));
  const legacy = pages.filter(({ rel }) => legacyPersonalPage(rel))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const occupied = new Set(roots.map(({ rel }) => slugOf(rel.slice(0, -3))));
  const copied = new Set<string>();
  let count = roots.length;
  // Read the explicit receipts rather than assuming a same-named page is ours.
  for (const root of roots) {
    const read = await volumeOps().read(layer.drive, root.path);
    if (!read) continue;
    const page = parsePage(read.text, root.rel, null);
    if (isDeletedMemoryPage(page)) count--;
    occupied.add(nameOf(page, root.rel));
    const from = pageString(page, 'migrated_from');
    if (from) copied.add(from);
  }
  const report: { source: string; destination: string | null; sha256: string; outcome: 'copy' | 'copied' | 'already_copied' | 'full' | 'conflict' }[] = [];
  for (const file of legacy) {
    const read = await volumeOps().read(layer.drive, file.path);
    if (!read) continue;
    const page = parsePage(read.text, file.rel, null);
    if (isDeletedMemoryPage(page)) continue;
    const hash = digest(read.text);
    if (copied.has(file.rel) || count >= MY_KORTIX_MEMORY_LIMITS.pages) {
      report.push({ source: file.rel, destination: null, sha256: hash, outcome: copied.has(file.rel) ? 'already_copied' : 'full' });
      continue;
    }
    const folder = file.rel.split('/')[0] ?? '';
    const base = nameOf(page, file.rel) || `page-${hash.slice(0, 8)}`;
    const suffix = slugOf(folder).slice(0, 24).replace(/-+$/, '') || 'legacy';
    const withSuffix = (ending: string) => `${base.slice(0, 63 - ending.length).replace(/-+$/, '')}-${ending}`;
    let name = occupied.has(base) || !isPageRel(`${base}.md`) ? withSuffix(suffix) : base;
    if (occupied.has(name)) name = withSuffix(`${suffix}-${digest(file.rel).slice(0, 12)}`);
    if (occupied.has(name) || !MyKortixMemoryNameSchema.safeParse(name).success) {
      report.push({ source: file.rel, destination: null, sha256: hash, outcome: 'conflict' });
      continue;
    }
    occupied.add(name);
    count++;
    const destination = `${name}.md`;
    const text = joinFrontMatter(setFrontMatter(page.split.entries, {
      // A collision changes the destination filename, not the public address.
      name: base, description: oneLine(pageString(page, 'description') || page.summary || page.title).slice(0, MY_KORTIX_MEMORY_LIMITS.description_chars),
      migrated_from: file.rel,
    }), page.split.content);
    let outcome: (typeof report)[number]['outcome'] = dryRun ? 'copy' : 'copied';
    if (!dryRun) {
      try {
        await volumeOps().write(layer.drive, `${layer.root}/${destination}`, text, { overwrite: false });
      } catch (error) {
        if (!(error instanceof DriveStorageError && error.status === 409)) throw error;
        outcome = 'conflict';
      }
    }
    report.push({ source: file.rel, destination, sha256: hash, outcome });
  }
  return { dry_run: dryRun, scanned: report.length, pages: report };
}
