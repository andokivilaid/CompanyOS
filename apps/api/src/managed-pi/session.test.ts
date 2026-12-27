import { describe, expect, test } from 'bun:test';
import { admittedIds, forgetSession, idsOf, isKortixMessageId, rememberId } from './session';

describe('managed_pi prompt ids', () => {
  test('only an id-shaped message_id is kept', () => {
    expect(isKortixMessageId('msg_26b43f306000i2iMOKWjHMeAh3')).toBe(true);
    expect(isKortixMessageId('msg_' + 'a'.repeat(65))).toBe(false);
    expect(isKortixMessageId('not-an-id')).toBe(false);
    expect(isKortixMessageId(42)).toBe(false);
    rememberId('ses_shape', 'msg_0000000001', 'x'.repeat(1_000_000));
    expect(admittedIds('ses_shape').size).toBe(0);
  });

  test('a session keeps at most 500 ids, oldest dropped first, and forgets them on remove', () => {
    for (let i = 0; i < 600; i++) rememberId('ses_many', `msg_${String(i).padStart(10, '0')}`, `msg_k${i}`);
    expect(admittedIds('ses_many').size).toBe(500);
    expect(admittedIds('ses_many').has('msg_k0')).toBe(false);
    expect(admittedIds('ses_many').has('msg_k599')).toBe(true);
    expect(idsOf('ses_many').size).toBe(500);
    forgetSession('ses_many');
    expect(admittedIds('ses_many').size).toBe(0);
  });
});
