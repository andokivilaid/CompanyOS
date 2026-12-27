import { expect, test } from 'bun:test';
import { TurnTimingSchema } from '../runtime-relay';

test('completion durations are optional bounded finite milliseconds', () => {
  expect(TurnTimingSchema.parse({ queue_ms: 2 })).toEqual({ queue_ms: 2 });
  expect(TurnTimingSchema.parse({ first_output_to_native_end_ms: 0, journal_flush_wait_ms: 86_400_000 })).toEqual({ first_output_to_native_end_ms: 0, journal_flush_wait_ms: 86_400_000 });
  for (const field of ['first_output_to_native_end_ms', 'journal_flush_wait_ms']) {
    for (const value of [-1, 86_400_001, Number.NaN, Infinity, -Infinity, '10', null]) {
      expect(TurnTimingSchema.safeParse({ [field]: value }).success).toBe(false);
    }
  }
});
