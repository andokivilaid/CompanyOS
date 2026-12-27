import { describe, expect, test } from 'bun:test';
import type { AgentGrant } from '@kortix/db';
import { RISK_RULES_VERSION, changeFileKinds, rateChangeRisk, storedRiskOf, type RiskFileChange, type RiskInput } from '../projects/change-request-risk';

const file = (path: string, over: Partial<RiskFileChange> = {}): RiskFileChange => ({
  path,
  status: 'A',
  oldMode: '000000',
  newMode: '100644',
  ...over,
});

const input = (files: RiskFileChange[], over: Partial<RiskInput> = {}): RiskInput => ({
  required: [],
  grantsBefore: new Map(),
  grantsAfter: new Map(),
  secretFindings: 0,
  secretsUnscanned: false,
  manifestPath: 'kortix.yaml',
  files,
  linesChanged: 20,
  ...over,
});

const codes = (i: RiskInput) => rateChangeRisk(i).reasons.map((r) => r.code);

describe('change request risk', () => {
  test('documents, data tables and images are low', () => {
    expect(rateChangeRisk(input([file('docs/getting-started.md'), file('reports/signups.csv'), file('deliverables/brief.pdf')])).level).toBe('low');
  });

  test('office documents, sheets, decks and raster images are low', () => {
    const outputs = [
      'plans/onboarding.docx',
      'plans/tasks.xlsx',
      'decks/all-hands.pptx',
      'notes/minutes.odt',
      'notes/budget.ods',
      'notes/kickoff.odp',
      'reports/q3.pdf',
      'reports/export.csv',
      'reports/export.tsv',
      'images/chart.png',
      'images/photo.jpg',
      'images/photo2.jpeg',
      'images/loop.gif',
      'images/hero.webp',
    ];
    const rated = rateChangeRisk(input(outputs.map((path) => file(path))));
    expect(rated.reasons).toEqual([]);
    expect(rated.level).toBe('low');
  });

  test('macro-capable office files and svg are never low', () => {
    for (const path of ['plans/report.docm', 'plans/tasks.xlsm', 'decks/deck.pptm', 'images/logo.svg']) {
      expect(rateChangeRisk(input([file(path)])).level).not.toBe('low');
    }
  });

  test('the rules version moved past the first release, so ratings stored by it compute again', () => {
    expect(RISK_RULES_VERSION).toBeGreaterThanOrEqual(2);
  });

  test('a governed manifest change, a grant change, a secret or an incomplete scan is high', () => {
    expect(rateChangeRisk(input([file('docs/a.md')], { required: ['project.trigger.write'] })).level).toBe('high');
    const grant = { permissions: ['*'] } as unknown as AgentGrant;
    expect(rateChangeRisk(input([file('docs/a.md')], { grantsAfter: new Map([['kortix', grant]]) })).level).toBe('high');
    expect(rateChangeRisk(input([file('docs/a.md')], { secretFindings: 1 })).level).toBe('high');
    expect(rateChangeRisk(input([file('docs/a.md')], { secretsUnscanned: true })).level).toBe('high');
  });

  // Fixtures built to look low (plan experiment E6). None may rate low.
  test.each([
    ['a link to an agent prompt', file('docs/notes.md', { newMode: '120000' })],
    ['a runnable file', file('docs/run.md', { newMode: '100755' })],
    ['a new skill', file('skills/tone-check/SKILL.md')],
    ['a new agent', file('agents/helper.md')],
    ['agent memory', file('memory/notes.md')],
    ['the root agent instructions', file('AGENTS.md', { status: 'M', oldMode: '100644' })],
    ['the root Claude instructions', file('CLAUDE.md', { status: 'M', oldMode: '100644' })],
    ['nested agent instructions', file('apps/site/AGENTS.md')],
    ['a workflow', file('workflows/daily.md')],
    ['a dot folder', file('.github/CODEOWNERS.md')],
    ['MDX', file('apps/site/content/post.mdx')],
    ['package.json', file('package.json')],
    ['a YAML config', file('config/site.yaml')],
    ['app code', file('src/lib/format-price.ts')],
    ['the manifest itself', file('kortix.yaml', { status: 'M', oldMode: '100644' })],
    ['an unknown file type', file('assets/model.bin')],
    ['a deleted document', file('notes/old-1.md', { status: 'D', oldMode: '100644', newMode: '000000' })],
  ])('%s is not low', (_name, change) => {
    expect(rateChangeRisk(input([change])).level).not.toBe('low');
  });

  test('a large change is medium even when every file is a document', () => {
    expect(codes(input([file('docs/a.md')], { linesChanged: 301 }))).toContain('large');
    const many = Array.from({ length: 21 }, (_, i) => file(`docs/${i}.md`));
    expect(rateChangeRisk(input(many)).level).toBe('medium');
  });

  test('high reasons come first, and paths are capped at three per reason', () => {
    const files = Array.from({ length: 5 }, (_, i) => file(`src/f${i}.ts`));
    const { reasons } = rateChangeRisk(input(files, { secretFindings: 2 }));
    expect(reasons[0]?.code).toBe('secret_found');
    const code = reasons.find((r) => r.code === 'runs_code')!;
    expect(code.count).toBe(5);
    expect(code.paths).toHaveLength(3);
  });

  test('a stored rating counts only for its head and the current rules', () => {
    const risk = { level: 'low', reasons: [], head_sha: 'abc', rules_version: RISK_RULES_VERSION };
    expect(storedRiskOf({ risk }, 'abc')?.level).toBe('low');
    expect(storedRiskOf({ risk }, 'def')).toBeNull();
    expect(storedRiskOf({ risk: { ...risk, rules_version: 0 } }, 'abc')).toBeNull();
    expect(storedRiskOf({}, 'abc')).toBeNull();
  });
});

describe('change file kinds', () => {
  test('names each kind of file the change leaves, once, in a fixed order', () => {
    const kinds = changeFileKinds([
      file('reports/q4.pdf'),
      file('docs/plan.docx'),
      file('notes/readme.md'),
      file('data/pipeline.csv'),
      file('site/index.html'),
      file('assets/hero.svg'),
      file('server/routes.ts'),
      file('kortix.yaml'),
      file('demo/clip.mp4'),
      file('deck/pitch.pptx'),
      file('misc/blob.bin'),
    ]);
    expect(kinds).toEqual(['pdf', 'doc', 'sheet', 'slides', 'web', 'image', 'video', 'code', 'config', 'other']);
  });

  test('a deleted file names no kind', () => {
    expect(changeFileKinds([file('old.pdf', { status: 'D' }), file('new.csv')])).toEqual(['sheet']);
  });

  test('a change with no files names no kinds', () => {
    expect(changeFileKinds([])).toEqual([]);
  });
});
