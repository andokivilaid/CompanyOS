import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skippedNativePackages } from '../lib';

const checkout = (yaml: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-native-'));
  mkdirSync(join(dir, 'node_modules'));
  writeFileSync(join(dir, 'node_modules', '.modules.yaml'), yaml);
  return dir;
};
const yaml = `hoistedDependencies:
  /@tailwindcss/oxide-darwin-arm64/4.3.3:
    '@tailwindcss/oxide-darwin-arm64': private
skipped:
  - /@tailwindcss/oxide-darwin-arm64/4.3.3
  - /@rolldown/binding-darwin-arm64/1.2.19
  - /@rolldown/binding-darwin-arm64/1.3.2
  - /@tailwindcss/oxide-linux-x64-gnu/4.3.3
  - /@tailwindcss/oxide-darwin-x64/4.3.3
  - /@esbuild/darwin-arm64/0.27.1
`;

test('names the natives of this Mac that pnpm skipped and that are missing, once each', () => {
  const dir = checkout(yaml);
  expect(skippedNativePackages(dir, 'darwin', 'arm64')).toEqual(['@tailwindcss/oxide-darwin-arm64', '@rolldown/binding-darwin-arm64', '@esbuild/darwin-arm64']);
  // pnpm keeps an installed package in the list too.
  mkdirSync(join(dir, 'node_modules/.pnpm/@tailwindcss+oxide-darwin-arm64@4.3.3/node_modules/@tailwindcss/oxide-darwin-arm64'), { recursive: true });
  expect(skippedNativePackages(dir, 'darwin', 'arm64')).toEqual(['@rolldown/binding-darwin-arm64', '@esbuild/darwin-arm64']);
});
test('a healthy checkout, a checkout with no install, and Linux need no repair', () => {
  expect(skippedNativePackages(checkout(yaml.slice(0, yaml.indexOf('  - /')) + '  - /@tailwindcss/oxide-linux-x64-gnu/4.3.3\n'), 'darwin', 'arm64')).toEqual([]);
  expect(skippedNativePackages('/nonexistent', 'darwin', 'arm64')).toEqual([]);
  expect(skippedNativePackages(checkout(yaml), 'linux', 'arm64')).toEqual([]);
});
