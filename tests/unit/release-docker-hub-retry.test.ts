import { describe, expect, it } from 'vitest';
import { readRepoFile as read } from '../src/fixtures/repo';

/**
 * Docker Hub answers 429 to a logged-in runner when the account's pull limit is
 * spent. A release step that does not retry then stops the release with every
 * image already published (2026-12-09, 2026-12-11, 2026-12-20).
 */
const CALL = /docker (?:pull|buildx imagetools (?:inspect|create))\b/;

/** Every line that calls Docker Hub outside `hub` and outside a 30/60/120 s loop. */
function bareCalls(yaml: string): string[] {
  const lines = yaml.split('\n');
  return lines.flatMap((line, i) => {
    if (/^\s*#/.test(line) || !CALL.test(line)) return [];
    if (/\bhub docker /.test(line)) return [];
    if (/^\s*for pause in 30 60 120 0; do$/.test(lines[i - 1] ?? '')) return [];
    return [`${i + 1}: ${line.trim()}`];
  });
}

describe('release workflows retry every Docker Hub call', () => {
  it.each([
    '.github/workflows/deploy-prod.yml',
    '.github/workflows/deploy-staging.yml',
    '.github/workflows/promote-self-host-stable.yml',
  ])('%s', (file) => {
    const yaml = read(file);
    expect(yaml).toMatch(CALL);
    expect(bareCalls(yaml)).toEqual([]);
  });

  it('defines `hub` in every step that uses it', () => {
    for (const file of ['deploy-prod.yml', 'deploy-staging.yml', 'promote-self-host-stable.yml']) {
      const steps = read(`.github/workflows/${file}`).split(/^ {6}- /m);
      for (const step of steps.filter((s) => /\bhub docker /.test(s))) {
        expect(step, `${file}: ${step.split('\n')[0]}`).toMatch(/^ {10}hub\(\) \{$/m);
      }
    }
  });
});
