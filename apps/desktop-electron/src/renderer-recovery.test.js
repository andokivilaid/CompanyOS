const { describe, expect, test } = require('bun:test');

const { EventEmitter } = require('node:events');

const { rendererGoneDetail, rendererGoneNeedsRecovery, watchHeapUse } = require('./renderer-recovery');

describe('renderer recovery', () => {
  test('a crash, a kill, or an OOM leaves an empty window, so it needs recovery', () => {
    for (const reason of ['crashed', 'killed', 'oom', 'abnormal-exit', 'launch-failed', 'integrity-failure']) {
      expect(rendererGoneNeedsRecovery({ reason })).toBe(true);
    }
  });

  test('a clean exit is the window closing, not a failure', () => {
    expect(rendererGoneNeedsRecovery({ reason: 'clean-exit' })).toBe(false);
  });

  test('missing details still recover rather than leave an empty window', () => {
    expect(rendererGoneNeedsRecovery(undefined)).toBe(true);
    expect(rendererGoneNeedsRecovery({})).toBe(true);
  });
});

describe('what a crash report says about the page', () => {
  const crash = { reason: 'crashed', exitCode: 5 };

  test('a page that ran out of memory reads differently from an engine fault with the same exit', () => {
    expect(rendererGoneDetail(crash, 0.949)).toBe('crashed (exit 5), JS heap 95% full');
    expect(rendererGoneDetail(crash, 0.03)).toBe('crashed (exit 5), JS heap 3% full');
  });

  test('without a reading the report names only the exit', () => {
    for (const reading of [null, undefined, NaN, Infinity, '0.9']) {
      expect(rendererGoneDetail(crash, reading)).toBe('crashed (exit 5)');
    }
  });

  test('a report names the engine code that stopped, the crash first', () => {
    expect(rendererGoneDetail(crash, 0.05, ['Electron Framework+971f058', 'Electron Framework+b38120c'])).toBe(
      'crashed (exit 5), JS heap 5% full, at Electron Framework+971f058 < Electron Framework+b38120c',
    );
    expect(rendererGoneDetail(crash, null, ['Electron Framework+971f058'])).toBe('crashed (exit 5), at Electron Framework+971f058');
    expect(rendererGoneDetail(crash, 0.05, null)).toBe('crashed (exit 5), JS heap 5% full');
  });

  test('missing details still report', () => {
    expect(rendererGoneDetail(undefined, null)).toBe('unknown (exit unknown)');
    expect(rendererGoneDetail({ reason: 'killed', exitCode: 0 }, null)).toBe('killed (exit 0)');
  });
});

describe('a heap reading belongs to the page that sent it', () => {
  const page = () => Object.assign(new EventEmitter(), { ipc: new EventEmitter() });
  const read = (contents, use) => contents.ipc.emit('kortix:heap-use', {}, use);

  test('the report takes the last reading', () => {
    const contents = page();
    const takeHeapUse = watchHeapUse(contents);
    expect(takeHeapUse()).toBeNull();
    read(contents, 0.2);
    read(contents, 0.93);
    expect(takeHeapUse()).toBe(0.93);
  });

  test('a new page, a new window and a second crash never get the old reading', () => {
    const contents = page();
    const takeHeapUse = watchHeapUse(contents);
    read(contents, 0.93);
    expect(watchHeapUse(page())()).toBeNull();
    contents.emit('did-navigate');
    expect(takeHeapUse()).toBeNull();
    read(contents, 0.5);
    takeHeapUse();
    expect(takeHeapUse()).toBeNull();
  });
});
