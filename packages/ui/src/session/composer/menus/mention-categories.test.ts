import { describe, expect, test } from 'bun:test';

import { availableMentionCategories, categoryTrigger, parseMentionQuery } from './mention-categories';
import { buildMentionSections } from './menu-items';

const all = availableMentionCategories({ space: false, drive: true, project: true, goals: true });

describe('mention categories', () => {
  test('a composer with Drive and a project offers every category', () => {
    expect(all).toEqual(['files', 'drive', 'skills', 'artifacts', 'apps', 'goals', 'review', 'sessions', 'agents', 'people']);
  });

  test('no Drive and no project drops Drive, artifacts, Apps and People', () => {
    expect(availableMentionCategories({ space: false, drive: false, project: false })).toEqual([
      'files',
      'skills',
      'sessions',
      'agents',
    ]);
  });

  test('Goals are offered only where the workspace has them on', () => {
    expect(availableMentionCategories({ space: false, drive: true, project: true })).not.toContain('goals');
  });

  test('`files:read` scopes to files and searches the rest', () => {
    expect(parseMentionQuery('files:read', all)).toEqual({ category: 'files', rest: 'read' });
  });

  test('an unknown prefix is a plain search', () => {
    expect(parseMentionQuery('foo:bar', all)).toEqual({ category: null, rest: 'foo:bar' });
  });

  test('a category types its trigger', () => {
    expect(categoryTrigger('skills')).toBe('@skills:');
  });
});

describe('buildMentionSections with categories', () => {
  const base = {
    agents: [],
    sessions: [],
    files: ['docs/a.md'],
    currentSessionId: undefined,
    skills: [{ name: 'billing', description: 'Plans and credits' }],
    artifacts: [{ title: 'Q3 report', path: 'reports/q3', description: null }],
    apps: [{ name: 'Tracker', url: 'https://tracker.example.test' }],
    categories: all,
  };

  test('a bare @ lists the categories only', () => {
    const sections = buildMentionSections({ ...base, query: '' });
    expect(sections).toHaveLength(1);
    expect(sections[0].items.map((row) => [row.kind, row.value])).toEqual(all.map((id) => ['category', id]));
  });

  test('a scope lists that one category under its own heading', () => {
    const sections = buildMentionSections({ ...base, query: '', scope: 'skills', categoryLabel: () => 'Skills' });
    expect(sections.map((s) => s.kind)).toEqual(['skill']);
    expect(sections[0].heading).toBe('Skills');
    expect(sections[0].items[0]).toMatchObject({ label: 'billing', detail: 'Plans and credits' });
  });

  test('a person row shows the name and sends the email', () => {
    const sections = buildMentionSections({
      ...base,
      query: '',
      scope: 'people',
      people: [{ userId: 'u-1', name: 'Ana Lima', token: 'ana@example.test', email: 'ana@example.test' }],
    });
    expect(sections[0].items[0]).toMatchObject({ kind: 'person', label: 'Ana Lima', value: 'ana@example.test' });
  });

  test('an App row carries its name and URL as the text it sends', () => {
    const sections = buildMentionSections({ ...base, query: '', scope: 'apps' });
    expect(sections[0].items[0]).toMatchObject({ kind: 'app', label: 'Tracker', value: 'Tracker (https://tracker.example.test)' });
  });

  test('a typed word searches files, skills, artifacts and Apps together', () => {
    const sections = buildMentionSections({
      ...base,
      files: ['docs/readme.md'],
      skills: [{ name: 'release' }],
      query: 'e',
    });
    expect(sections.map((s) => s.kind)).toEqual(['artifact', 'app', 'skill', 'file']);
  });
});

