import { describe, expect, it } from 'vitest';
import { readRepoFile } from '../src/fixtures/repo';

/**
 * The Dockerfile stages that compile the `kortix` CLI copy a fixed list of
 * workspace packages, then `bun install`. A CLI workspace dependency missing
 * from that list fails `bun install` ("Workspace dependency … not found"):
 * on 2026-12-09 `@kortix/agent-tunnel` failed every dev deploy at "Build API
 * image" until the stages copied it.
 */

const CLI_STAGES: ReadonlyArray<{ file: string; stage: string }> = [
  { file: 'apps/api/Dockerfile', stage: 'sandbox-cli' },
  { file: 'apps/sandbox/Dockerfile', stage: 'cli-builder' },
];

function workspaceDependencies(): string[] {
  const manifest = JSON.parse(readRepoFile('apps/cli/package.json')) as { dependencies?: Record<string, string> };
  return Object.entries(manifest.dependencies ?? {})
    .filter(([, version]) => version.startsWith('workspace:'))
    .map(([name]) => name);
}

function packageDir(name: string): string {
  const manifest = JSON.parse(readRepoFile(`packages/${name.replace('@kortix/', '')}/package.json`)) as { name: string };
  expect(manifest.name).toBe(name);
  return `packages/${name.replace('@kortix/', '')}`;
}

function stageText(file: string, stage: string): string {
  const text = readRepoFile(file);
  const start = text.search(new RegExp(`^FROM .* AS ${stage}$`, 'm'));
  expect(start, `${file} has no stage ${stage}`).toBeGreaterThanOrEqual(0);
  const rest = text.slice(start + 1);
  const next = rest.search(/^FROM /m);
  return next < 0 ? rest : rest.slice(0, next);
}

describe('every Dockerfile stage that compiles the CLI copies its workspace dependencies', () => {
  const deps = workspaceDependencies();
  it.each(CLI_STAGES)('$file $stage', ({ file, stage }) => {
    const text = stageText(file, stage);
    for (const name of deps) {
      const dir = packageDir(name);
      expect(text, `${file} ${stage} must COPY ${dir}`).toContain(`COPY ${dir} ./${dir}`);
    }
  });
});
