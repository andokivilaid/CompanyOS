const { afterAll, expect, jest, mock, test } = require('bun:test');

// preload.js runs only inside Electron: this is the part of Electron and of the page it touches on load.
const sent = [];
const { window, document } = globalThis;
const { getHeapStatistics } = process;

afterAll(() => {
  jest.useRealTimers();
  Object.assign(globalThis, { window, document });
  process.getHeapStatistics = getHeapStatistics;
});

test('the page reports how full its heap is, again and again', () => {
  mock.module('electron', () => ({
    contextBridge: { exposeInMainWorld() {} },
    ipcRenderer: { on() {}, send: (...message) => sent.push(message), invoke: async () => null },
  }));
  Object.assign(globalThis, { window: { addEventListener() {} }, document: {} });
  let usedHeapSize = 200;
  process.getHeapStatistics = () => ({ usedHeapSize, heapSizeLimit: 1000 });
  jest.useFakeTimers();

  require('./preload');
  jest.advanceTimersByTime(5_000);
  usedHeapSize = 950;
  jest.advanceTimersByTime(5_000);

  expect(sent).toEqual([['kortix:heap-use', 0.2], ['kortix:heap-use', 0.95]]);
});
