#!/usr/bin/env node
// Fail on a moderate-or-worse GHSA advisory in the root pnpm-lock.yaml.
//
//   node scripts/ghsa-audit.mjs
//
// Runs `pnpm@8.11.0 audit --json` (the lockfile's pnpm) and filters its report:
// pnpm 8.11 cannot ignore an advisory by GHSA id. Used by the `GHSA lockfile
// advisory check` job in .github/workflows/ci.yml and by
// scripts/pre-promote-tripwires.sh. An unreadable report fails.
import { spawnSync } from 'node:child_process';

// Exception: 4 better-auth advisories. Only apps/white-label/lumen pulls
// better-auth; no workflow builds or deploys it; it uses none of the affected
// features (device login, OAuth proxy, magic link); and @convex-dev/better-auth
// has no release for the fixed better-auth 1.7.7+.
// Exception: GHSA-qr28-fpjm-wq7f (decode-uri-component <= 0.5.0, a DoS on a
// crafted percent-encoded string). Only apps/mobile pulls it, through
// expo-router -> query-string 7.1.3, to parse the app's own URLs on the device.
// The only fix, 0.5.1, is ESM-only, and query-string 7 loads it with require().
// Remove the exception when expo-router leaves query-string 7.
// Exception: 3 css-what advisories of 2026-12-10 (GHSA-4x64-245j-54h4,
// GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff: deeply nested or crafted CSS
// selectors). Each needs an attacker's selector. css-what parses only our own
// selectors at build time: blume's node-html-parser and epub-gen-memory on the
// docs, and svgo (svgr, react-native-svg-transformer) on our SVG files. The
// mobile app ships react-native-svg without its css entry, which nothing
// imports. The only fix, 8.1.0, is ESM-only, and css-select 4 and 5 load it
// with require(). Remove the exception when css-select ships on css-what 8.1+.
const IGNORE = new Set([
  'GHSA-q84f-53jg-9ppm',
  'GHSA-r4xp-prcw-77qf',
  'GHSA-965c-763c-88jm',
  'GHSA-44jh-23m7-hpcf',
  'GHSA-qr28-fpjm-wq7f',
  'GHSA-4x64-245j-54h4',
  'GHSA-2xp8-p559-r942',
  'GHSA-9j36-46c5-8qff',
]);
// Exception by path: tar 7 below the packages listed here. Every tar advisory
// of 2026-12-01/02 (symlink escapes, PAX parsing) has its only fix in tar 8,
// whose create() returns a web stream and breaks these callers. None of them
// extracts an archive from a user: electron-builder and node-gyp unpack
// Electron and Node headers at desktop build time, and blume's @vercel/nft runs
// at docs build time. Our own code uses tar 8. A tar 7 path anywhere else
// still fails.
const IGNORE_VIA = { tar: ['electron-builder@', 'blume@'] };
const RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const exempt = (a) =>
  IGNORE.has(a.github_advisory_id) ||
  (IGNORE_VIA[a.module_name] !== undefined &&
    a.findings.every((f) =>
      f.paths.every((path) => IGNORE_VIA[a.module_name].some((via) => path.includes(` > ${via}`))),
    ));

const run = spawnSync('npx', ['--yes', 'pnpm@8.11.0', 'audit', '--audit-level', 'moderate', '--json'], {
  encoding: 'utf8',
  // One advisory on a common package lists every path to it: semver's of
  // 2026-12-16 made a 412 MB report, which a 64 MB buffer cut into bad JSON.
  maxBuffer: 1024 * 1024 * 1024,
});
let report;
try {
  report = JSON.parse(run.stdout);
} catch {
  console.error(`pnpm audit gave no JSON report (exit ${run.status}):\n${run.stderr}`);
  process.exit(1);
}
const bad = Object.values(report.advisories ?? {}).filter(
  (a) => RANK[a.severity] >= RANK.moderate && !exempt(a),
);
for (const a of bad) console.log(`${a.severity} ${a.module_name} ${a.github_advisory_id} ${a.url}`);
process.exit(bad.length ? 1 : 0);
