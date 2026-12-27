import { expect, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { configureKortix } from '@kortix/sdk';
import { SessionFileScope } from './SessionFileScope';
import { useMentionFileSearch } from './use-mention-file-search';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
for (const query of ['', 'report', 'pending']) {
  test(`scoped mentions stay on the volume with a runtime URL present: ${query || 'list'}`, async () => {
    const calls: string[] = [];
    configureKortix({ backendUrl: 'https://test.example/v1', getToken: async () => 'synthetic', fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (query === 'pending') return Response.json({ code: 'workspace_volume_sync_pending' }, { status: 503 });
      return Response.json(query ? ['report.md'] : { entries: [{ name: 'report.md', path: '/workspace/report.md', type: 'file', size: 5, mtime: 1 }] });
    }});
    let value!: ReturnType<typeof useMentionFileSearch>;
    function Probe() {
      value = useMentionFileSearch({ query }, 'https://runtime.example');
      return null;
    }
    let tree!: ReactTestRenderer;
    try {
      await act(async () => { tree = create(<SessionFileScope projectId="p" sessionId="s" userId="u"><Probe /></SessionFileScope>); });
      await act(async () => { await Bun.sleep(240); });
      expect(calls).toEqual([`/v1/workspaces/p/sessions/s/workspace-volume/files${query ? '/find' : ''}`]);
      expect(value.loading).toBe(false);
      expect(value.results).toEqual(query === 'pending' ? [] : ['report.md']);
    } finally { await act(async () => tree?.unmount()); }
  });
}
