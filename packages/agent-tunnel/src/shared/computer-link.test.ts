import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The computer agent ships on npm and cannot import the private contract
// package, so it holds a copy. The two must stay byte-identical.
test('the computer link contract is byte-identical to @kortix/api-contract', () => {
  const here = readFileSync(join(import.meta.dir, 'computer-link.ts'), 'utf8');
  const contract = readFileSync(join(import.meta.dir, '../../../api-contract/src/computer-link.ts'), 'utf8');
  expect(here).toBe(contract);
});
