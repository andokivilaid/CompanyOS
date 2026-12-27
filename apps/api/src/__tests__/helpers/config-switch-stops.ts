/**
 * The switch of `config_volume` to on, stopped at every write it sends to
 * storage: one test per write, split over four files that each run a quarter
 * (`integration-config-switch-stops-<n>.test.ts`). Every stop leaves the flag
 * off, and the next try ends with every file, a commit pushed in between
 * included.
 */
import { expect, test } from 'bun:test';
import { platinum } from './config-import';
import { gitWorkspace, isOn, pushNow, writeConfigVolume } from './config-switch';
import { CONFIG } from './one-tree-switch';
import { configFiles, folderFiles } from './repo-sync';

const FILES = { ...CONFIG, 'README.md': '# Synthetic\n', 'docs/guide.md': '# Guide\n' };
/** More than the switch sends: a test past its last write ends as a switch that ran. */
const WRITES = 12;

export function stopTests(shard: number): void {
  for (let nth = shard; nth < WRITES; nth += 4) {
    for (const when of ['before', 'after'] as const) {
      test(`stopped ${when} storage write ${nth} lands: git serves, and the next try has every file`, async () => {
        const ws = await gitWorkspace(FILES);
        platinum.goOn();
        // Storage names no author, as production does.
        platinum.anonymous = true;
        platinum.stopAt = (write) => (write === nth ? when : null);
        const ran = writeConfigVolume(ws.projectId, true).then(() => 'ran' as const);
        const ended = await Promise.race([ran, platinum.stopped.promise.then(() => 'stopped' as const)]);
        platinum.goOn();
        if (nth < 4) expect(ended).toBe('stopped');
        if (ended === 'ran') return;
        expect(await isOn(ws.projectId)).toBe(false);
        pushNow(ws, { 'docs/guide.md': '# Guide, later\n', 'workflows/daily.md': '# Daily, later\n' });
        await writeConfigVolume(ws.projectId, true);
        expect(await folderFiles(ws.projectId)).toEqual({ 'README.md': '# Synthetic\n', 'docs/guide.md': '# Guide, later\n' });
        const config = await configFiles(ws.projectId);
        expect(config['workflows/daily.md']).toBe('# Daily, later\n');
        expect(Object.keys(config)).toContain('agents/writer.yaml');
      });
    }
  }
}
