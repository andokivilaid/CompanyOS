const { afterEach, describe, expect, it } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSerializedFileWriter } = require('./state-writer');

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempFile(name = 'state.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kortix-state-writer-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createSerializedFileWriter', () => {
  it('serializes concurrent writes via atomic tmp + rename and preserves the latest payload', async () => {
    const targetPath = makeTempFile('window_state.json');
    const writes = [];
    const renames = [];
    let activeWrites = 0;
    let maxConcurrent = 0;

    const firstWriteGate = deferred();
    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        writeFile: async (filePath, data, encoding) => {
          activeWrites += 1;
          maxConcurrent = Math.max(maxConcurrent, activeWrites);
          writes.push({ filePath, data });
          if (writes.length === 1) await firstWriteGate.promise;
          try {
            await fs.promises.writeFile(filePath, data, encoding);
          } finally {
            activeWrites -= 1;
          }
        },
        rename: async (from, to) => {
          renames.push({ from, to });
          await fs.promises.rename(from, to);
        },
        unlink: (p) => fs.promises.unlink(p),
      },
    };

    const writer = createSerializedFileWriter(targetPath, { fs: fakeFs });

    const p1 = writer.write('{"step":1}');
    const p2 = writer.write('{"step":2}');
    const p3 = writer.write('{"step":3}');
    const p4 = writer.write('{"step":4}');

    // Only the first write has started; subsequent concurrent writes coalesce behind it.
    expect(writes).toHaveLength(1);
    expect(writes[0].filePath).toBe(`${targetPath}.tmp`);
    expect(writer.isDirty()).toBe(true);

    firstWriteGate.resolve();
    await Promise.all([p1, p2, p3, p4]);

    expect(maxConcurrent).toBe(1);
    // Step 1 ran first, then steps 2-3 coalesced into a single follow-up write for step 4.
    expect(writes.map((w) => w.data)).toEqual(['{"step":1}', '{"step":4}']);
    expect(renames).toEqual([
      { from: `${targetPath}.tmp`, to: targetPath },
      { from: `${targetPath}.tmp`, to: targetPath },
    ]);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('{"step":4}');
    expect(writer.isDirty()).toBe(false);
    expect(fs.existsSync(`${targetPath}.tmp`)).toBe(false);
  });

  it('writes back an earlier value if it arrives while a different write is in flight', async () => {
    const targetPath = makeTempFile('theme.json');
    const secondWriteGate = deferred();
    let callCount = 0;

    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        writeFile: async (filePath, data, encoding) => {
          callCount += 1;
          if (callCount === 2) await secondWriteGate.promise;
          await fs.promises.writeFile(filePath, data, encoding);
        },
        rename: (from, to) => fs.promises.rename(from, to),
        unlink: (p) => fs.promises.unlink(p),
      },
    };

    const writer = createSerializedFileWriter(targetPath, { fs: fakeFs });
    await writer.write('{"theme":"dark"}');
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('{"theme":"dark"}');

    // Flip to light (in-flight), then rapidly flip back to dark before light finishes.
    const inFlight = writer.write('{"theme":"light"}');
    writer.write('{"theme":"dark"}');
    secondWriteGate.resolve();
    await inFlight;

    expect(fs.readFileSync(targetPath, 'utf8')).toBe('{"theme":"dark"}');
    expect(writer.isDirty()).toBe(false);
  });

  it('flushSync writes the latest dirty state immediately and prevents a stale in-flight write from overwriting it', async () => {
    const targetPath = makeTempFile('window_state.json');
    const firstWriteGate = deferred();
    let writeCalls = 0;

    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        writeFile: async (filePath, data, encoding) => {
          writeCalls += 1;
          await fs.promises.writeFile(filePath, data, encoding);
          if (writeCalls === 1) await firstWriteGate.promise;
        },
        rename: (from, to) => fs.promises.rename(from, to),
        unlink: (p) => fs.promises.unlink(p),
      },
    };

    const writer = createSerializedFileWriter(targetPath, { fs: fakeFs });
    const inFlight = writer.write('{"v":1}');
    writer.write('{"v":2}');

    // Simulate before-quit while {"v":1} is still suspended mid-write.
    writer.flushSync();
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('{"v":2}');
    expect(writer.isDirty()).toBe(false);

    // Let the stale async write finish; it must unlink its tmp file and never overwrite {"v":2}.
    firstWriteGate.resolve();
    await inFlight;

    expect(fs.readFileSync(targetPath, 'utf8')).toBe('{"v":2}');
    expect(fs.existsSync(`${targetPath}.tmp`)).toBe(false);
    expect(fs.existsSync(`${targetPath}.sync.tmp`)).toBe(false);
  });

  it('skips redundant disk writes when seeded or already clean with identical content', async () => {
    const targetPath = makeTempFile('theme.json');
    let writeCalls = 0;
    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        writeFile: async (filePath, data, encoding) => {
          writeCalls += 1;
          await fs.promises.writeFile(filePath, data, encoding);
        },
        rename: (from, to) => fs.promises.rename(from, to),
        unlink: (p) => fs.promises.unlink(p),
      },
    };

    const writer = createSerializedFileWriter(targetPath, { fs: fakeFs });
    writer.seed('{"theme":"system"}');
    await writer.write('{"theme":"system"}');
    expect(writeCalls).toBe(0);

    await writer.write('{"theme":"dark"}');
    await writer.write('{"theme":"dark"}');
    expect(writeCalls).toBe(1);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('{"theme":"dark"}');
  });
});
