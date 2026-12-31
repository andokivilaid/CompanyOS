import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { runWithContext } from '../../lib/request-context';
import { formatStageEntries, stageSnapshot } from '../../lib/server-timing';
import { requestTimingLogField } from '../../lib/request-log-level';
import { refreshMirror } from './mirror';
import { getBranchDiff, getDiffBetweenShas } from './merge';
import { createPartialStoreFixture, type PartialStoreFixture } from './__tests__/partial-store-fixture';

let fixture: PartialStoreFixture | undefined;
afterEach(async () => { await fixture?.cleanup(); });

test('cold and warm diff reads attribute refresh, object hydration and diff commands without naming content', async () => {
  fixture = await createPartialStoreFixture({ 'kortix.yaml': 'name: synthetic\n', 'notes.md': 'before\n' });
  const baseSha = await fixture.push({}, 'base');
  const headSha = await fixture.push({ 'notes.md': 'after\n' }, 'head', 'feature');
  const project = fixture.project;
  for (const [phase, read] of [
    ['cold', () => getBranchDiff(project, 'main', 'feature')],
    ['warm', () => getDiffBetweenShas(project, baseSha, headSha)],
  ] as const) {
    await runWithContext('GET', '/synthetic/diff', async () => {
      const diff = await read();
      expect(diff.files.map((file) => file.path)).toEqual(['notes.md']);
      expect(diff.patch).toContain('+after');
      const stages = stageSnapshot();
      // Two recorded commits the store holds never change: their diff asks the upstream nothing.
      expect(stages.git_refresh?.count).toBe(phase === 'cold' ? 1 : undefined);
      if (phase === 'cold') expect(stages.git_objects?.count).toBeGreaterThan(0);
      else expect(stages.git_objects).toBeUndefined();
      expect(stages.git_diff?.count).toBe(3);
      const rendered = formatStageEntries(stages).join(',');
      expect(rendered).not.toContain('notes');
      expect(rendered).not.toContain(project.projectId);
      expect(rendered).not.toContain(headSha);
    });
  }
  expect(stageSnapshot()).toEqual({});
});

test('a joining reader reports an active mirror wait in the deadline log snapshot, not another refresh', async () => {
  fixture = await createPartialStoreFixture({ 'kortix.yaml': 'name: synthetic\n' });
  const project = fixture.project;
  const mirror = await refreshMirror(project, true);
  let entered = () => {};
  let release = () => {};
  const paused = new Promise<void>((resolve) => { entered = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  const original = fs.utimes;
  let first = true;
  const touch = spyOn(fs, 'utimes').mockImplementation(async (...args) => {
    if (first && args[0] === mirror) {
      first = false;
      entered();
      await resume;
    }
    return original(...args);
  });
  const owner = refreshMirror(project, true);
  try {
    await paused;
    await runWithContext('GET', '/synthetic/diff', async () => {
      const joined = refreshMirror(project, true);
      // The read checks the disk before it joins the lock the owner holds.
      let log = requestTimingLogField(25_000, 503);
      for (let turn = 0; turn < 200 && !log?.includes('git_wait;dur='); turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        log = requestTimingLogField(25_000, 503);
      }
      expect(log).toContain('git_wait;dur=');
      expect(log).not.toContain('git_refresh;dur=');
      release();
      expect(await joined).toBe(mirror);
      expect(stageSnapshot().git_wait?.count).toBe(1);
    });
  } finally {
    release();
    await owner;
    touch.mockRestore();
  }
});
