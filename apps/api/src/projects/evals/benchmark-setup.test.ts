import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const pinExit of [0, 42]) {
  test(`workspace default setup persists the grader's agent pin and propagates exit ${pinExit}`, () => {
    const bin = mkdtempSync(join(tmpdir(), 'eval-model-pin-'));
    try {
      const state = join(bin, 'models.json');
      writeFileSync(state, JSON.stringify({ agentDefaults: {} }));
      writeFileSync(join(bin, 'kortix'), `#!/bin/bash
if [[ "$*" != "agents model support-replies deepseek-v4.1-flash" ]]; then exit 64; fi
if [[ "${pinExit}" != "0" ]]; then exit ${pinExit}; fi
printf '%s' '{"agentDefaults":{"support-replies":"kortix/deepseek-v4.1-flash"}}' > "$MODEL_STATE"
`, { mode: 0o755 });
      const setup = new URL('../../../../../evals/my-kortix/workspace-default-model/steps/switch/workdir/setup.sh', import.meta.url);
      const result = Bun.spawnSync(['bash', setup.pathname], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, MODEL_STATE: state },
      });
      expect(result.exitCode).toBe(pinExit);
      expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({
        agentDefaults: pinExit === 0 ? { 'support-replies': 'kortix/deepseek-v4.1-flash' } : {},
      });
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
}

for (const task of ['fact-agent-access', 'workspace-inventory-truthful']) {
  for (const installExit of [0, 42]) {
    test(`${task} exits ${installExit} when connector installation exits ${installExit}`, () => {
      const bin = mkdtempSync(join(tmpdir(), 'eval-setup-'));
      try {
        writeFileSync(join(bin, 'kortix'), `#!/bin/bash
  if [[ "$1 $2 $3" == "connectors catalog install" ]]; then exit ${installExit}; fi
  if [[ "$1 $2" == "triggers add" ]]; then echo trigger.abc123; fi
  exit 0
  `, { mode: 0o755 });
        const setup = new URL(`../../../../../evals/my-kortix/${task}/steps/ask/workdir/setup.sh`, import.meta.url);
        const result = Bun.spawnSync(['bash', setup.pathname], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        });
        expect(result.exitCode).toBe(installExit);
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    });
  }
}
