import { afterEach, expect, spyOn, test } from 'bun:test';
import { NextRequest } from 'next/server';

import { RELEASES_PAGE } from '@/features/marketing/download/releases';
import { GET } from './route';

const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const BINARIES = TARGETS.map((target) => `kortix-${target}`);
const fetchSpy = spyOn(globalThis, 'fetch');
afterEach(() => {
  fetchSpy.mockReset();
});

const release = (names: string[]) =>
  Response.json({
    tag_name: 'v1.0.0',
    assets: names.map((name) => ({ name, browser_download_url: `https://example.test/${name}` })),
  });
/** The redirect for `target` when GitHub answers `github`. */
const call = async (target: string, github: Response) => {
  fetchSpy.mockResolvedValue(github);
  const res = await GET(new NextRequest(`https://kortix.com/download/cli/${target}`), {
    params: Promise.resolve({ target }),
  });
  return [res.status, res.headers.get('location')];
};

test('302s each published target to its own binary, in any letter case', async () => {
  for (const target of TARGETS) {
    const own = [302, `https://example.test/kortix-${target}`];
    expect(await call(target, release(BINARIES))).toEqual(own);
    expect(await call(target.toUpperCase(), release(BINARIES))).toEqual(own);
  }
});

test('an unknown target lands on the releases page without asking GitHub', async () => {
  for (const target of ['windows-x64', 'darwin', 'kortix-linux-x64']) {
    expect(await call(target, release(BINARIES))).toEqual([302, RELEASES_PAGE]);
  }
  expect(fetchSpy).not.toHaveBeenCalled();
});

test('a release without the binary, or GitHub failing, lands on the releases page', async () => {
  const missing = await call('linux-arm64', release(['kortix-linux-x64']));
  expect(missing).toEqual([302, RELEASES_PAGE]);
  const failing = await call('linux-x64', new Response('', { status: 503 }));
  expect(failing).toEqual([302, RELEASES_PAGE]);
});
