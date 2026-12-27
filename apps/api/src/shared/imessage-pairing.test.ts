/**
 * iMessage pairing helpers: the code alphabet, the code parser and the
 * handle normalizer decide who a text belongs to.
 */
import { describe, expect, test } from 'bun:test';
import {
  PAIRING_ALPHABET,
  PAIRING_CODE_CHARS,
  hashHandleForLog,
  hashPairingCode,
  imessageSmsUrl,
  newPairingCode,
  normalizeImessageHandle,
  pairingText,
  parsePairingCode,
} from './imessage-pairing';

describe('pairing codes', () => {
  test('the alphabet leaves out the look-alike characters 0 O 1 I L', () => {
    for (const ch of ['0', 'O', '1', 'I', 'L']) expect(PAIRING_ALPHABET).not.toContain(ch);
    expect(new Set(PAIRING_ALPHABET).size).toBe(PAIRING_ALPHABET.length);
  });

  test('1,000 new codes are 6 alphabet characters each', () => {
    expect(PAIRING_CODE_CHARS).toBe(6);
    for (let i = 0; i < 1000; i++) expect(newPairingCode()).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
  });

  test('the hash ignores case and surrounding space', () => {
    expect(hashPairingCode('ab3cd4')).toBe(hashPairingCode('AB3CD4'));
    expect(hashPairingCode(' AB3CD4 ')).toBe(hashPairingCode('AB3CD4'));
    expect(hashPairingCode('AB3CD4')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPairingCode('AB3CD4')).not.toBe(hashPairingCode('AB3CD5'));
  });

  test('the pairing text names the Bot and the code', () => {
    expect(pairingText('Ops Bot', 'AB3CD4')).toBe('Connect to Ops Bot: AB3CD4');
  });
});

describe('parsePairingCode', () => {
  test('reads the code from the pairing text, in any case', () => {
    expect(parsePairingCode('Connect to Ops Bot: ab3cd4', { bareAllowed: false })).toBe('AB3CD4');
    expect(parsePairingCode('  connect TO Ops Bot:AB3CD4  ', { bareAllowed: false })).toBe('AB3CD4');
  });

  test('a Bot name with a colon still parses', () => {
    expect(parsePairingCode('Connect to Ops: Night Shift: AB3CD4', { bareAllowed: false })).toBe('AB3CD4');
  });

  test('ordinary text is not a code', () => {
    expect(parsePairingCode('thanks', { bareAllowed: false })).toBeNull();
    expect(parsePairingCode('thanks', { bareAllowed: true })).toBeNull();
    expect(parsePairingCode('Connect to Ops Bot: AB3CD4 please', { bareAllowed: false })).toBeNull();
  });

  test('a bare code counts only when allowed', () => {
    expect(parsePairingCode('AB3CD4', { bareAllowed: true })).toBe('AB3CD4');
    expect(parsePairingCode(' ab3cd4 ', { bareAllowed: true })).toBe('AB3CD4');
    expect(parsePairingCode('AB3CD4', { bareAllowed: false })).toBeNull();
    expect(parsePairingCode('ABCDEFG', { bareAllowed: true })).toBeNull();
  });
});

describe('normalizeImessageHandle', () => {
  test('a phone number becomes E.164', () => {
    expect(normalizeImessageHandle('+1 (555) 123-0001')).toBe('+15551230001');
    expect(normalizeImessageHandle('+44.20.7946.0000')).toBe('+442079460000');
  });

  test('an email is trimmed and lowercased', () => {
    expect(normalizeImessageHandle(' Ann@Example.COM ')).toBe('ann@example.com');
  });

  test('anything else is null', () => {
    expect(normalizeImessageHandle('hello')).toBeNull();
    expect(normalizeImessageHandle('5551230001')).toBeNull();
    expect(normalizeImessageHandle('+1234567')).toBeNull();
    expect(normalizeImessageHandle('+1234567890123456')).toBeNull();
    expect(normalizeImessageHandle('')).toBeNull();
  });
});

describe('links and log hashes', () => {
  test('the sms link carries the line and the encoded body', () => {
    expect(imessageSmsUrl('+15550000000', 'Connect to Ops Bot: AB3CD4')).toBe(
      'sms:+15550000000&body=Connect%20to%20Ops%20Bot%3A%20AB3CD4',
    );
  });

  test('the log hash is 12 hex characters and stable', () => {
    expect(hashHandleForLog('+15551230001')).toMatch(/^[0-9a-f]{12}$/);
    expect(hashHandleForLog('+15551230001')).toBe(hashHandleForLog('+15551230001'));
  });
});
