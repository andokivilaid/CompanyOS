import type { NextConfig } from 'next';

const config: NextConfig = {
  reactStrictMode: true,
  // The test harness reuses BUILD_ID, never the compiler cache on a cold build.
  experimental: { turbopackFileSystemCacheForBuild: process.env.RESKIN_E2E_BUILD !== '1' },
  // A second `next dev` in this folder needs its own build folder
  // (`NEXT_DIST_DIR=.next-2 WHITELABEL_PORT=3012 pnpm dev`): Next refuses two
  // dev servers on one `.next`.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  // The data layer (@kortix/sdk) and the UI (@kortix/ui) are workspace packages
  // shipped as TS source — transpile both.
  transpilePackages: ['@kortix/sdk', '@kortix/ui'],
  // `next dev` would append its agent-rules block to the tracked AGENTS.md.
  agentRules: false,
};

export default config;
