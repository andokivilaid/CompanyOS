import { describe, expect, test } from 'bun:test';

import { composeDocTabs, docHeadingTitle, parseDocTabs } from './doc-tabs';

describe('doc tabs', () => {
  test('a plain doc is one tab and composes back byte for byte', () => {
    const text = '# Plan\n\nSome text.\n\n- a\n- b\n';
    const parsed = parseDocTabs(text);
    expect(parsed).toEqual({ show: false, tabs: [{ name: 'Tab 1', markdown: text }] });
    expect(composeDocTabs(parsed)).toBe(text);
  });

  test('an empty doc stays empty', () => {
    expect(composeDocTabs(parseDocTabs(''))).toBe('');
  });

  test('several tabs round-trip, with the show flag', () => {
    const doc = {
      show: true,
      tabs: [
        { name: 'Overview', markdown: '# Hello\n\nText.\n' },
        { name: 'Notes "draft"', markdown: '' },
        { name: 'Tab 3', markdown: '- one\n' },
      ],
    };
    const text = composeDocTabs(doc);
    expect(text.startsWith('<!-- kortix:tabs show -->\n<!-- kortix:tab "Overview" -->\n\n# Hello')).toBe(true);
    expect(parseDocTabs(text)).toEqual(doc);
    expect(composeDocTabs(parseDocTabs(text))).toBe(text);
  });

  test('one named tab keeps its marker', () => {
    const text = composeDocTabs({ show: false, tabs: [{ name: 'Brief', markdown: 'x\n' }] });
    expect(text).toBe('<!-- kortix:tab "Brief" -->\n\nx\n');
    expect(parseDocTabs(text).tabs[0]!.name).toBe('Brief');
  });

  test('an indented code block at the start of a tab keeps its indent', () => {
    const doc = { show: false, tabs: [{ name: 'Tab 1', markdown: 'x\n' }, { name: 'Code', markdown: '    const a = 1;\n' }] };
    expect(parseDocTabs(composeDocTabs(doc))).toEqual(doc);
  });

  test('a marker inside a code fence is code, and CRLF files keep their tabs', () => {
    const fenced = '# Doc\n\n```\n<!-- kortix:tab "A" -->\n```\n';
    expect(parseDocTabs(fenced).tabs).toHaveLength(1);
    expect(parseDocTabs('<!-- kortix:tab "A" -->\r\nx\r\n<!-- kortix:tab "B" -->\r\ny\r\n').tabs.map((t) => t.name)).toEqual(['A', 'B']);
  });

  test('a tab whose code fence is left open does not swallow the next tab', () => {
    const doc = { show: false, tabs: [{ name: 'A', markdown: '```\ncode\n' }, { name: 'B', markdown: 'b\n' }] };
    expect(parseDocTabs(composeDocTabs(doc)).tabs.map((t) => t.name)).toEqual(['A', 'B']);
    // A fence line with text after it does not close the fence: the marker inside stays code.
    expect(parseDocTabs('```\n``` not a close\n<!-- kortix:tab "X" -->\n```\n').tabs).toHaveLength(1);
  });

  test('text before the first marker joins the first tab', () => {
    const parsed = parseDocTabs('intro\n<!-- kortix:tab "A" -->\nbody\n');
    expect(parsed.tabs).toEqual([{ name: 'A', markdown: 'intro\n\nbody\n' }]);
  });

  test('a marker inside a code fence line with other text is not a marker', () => {
    const text = 'see `<!-- kortix:tab "A" -->` here\n';
    expect(parseDocTabs(text).tabs).toHaveLength(1);
  });
});

describe('docHeadingTitle', () => {
  test('reads the first heading, without marks', () => {
    expect(docHeadingTitle('# The **Q3** plan\n\ntext')).toBe('The Q3 plan');
    expect(docHeadingTitle('<!-- kortix:tab "A" -->\n\n# [Brief](https://x.test)\n')).toBe('Brief');
    expect(docHeadingTitle('# Learn C# with snake_case and _style_ ##\n')).toBe('Learn C# with snake_case and style');
    expect(docHeadingTitle('# Cost * quantity, `x` and ~~old~~\n')).toBe('Cost * quantity, x and old');
    expect(docHeadingTitle('# \\*Draft\\* v2\n')).toBe('*Draft* v2');
  });
  test('no title when the first line is not a level-1 heading', () => {
    expect(docHeadingTitle('Intro\n# Later')).toBeNull();
    expect(docHeadingTitle('## Sub\n')).toBeNull();
    expect(docHeadingTitle('#\n\n')).toBeNull();
    expect(docHeadingTitle('')).toBeNull();
    expect(docHeadingTitle('<!-- kortix:tab "A" -->\n<!-- kortix:tab "B" -->\n\n# Other tab\n')).toBeNull();
  });
});
