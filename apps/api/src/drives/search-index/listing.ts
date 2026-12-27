import { logger } from '../../lib/logger';
import { logWindowDecision } from '../../shared/log-window';
import { type DriveVolume, type VolumeEntry, isKortixInternalPath, listVolumeFilesPage } from '../volumes';
import { baseName } from './extract';
/** Preserve the bounded search coverage; diagnostics do not change the indexing budget. */
export const MAX_INDEX_ENTRIES = 50_000;
const FOLDER_MARKER = '.keep';

/** The volume's entries at `head`, at most {@link MAX_INDEX_ENTRIES}, folder markers and symlinks left out. */
export async function listAtHead(volume: DriveVolume, head: string | null): Promise<{ entries: VolumeEntry[]; truncated: boolean }> {
  const entries: VolumeEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await listVolumeFilesPage(volume, '/', {
      recursive: true,
      cursor,
      signal: AbortSignal.timeout(60_000),
      ...(head ? { at: head } : {}),
    });
    for (const e of page.entries) {
      if (e.type === 'symlink' || baseName(e.path) === FOLDER_MARKER || !e.path.startsWith('/') || isKortixInternalPath(e.path)) continue;
      // Look ahead to one more eligible entry: exactly the ceiling is complete.
      if (entries.length === MAX_INDEX_ENTRIES) {
        const { log, suppressed } = logWindowDecision(`drive-index-cap:${volume.region}:${volume.name}`, Date.now());
        if (log) logger.info('[drive-index] search entry ceiling reached; additional entries remain unindexed', { maxEntries: MAX_INDEX_ENTRIES, suppressed });
        return { entries, truncated: true };
      }
      entries.push(e);
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return { entries, truncated: false };
}

