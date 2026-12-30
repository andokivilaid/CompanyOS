import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGitCapture } from './mirror';

test('a failed git spawn is not a verified negative ancestry result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'git-capture-'));
  try {
    const result = await runGitCapture(
      ['merge-base', '--is-ancestor', 'a'.repeat(40), 'b'.repeat(40)],
      directory,
      null,
      { PATH: directory },
    );
    expect(result.exitCode).toBe(-1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
