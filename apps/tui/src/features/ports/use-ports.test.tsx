import { expect, test } from 'bun:test';
import { testRender } from '@opentui/react/test-utils';
import { act } from 'react';

import type { ResolvedHost } from '../../auth/hosts.ts';
import { type UsePortsResult, usePorts } from './use-ports.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HOST = { name: 'synthetic', backendUrl: 'https://api.example.test/v1', token: 'kortix_pat_synthetic', accountId: 'acct', userEmail: 'person@example.test' } as unknown as ResolvedHost;

async function mountPorts(linkForwards: boolean) {
  const resolved: number[] = [];
  const deps = {
    resolveRuntime: async () => {
      resolved.push(1);
      throw new Error('synthetic: no runtime');
    },
  };
  const ref: { current: UsePortsResult | null } = { current: null };
  function Host() {
    ref.current = usePorts({ host: HOST, projectId: 'p1', sessionId: 's1', linkForwards, deps: deps as never });
    return null;
  }
  const setup = await testRender(<Host />, { width: 20, height: 4 });
  return { ref, resolved, setup };
}

test('with the computer linked, a noticed port is listed and not forwarded a second time', async () => {
  const { ref, resolved, setup } = await mountPorts(true);
  await act(async () => ref.current!.notice([3000], 'transcript'));
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
  expect(ref.current!.linkForwards).toBe(true);
  expect(ref.current!.rows.map((row) => row.sandboxPort)).toEqual([3000]);
  expect(resolved).toEqual([]);
  setup.renderer.destroy();
});

test('without the link, a noticed port is forwarded', async () => {
  const { ref, resolved, setup } = await mountPorts(false);
  await act(async () => ref.current!.notice([3000], 'transcript'));
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
  expect(resolved).toEqual([1]);
  setup.renderer.destroy();
});
