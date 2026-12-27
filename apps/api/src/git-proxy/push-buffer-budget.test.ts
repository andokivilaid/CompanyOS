/**
 * The default pack buffer budget, as numbers: 64 MiB per account, 128 MiB per
 * process. The lease only counts bytes, so the test allocates none. The gate
 * that answers 503 past the budget is covered by receive-pack-gate.test.ts.
 */
import { afterEach, expect, test } from 'bun:test';
import { leasePushBuffer, pushBufferHeld, type PushBufferLease } from './push-buffer-budget';

const MiB = 1024 * 1024;
let leases: PushBufferLease[] = [];

afterEach(() => {
  for (const lease of leases) lease.release();
  leases = [];
});

function lease(accountId: string): PushBufferLease {
  const made = leasePushBuffer(accountId);
  leases.push(made);
  return made;
}

test('one account holds at most 64 MiB and the process 128 MiB: a byte past either is refused with nothing taken; every byte goes back', () => {
  const first = lease('acc-a');
  expect(first.take(64 * MiB)).toBe(true);
  // The account share: a second push of the same account gets no byte.
  const second = lease('acc-a');
  expect(second.take(1)).toBe(false);
  expect(second.held).toBe(0);
  const other = lease('acc-b');
  expect(other.take(64 * MiB)).toBe(true);
  // The process budget: a third account gets no byte either.
  const third = lease('acc-c');
  expect(third.take(1)).toBe(false);
  expect(pushBufferHeld()).toEqual({ total: 128 * MiB, accounts: 2 });
  // Bytes given back are free again, for any account.
  first.give(MiB);
  expect(third.take(MiB)).toBe(true);
  expect(third.take(1)).toBe(false);
  for (const each of [first, second, other, third]) each.release();
  expect(pushBufferHeld()).toEqual({ total: 0, accounts: 0 });
});
