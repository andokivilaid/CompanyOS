import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every evals/my-kortix grader imports its own copy of kx.py (Harbor ships only the task folder).
// A copy that missed a sync scores differently: on dev two single-step tasks kept the old
// finalize, so a judged 0.8 passed the step and failed the trial.
const ROOT = join(__dirname, '../../evals/my-kortix');

function copies(): string[] {
  const out: string[] = [];
  for (const task of readdirSync(ROOT, { withFileTypes: true })) {
    if (!task.isDirectory() || task.name.startsWith('_')) continue;
    const top = join(ROOT, task.name, 'tests/kx.py');
    if (existsSync(top)) out.push(top);
    const steps = join(ROOT, task.name, 'steps');
    if (!existsSync(steps)) continue;
    for (const step of readdirSync(steps)) {
      const file = join(steps, step, 'tests/kx.py');
      if (existsSync(file)) out.push(file);
    }
  }
  return out;
}

describe('evals/my-kortix kx.py copies', () => {
  it('every task and step carries the same kx.py as _shared', () => {
    const shared = readFileSync(join(ROOT, '_shared/kx.py'), 'utf8');
    const found = copies();
    expect(found.length).toBeGreaterThan(0);
    const stale = found.filter((file) => readFileSync(file, 'utf8') !== shared).map((file) => file.slice(ROOT.length + 1));
    expect(stale).toEqual([]);
  });
});
