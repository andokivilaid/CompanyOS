/**
 * Every manifest writer saves a multi-line string as a literal block (`|`):
 * each line as typed, no line folded, so a person can edit a prompt in the
 * file. The data round-trips exactly. A string a literal block cannot hold is
 * quoted by the `yaml` library itself.
 */
import { describe, expect, test } from 'bun:test';
import { parse, stringify } from 'yaml';
import { MANIFEST_DOCUMENT_OPTIONS, MANIFEST_YAML_OPTIONS, parseManifestText, serializeManifestObject } from '../format.ts';
import { fixManifestText, rewriteManifestText } from '../deprecations.ts';
import { renderManifest } from '../legacy.ts';

const LONG = 'You are a careful reviewer. Read every line of the diff and write one short, precise comment for each problem you find.';

/** Prompts a person writes, and the edge cases of a literal block. */
const PROMPTS: Record<string, string> = {
  'long lines and paragraphs': `You are a helper.\n\n${LONG}\nSign off with your name.\n`,
  'no final newline': 'line one\nline two',
  'trailing spaces': 'line one   \nline two  \nend\n',
  tabs: '\tstarts with a tab\ninner\t\ttabs\n',
  'leading blank lines': '\n\nstarts after two blank lines\n',
  'leading spaces': '  indented first line\nnext\n',
  '# lines': '# Heading\n## Subheading\ntext # not a comment\n',
  'document markers': '---\nfront: matter\n---\nbody\n...\n',
  'code fence': '```ts\nconst x = 1;\n```\n',
  'kept trailing blank lines': 'ends with blank lines\n\n\n',
  'quotes and indicators': '"double" and \'single\' and key: value\n- a list item\n> a quote\n| a pipe\n',
};

/** Prompts a literal block cannot hold: the library quotes them. */
const QUOTED: Record<string, string> = {
  'spaces after the last line break': 'last line\n   ',
  'carriage returns': 'windows\r\nline endings\r\n',
};

describe('serializeManifestObject', () => {
  test('writes a multi-line prompt as a literal block, every line as typed', () => {
    const text = serializeManifestObject({ agents: { reviewer: { prompt: PROMPTS['long lines and paragraphs'] } } });
    expect(text).toBe(['agents:', '  reviewer:', '    prompt: |', '      You are a helper.', '', `      ${LONG}`, '      Sign off with your name.', ''].join('\n'));
  });

  test('a long one-line string stays on one line', () => {
    expect(serializeManifestObject({ agents: { reviewer: { description: LONG } } })).toBe(`agents:\n  reviewer:\n    description: ${LONG}\n`);
  });

  for (const [name, prompt] of Object.entries(PROMPTS)) {
    test(`literal block, exact round trip: ${name}`, () => {
      const manifest = { agents: { reviewer: { prompt, tools: '*' } }, triggers: [{ slug: 'daily', cron: '0 9 * * *', prompt }] };
      const text = serializeManifestObject(manifest);
      expect(text).toMatch(/\n {4}prompt: \|/);
      expect(text).not.toMatch(/prompt: >/);
      expect(parse(text)).toEqual(manifest);
      expect(parseManifestText(text)).toEqual(manifest);
    });
  }

  for (const [name, prompt] of Object.entries(QUOTED)) {
    test(`the library double-quotes it, exact round trip: ${name}`, () => {
      const manifest = { agents: { reviewer: { prompt } } };
      const text = serializeManifestObject(manifest);
      expect(text).toMatch(/\n {4}prompt: "/);
      expect(parse(text)).toEqual(manifest);
    });
  }

  test('MANIFEST_YAML_OPTIONS never writes an alias', () => {
    const shared = ['github'];
    const text = serializeManifestObject({ agents: { a: { connectors: shared }, b: { connectors: shared } } });
    expect(text).not.toContain('&');
    expect(MANIFEST_YAML_OPTIONS).toEqual({ aliasDuplicateObjects: false, blockQuote: 'literal', lineWidth: 0 });
  });
});

describe('renderManifest (a converted legacy manifest)', () => {
  test('writes a prompt as a literal block and adds no line inside it', () => {
    const prompt = `First line.\n\n${LONG}\n`;
    const text = renderManifest({ agents: { reviewer: { prompt }, writer: { prompt } } }, false);
    expect(text).toContain(`    prompt: |\n      First line.\n\n      ${LONG}\n`);
    expect(parse(text)).toEqual({ agents: { reviewer: { prompt }, writer: { prompt } } });
  });
});

describe('the comment-keeping write path', () => {
  const SOURCE = [
    '# Agents of this workspace.',
    'agents:',
    '  reviewer:',
    '    # The review prompt.',
    '    prompt: short',
    '    tools: "*"',
    '',
  ].join('\n');

  test('rewriteManifestText writes an edited prompt as a literal block and keeps comments', () => {
    const prompt = PROMPTS['long lines and paragraphs']!;
    const text = rewriteManifestText(SOURCE, { agents: { reviewer: { prompt, tools: '*' } } });
    expect(text).toBe(
      ['# Agents of this workspace.', 'agents:', '  reviewer:', '    # The review prompt.', '    prompt: |', '      You are a helper.', '', `      ${LONG}`, '      Sign off with your name.', '    tools: "*"', ''].join('\n'),
    );
  });

  for (const [name, prompt] of Object.entries({ ...PROMPTS, ...QUOTED })) {
    test(`rewriteManifestText round-trips exactly: ${name}`, () => {
      const desired = { agents: { reviewer: { prompt, tools: '*' } } };
      const text = rewriteManifestText(SOURCE, desired);
      expect(text).not.toBeNull();
      expect(text!).not.toMatch(/prompt: >/);
      expect(parse(text!)).toEqual(desired);
    });
  }

  test('a folded prompt an earlier save wrote is saved again as a literal block, same text', () => {
    const prompt = PROMPTS['long lines and paragraphs']!;
    // What serializeManifestObject wrote before: `>`, re-wrapped at 80 columns, blank lines doubled.
    const folded = stringify({ agents: { reviewer: { prompt, tools: '*' }, writer: { prompt: 'Write.', tools: '*' } } }, { aliasDuplicateObjects: false });
    expect(folded).toContain('    prompt: >\n      You are a helper.\n\n\n');
    const desired = { agents: { reviewer: { prompt, tools: '*' }, writer: { prompt: 'Write notes.', tools: '*' } } };
    const text = rewriteManifestText(folded, desired);
    expect(text).toBe(
      ['agents:', '  reviewer:', '    prompt: |', '      You are a helper.', '', `      ${LONG}`, '      Sign off with your name.', '    tools: "*"', '  writer:', '    prompt: Write notes.', '    tools: "*"', ''].join('\n'),
    );
    expect(parse(text!)).toEqual(desired);
    expect(MANIFEST_DOCUMENT_OPTIONS).toEqual({ blockQuote: 'literal', lineWidth: 0, flowCollectionPadding: false });
  });

  test('fixManifestText keeps a literal prompt with long lines byte for byte while it rewrites a deprecated key', () => {
    const source = ['agents:', '  reviewer:', '    prompt: |', '      You are a helper.', `      ${LONG}`, '    disable: true', ''].join('\n');
    const { text, fixed } = fixManifestText(source);
    expect(fixed.length).toBeGreaterThan(0);
    expect(text).toContain(['    prompt: |', '      You are a helper.', `      ${LONG}`, ''].join('\n'));
    expect(text).not.toContain('disable:');
  });
});
