import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// `protocol.ts` is a copy of `packages/api-contract/src/terminal.ts`. The SDK
// is published and cannot import the private contract package, and kortixd
// bundles the contract file. The behavior tests are next to the source; this
// test only keeps the copy equal. To change the protocol, edit the contract
// file and copy it here.
test('the SDK terminal protocol is byte-identical to the api-contract source', () => {
  const copy = readFileSync(fileURLToPath(new URL('./protocol.ts', import.meta.url)));
  const source = readFileSync(
    fileURLToPath(new URL('../../../../api-contract/src/terminal.ts', import.meta.url)),
  );
  expect(copy.length).toBeGreaterThan(0);
  expect(copy.equals(source)).toBe(true);
});