describe('artifact and App chips on the wire', () => {
  test('an artifact chip shows its title and sends its path as a file reference; an App sends no reference', async () => {
    const { collectMentions } = await import('../editor/serialize');
    const mentions = collectMentions([
      { type: 'mention', attrs: { kind: 'artifact', label: 'Q3 report', value: 'reports/q3', artifactId: 'a1' } },
      { type: 'mention', attrs: { kind: 'app', label: 'Tracker', value: 'Tracker (https://tracker.example.test)' } },
    ]);
    expect(mentions).toEqual([{ kind: 'file', label: 'reports/q3', artifact: { id: 'a1', title: 'Q3 report' } }]);

    // The agent gets the id: a tab, a post and `kortix artifacts` all need it. The header still strips.
    const { appendMentionRefs } = await import('../../../internal/lib/project-preamble');
    const sent = appendMentionRefs('add @Q3 report to the tabs', mentions);
    expect(sent).toContain('<file_ref path="reports/q3" name="Q3 report" artifact="a1" />');
    expect(sent).toContain('`kortix artifacts cat <id>`');
    const { parseReply } = await import('../../../workspace/bots/bot-conversation-items');
    expect(parseReply(sent)).toEqual({ quote: null, text: 'add @Q3 report to the tabs' });
    expect(parseReply(`<reply_context>The page</reply_context>\n${sent}`)).toEqual({ quote: 'The page', text: 'add @Q3 report to the tabs' });
  });
});

describe('chip colours', () => {
  test('a person chip is chalk ink (deep in light, bright in dark) on a tint of the same chalk, with no glyph', async () => {
    const { chipVisual } = await import('../../thread/mention-chip');
    const visual = chipVisual('person', 'Marko', 'marko');
    expect(visual.iconPath).toBeNull();
    expect(visual.style?.color).toMatch(/^light-dark\(hsl\(.* 36%\), hsl\(.* 74%\)\)$/);
    expect(visual.style?.backgroundColor).toBe(`color-mix(in oklab, ${visual.style?.color} 14%, transparent)`);
  });

  test('a skill chip wears the lightning glyph', async () => {
    const { chipVisual } = await import('../../thread/mention-chip');
    expect(chipVisual('command', 'billing').iconPath).toStartWith('M215.79');
  });

  test('a session chip keeps its colour once sent: the composer knows its id, the message only its title', async () => {
    const { chipVisual } = await import('../../thread/mention-chip');
    expect(chipVisual('session', 'Fix the parser', 'ses_abc').iconColor).toBe(
      chipVisual('session', 'Fix the parser').iconColor,
    );
  });
});

describe('nameFromEmail', () => {
  test('turns the local part into words', async () => {
    const { nameFromEmail } = await import('./mention-menu');
    expect(nameFromEmail('jay.suthar@example.test')).toBe('Jay Suthar');
    expect(nameFromEmail('raju@example.test')).toBe('Raju');
  });
});

describe('goals', () => {
  test('@goals: lists goals by title, and a chip sends the title as text', async () => {
    const sections = buildMentionSections({
      agents: [], sessions: [], files: [], currentSessionId: undefined, categories: all, query: 'launch', scope: 'goals',
      goals: [{ goalId: 'g-1', title: 'Launch the site' }, { goalId: 'g-2', title: 'Hire a designer' }],
    });
    expect(sections[0].items.map((row) => [row.kind, row.label, row.value])).toEqual([['goal', 'Launch the site', 'g-1']]);
    const { goalText } = await import('../editor/mention-node');
    const { collectMentions } = await import('../editor/serialize');
    expect(goalText('Launch the site')).toBe('goal "Launch the site"');
    expect(collectMentions([{ type: 'mention', attrs: { kind: 'goal', label: 'Launch the site', value: 'g-1' } }])).toEqual([]);
  });
});

describe('change requests', () => {
  test('@review: lists open change requests by number and title', () => {
    const sections = buildMentionSections({
      agents: [],
      sessions: [],
      files: [],
      currentSessionId: undefined,
      categories: all,
      query: '',
      scope: 'review',
      changeRequests: [{ number: 12, title: 'Fix the billing page' }],
    });
    expect(sections[0].items[0]).toMatchObject({ kind: 'review', label: 'Fix the billing page', value: '12' });
  });

  test('a change-request chip reads #12 Title and sends a plain-text reference', async () => {
    const { chipText } = await import('../../thread/mention-chip');
    const { reviewText } = await import('../editor/mention-node');
    expect(chipText('review', 'Fix the billing page', '12')).toBe('#12 Fix the billing page');
    expect(reviewText('12', 'Fix the billing page')).toBe('change request #12 (Fix the billing page)');
  });
});
