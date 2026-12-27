import { expect, test } from 'bun:test';
import { openWorkspaceRegexScanner } from './workspace-volume-regex-scanner';

test('the private worker supports repeated requests and UTF-8 byte offsets', async () => {
  const scanner = openWorkspaceRegexScanner('é', 2_000);
  try {
    const signal = new AbortController().signal;
    expect(await scanner.scan('é\nxé', 10, 10, signal)).toEqual({
      matches: [
        { lines: 'é', line_number: 1, absolute_offset: 0, submatches: [{ start: 0, end: 2 }] },
        { lines: 'xé', line_number: 2, absolute_offset: 3, submatches: [{ start: 1, end: 3 }] },
      ],
      submatchesUsed: 2,
    });
    expect(await scanner.scan('none', 10, 10, signal)).toEqual({ matches: [], submatchesUsed: 0 });
  } finally {
    scanner.close();
  }
});

test('cancellation settles an active scan and stops subsequent requests', async () => {
  const scanner = openWorkspaceRegexScanner('a{250}[^a]', 2_000);
  const controller = new AbortController();
  try {
    const result = scanner.scan('a'.repeat(2_000_000), 1000, 1000, controller.signal);
    controller.abort();
    expect(await result).toBeNull();
    expect(await scanner.scan('a', 1, 1, new AbortController().signal)).toBeNull();
  } finally {
    scanner.close();
  }
});

test('invalid patterns stop the scanner', async () => {
  const scanner = openWorkspaceRegexScanner('[', 2_000);
  try {
    expect(await scanner.scan('text', 1, 1, new AbortController().signal)).toBeNull();
    expect(await scanner.scan('text', 1, 1, new AbortController().signal)).toBeNull();
  } finally {
    scanner.close();
  }
});

test('text matching runs off the event loop and is terminated at its wall-clock budget', async () => {
  const scanner = openWorkspaceRegexScanner('a{250}[^a]', 150);
  const signal = new AbortController().signal;
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 10);
  const started = Date.now();
  try {
    // This pattern is linear-time but still takes minutes over this input if allowed to finish.
    expect(await scanner.scan('a'.repeat(2_000_000), 1000, 1000, signal)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(ticks).toBeGreaterThan(0);
  } finally {
    clearInterval(timer);
    scanner.close();
  }
});

test('the per-line and request highlight caps bound the response independently of matched lines', async () => {
  const scanner = openWorkspaceRegexScanner('x', 2_000);
  try {
    const text = `first ${'x'.repeat(100)}\nsecond ${'x'.repeat(100)}\nthird xx`;
    const result = await scanner.scan(text, 1_000, 27, new AbortController().signal);
    expect(result).not.toBeNull();
    expect(result!.matches.map((match) => match.line_number)).toEqual([1, 2]);
    expect(result!.matches.map((match) => match.submatches.length)).toEqual([20, 7]);
    expect(result!.submatchesUsed).toBe(27);
    expect(result!.matches[0]!.submatches[0]).toEqual({ start: 6, end: 7 });
  } finally {
    scanner.close();
  }
});
