import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import JSZip from 'jszip';

import type { HtmlToMarkdown } from './doc-import-shared';

let htmlToMarkdown: HtmlToMarkdown;
let formats: typeof import('./doc-formats');
let docx: typeof import('./docx-to-doc');

beforeAll(async () => {
  const win = new Window({ url: 'http://localhost' });
  for (const key of ['DOMParser', 'Node', 'Element', 'HTMLElement'] as const)
    Object.defineProperty(globalThis, key, { value: win[key], configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', {
    value: win.document,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  // The doc editor's own HTML → Markdown: the import writes what the editor saves.
  ({ htmlToMarkdown } = await import('@kortix/ui/markdown/doc-editor/markdown'));
  formats = await import('./doc-formats');
  docx = await import('./docx-to-doc');
});

const W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

async function wordFile(body: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`,
  );
  zip.file(
    'word/styles.xml',
    `<?xml version="1.0"?><w:styles ${W}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`,
  );
  zip.file(
    'word/_rels/document.xml.rels',
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  );
  return zip.generateAsync({ type: 'uint8array' });
}

const para = (text: string, style?: string, run = '') =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r>${run}<w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

describe('Word', () => {
  test('headings, bold and underline become the doc Markdown, and the file name the title line', async () => {
    const bytes = await wordFile(
      para('Overview', 'Heading2') +
        para('Plain and ') +
        para('loud', undefined, '<w:rPr><w:b/></w:rPr>') +
        para('marked', undefined, '<w:rPr><w:u w:val="single"/></w:rPr>'),
    );
    const doc = await docx.docxToDoc(bytes, { title: 'Q3-plan.docx', htmlToMarkdown });
    expect(doc.title).toBe('Q3 plan');
    expect(doc.markdown).toBe(
      '# Q3 plan\n\n## Overview\n\nPlain and\n\n**loud**\n\n<u>marked</u>\n',
    );
  });

  test('a document that opens with a heading 1 keeps it as its title', async () => {
    const doc = await docx.docxToDoc(
      await wordFile(para('Launch brief', 'Heading1') + para('Body')),
      { title: 'file.docx', htmlToMarkdown },
    );
    expect(doc.title).toBe('Launch brief');
    expect(doc.markdown.startsWith('# Launch brief\n\nBody')).toBe(true);
  });
});

describe('other documents', () => {
  test('Markdown keeps its spelling; without a title line it gets its name', () => {
    expect(formats.markdownToDoc('# Notes\n\n* one\n', { title: 'x.md' })).toMatchObject({
      title: 'Notes',
      markdown: '# Notes\n\n* one\n',
    });
    expect(formats.markdownToDoc('Body text\n', { title: 'team-notes.md' }).markdown).toBe(
      '# team notes\n\nBody text\n',
    );
  });

  test('plain text keeps its paragraphs and line breaks, and escapes Markdown signs', () => {
    const doc = formats.textToDoc('# not a heading\nsame paragraph\n\nnext', {
      title: 'log.txt',
      htmlToMarkdown,
    });
    // A line break inside a paragraph saves as the editor's hard break: two spaces, then a newline.
    expect(doc.markdown).toBe('# log\n\n\\# not a heading  \nsame paragraph\n\nnext\n');
  });

  test('an HTML page drops scripts and stores its inline pictures in media/', () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const doc = formats.htmlToDoc(
      `<html><head><title>Page</title></head><body><h1>Hello</h1><script>alert(1)</script><p onclick="x()">Hi <a href="javascript:alert(1)">bad</a> <a href="https://kortix.com">ok</a></p><img src="data:image/png;base64,${png}" alt="dot"></body></html>`,
      { htmlToMarkdown },
    );
    expect(doc.title).toBe('Hello');
    expect(doc.markdown).not.toContain('alert');
    expect(doc.markdown).toContain('[ok](https://kortix.com)');
    expect(doc.markdown).toContain('![dot](media/image-01.png)');
    expect(Object.keys(doc.media)).toEqual(['media/image-01.png']);
  });

  test('RTF keeps paragraphs, bold, italic and escaped characters', () => {
    const doc = formats.rtfToDoc(
      "{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\f0 Hello {\\b bold} and {\\i it}\\par Caf\\'e9 \\u8364? done\\par}",
      { title: 'memo.rtf', htmlToMarkdown },
    );
    expect(doc.markdown).toBe('# memo\n\nHello **bold** and *it*\n\nCafé € done\n');
  });

  test('an OpenDocument text keeps the order of text and marks', async () => {
    const zip = new JSZip();
    zip.file(
      'content.xml',
      `<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style></office:automatic-styles><office:body><office:text><text:h text:outline-level="1">Plan</text:h><text:p>Start <text:span text:style-name="T1">now</text:span> please</text:p><text:list><text:list-item><text:p>one</text:p></text:list-item></text:list></office:text></office:body></office:document-content>`,
    );
    const doc = await formats.odtToDoc(await zip.generateAsync({ type: 'uint8array' }), {
      title: 'plan.odt',
      htmlToMarkdown,
    });
    expect(doc.markdown).toBe('# Plan\n\nStart **now** please\n\n- one\n');
  });
});
