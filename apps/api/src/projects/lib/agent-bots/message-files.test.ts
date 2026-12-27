import { describe, expect, test } from 'bun:test';
import { MAX_PROMPT_ATTACHMENT_FILES } from '@kortix/shared';
import { DriveStorageError } from '../../../drives/volumes';
import { attachOwnFiles, ownFolderFiles, type OwnFileDeps, promptFileName, promptWithFiles } from './message-files';

const bytes = new TextEncoder().encode('hello');
function deps(over: Partial<OwnFileDeps> = {}) {
  const read: string[] = [];
  const stored: string[] = [];
  const value: OwnFileDeps = {
    read: async (path, limit) => (read.push(path), over.read ? over.read(path, limit) : bytes),
    store: async (file) => (stored.push(file.filename), over.store ? over.store(file) : `id-${stored.length}`),
  };
  return { value, read, stored };
}

describe('files a person sends in an agent chat', () => {
  test('a file of the own folder is read there and becomes an attachment', async () => {
    const d = deps();
    const got = await attachOwnFiles('/Users/sam', ['/drives/me/Uploads/x/note.txt'], d.value);
    expect(d.read).toEqual(['/Users/sam/Uploads/x/note.txt']);
    expect(got.parts).toMatchObject([{ type: 'file', attachment_id: 'id-1', filename: 'note.txt' }]);
    expect(got.parts[0]!.mime).toStartWith('text/plain');
    expect(got.missing).toEqual([]);
  });

  test('a path never leaves the own folder', async () => {
    const d = deps();
    const got = await attachOwnFiles('/Users/sam', ['/drives/me/../kim/secret.txt'], d.value);
    expect(d.read).toEqual([]);
    expect([got.parts, got.missing]).toEqual([[], ['secret.txt (not found)']]);
  });

  test('a gone, large or refused file is named to the agent; the rest still go', async () => {
    const d = deps({
      read: async (path) => {
        if (path.endsWith('gone.txt')) return null;
        if (path.endsWith('big.bin')) return 'too_large';
        if (path.endsWith('no.exe')) throw new DriveStorageError(403, 'refused');
        return bytes;
      },
    });
    const got = await attachOwnFiles('/Users/sam', ['gone.txt', 'big.bin', 'no.exe', 'ok.txt'].map((name) => `/drives/me/${name}`), d.value);
    expect(got.parts.map((part) => part.filename)).toEqual(['ok.txt']);
    expect(got.missing).toEqual(['gone.txt (not found)', 'big.bin (too large)', 'no.exe (refused)']);
    const prompt = promptWithFiles('Read it.', got);
    expect(prompt.text).toContain('gone.txt (not found)');
    expect(prompt.parts![0]).toEqual({ type: 'text', text: prompt.text });
  });

  test('storage that is down throws, so the job runs again', async () => {
    const down = deps({ read: async () => { throw new DriveStorageError(503, 'down'); } });
    await expect(attachOwnFiles('/Users/sam', ['/drives/me/a.txt'], down.value)).rejects.toThrow('down');
  });

  test('no folder reads nothing, and the file count is capped', async () => {
    const none = deps();
    expect((await attachOwnFiles(null, ['/drives/me/a.txt'], none.value)).missing).toEqual(['a.txt (not found)']);
    expect(none.read).toEqual([]);
    const many = deps();
    const paths = Array.from({ length: MAX_PROMPT_ATTACHMENT_FILES + 1 }, (_, i) => `/drives/me/${i}.txt`);
    const got = await attachOwnFiles('/Users/sam', paths, many.value);
    expect([got.parts.length, got.missing.length]).toEqual([MAX_PROMPT_ATTACHMENT_FILES, 1]);
  });

  test('only own-folder files are attached, each once; the prompt names them without a path the session lacks', () => {
    const rows = [{ files: [{ path: '/drives/me/a.txt' }, { path: '/drives/agent/b.txt' }] }, { files: [{ path: '/drives/me/a.txt' }] }, { files: null }];
    expect(ownFolderFiles(rows)).toEqual(['/drives/me/a.txt']);
    expect([promptFileName('/drives/me/x/a.txt'), promptFileName('/drives/agent/b.txt')]).toEqual(['a.txt', '/drives/agent/b.txt']);
    expect(promptWithFiles('Hi', { parts: [], missing: [] })).toEqual({ text: 'Hi' });
  });
});
