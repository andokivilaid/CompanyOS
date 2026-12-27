import { expect, test } from 'bun:test';
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants';
import type { NextConfig } from 'next';

import config from '../../next.config';

const resolved: NextConfig = await config(PHASE_DEVELOPMENT_SERVER);
const redirects = (await resolved.redirects?.()) ?? [];

// Google still ranks these removed root URLs. Each one answered 404.
test.each([
  ['/open-source-ai-management-system', '/blog/open-source-ai-management-system'],
  ['/open-source-ai-agent-platform', '/blog/open-source-ai-agent-platform'],
  ['/ai-operating-system', '/'],
])('%s redirects to %s, permanently', (source, destination) => {
  expect(redirects.filter((rule) => rule.source === source)).toEqual([{ source, destination, permanent: true }]);
});
