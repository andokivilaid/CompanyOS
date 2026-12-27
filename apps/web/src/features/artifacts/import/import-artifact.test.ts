import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { ImportError, prepareImport } from './import-artifact';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  for (const key of ['DOMParser', 'Node', 'Element', 'HTMLElement'] as const)
    Object.defineProperty(globalThis, key, { value: win[key], configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', {
    value: win.document,
    configurable: true,
    writable: true,
  });
});

const file = (name: string, body: string | Uint8Array, type = '') =>
  new File([body as BlobPart], name, { type });
const fails = async (name: string, body: string | Uint8Array) => {
  try {
    await prepareImport({ type: 'file', file: file(name, body) });
  } catch (error) {
    return error instanceof ImportError
      ? `${error.code}${error.detail ? ` ${error.detail}` : ''}`
      : String(error);
  }
  return 'imported';
};

describe('prepareImport', () => {
  test('a Markdown file becomes a doc: index.md, titled by its first heading', async () => {
    const steps: string[] = [];
    const prepared = await prepareImport(
      { type: 'file', file: file('notes.md', '# Launch plan\n\nShip it.\n') },
      { onStep: (s) => steps.push(s) },
    );
    expect(steps).toEqual(['download', 'convert']);
    expect(prepared.kind).toBe('doc');
    expect(prepared.title).toBe('Launch plan');
    expect(prepared.input).toEqual({
      title: 'Launch plan',
      files: { 'index.md': { content: '# Launch plan\n\nShip it.\n' } },
    });
  });

  test('a CSV stays the file it is, under its own name: the sheet editor opens it', async () => {
    const prepared = await prepareImport({
      type: 'file',
      file: file('Q3 revenue.csv', 'region,total\nEU,10\n'),
    });
    expect(prepared.kind).toBe('sheet');
    expect(Object.keys(prepared.input.files)).toEqual(['Q3 revenue.csv']);
    expect(atob(prepared.input.files['Q3 revenue.csv'].content_base64!)).toBe(
      'region,total\nEU,10\n',
    );
  });

  test('a .ppt is stored as it is, for Make editable to rebuild', async () => {
    const prepared = await prepareImport({
      type: 'file',
      file: file('old deck.ppt', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4])),
    });
    expect(prepared).toMatchObject({ kind: 'slides', needsConversion: true, title: 'old deck' });
    expect(Object.keys(prepared.input.files)).toEqual(['old deck.ppt']);
  });

  test('refuses what it cannot make an artifact of, with the reason', async () => {
    expect(await fails('photo.png', 'x')).toBe('unsupported');
    expect(await fails('empty.md', '')).toBe('empty');
    expect(await fails('report.doc', 'x')).toBe('legacy .docx');
    expect(await fails('budget.xls', 'x')).toBe('legacy .xlsx');
    expect(await fails('broken.pptx', 'not a zip')).toBe('invalid');
    expect(await fails('broken.docx', 'not a zip')).toBe('invalid');
  });

  test('a file over the publish limit is refused before anything is sent', async () => {
    expect(await fails('huge.csv', new Uint8Array(17 * 1024 * 1024).fill(65))).toBe('too_large');
  });

  test('a stored file name drops characters a path cannot hold', async () => {
    const prepared = await prepareImport({ type: 'file', file: file('a:b*c?.csv', 'x,y\n') });
    expect(Object.keys(prepared.input.files)).toEqual(['a b c.csv']);
  });
});
