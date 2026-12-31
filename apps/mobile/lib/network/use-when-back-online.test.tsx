import { afterAll, expect, jest, mock, test } from 'bun:test';
import * as React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let reachable = false;
let probes = 0;
mock.module('./use-online-status', () => ({
  probe: async () => {
    probes++;
    return reachable;
  },
}));
const { useWhenBackOnline } = await import('./use-when-back-online');

jest.useFakeTimers();
afterAll(() => jest.useRealTimers());

function Probe({ waiting, retry }: { waiting: boolean; retry: () => void }) {
  useWhenBackOnline(waiting, retry);
  return null;
}
const pass = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
  });

test('tries again when the backend answers, only while a failure waits, and slower after each failed try', async () => {
  let tries = 0;
  const retry = () => tries++;
  let view: ReactTestRenderer | undefined;
  await act(async () => void (view = create(<Probe waiting retry={retry} />)));
  await pass(3_000);
  expect([probes, tries]).toEqual([1, 0]);

  reachable = true;
  await pass(3_000);
  expect(tries).toBe(1);

  await act(async () => view?.update(<Probe waiting={false} retry={retry} />));
  await pass(60_000);
  expect(tries).toBe(1);

  await act(async () => view?.update(<Probe waiting retry={retry} />));
  await pass(3_000);
  expect(tries).toBe(1);
  await pass(3_000);
  expect(tries).toBe(2);
});
