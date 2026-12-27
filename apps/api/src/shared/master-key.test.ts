/**
 * A master-key rotation keeps every stored credential readable: account and
 * Capture storage secrets decrypt, token hashes match, and session secret
 * handles re-mint, under API_KEY_SECRET_PREVIOUS (shared/master-key.ts).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { config } from '../config';
import { decryptStorageSecret, encryptStorageSecret, rewriteStorageSecretForCurrentKey } from '../capture/storage-config';
import { decryptAccountSecret, encryptAccountSecret, rewriteAccountSecretForCurrentKey } from '../secrets/account-resource';
import { mintHandle, newLookupId, parseHandle, remintHandle } from '../secrets/strategy';
import { candidateSecretKeyHashes, hashSecretKey, scryptHashCandidates, verifySecretKey } from './crypto';
import { masterKeysForReading } from './master-key';
import { candidateSecretKeyHashesAsync, previousKeyHashes, resetTokenHashCache, scryptHashCandidatesAsync } from './token-hash';

const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333';
const OLD_KEY = config.API_KEY_SECRET;
const NEW_KEY = `${OLD_KEY}-rotated-to-a-new-256-bit-key`;
const TOKEN = 'kortix_pat_synthetictokenvalue0123456789abcdefghijklmnop';

function rotate() {
  config.API_KEY_SECRET = NEW_KEY;
  config.API_KEY_SECRET_PREVIOUS = OLD_KEY;
  resetTokenHashCache();
}

afterEach(() => {
  config.API_KEY_SECRET = OLD_KEY;
  config.API_KEY_SECRET_PREVIOUS = '';
  resetTokenHashCache();
});

describe('masterKeysForReading', () => {
  test('the current key alone outside a rotation, then current and previous during one', () => {
    expect(masterKeysForReading()).toEqual([OLD_KEY]);
    rotate();
    expect(masterKeysForReading()).toEqual([NEW_KEY, OLD_KEY]);
    config.API_KEY_SECRET_PREVIOUS = NEW_KEY;
    expect(masterKeysForReading()).toEqual([NEW_KEY]);
  });
});

describe('account and Capture storage secrets', () => {
  test('a previous-key value decrypts during the rotation and the rewrite moves it to the current key', () => {
    const account = encryptAccountSecret(ACCOUNT_ID, 'account-value');
    const storage = encryptStorageSecret(ACCOUNT_ID, 'storage-value');
    rotate();
    expect(decryptAccountSecret(ACCOUNT_ID, account)).toBe('account-value');
    expect(decryptStorageSecret(ACCOUNT_ID, storage)).toBe('storage-value');
    const accountNext = rewriteAccountSecretForCurrentKey(ACCOUNT_ID, account)!;
    const storageNext = rewriteStorageSecretForCurrentKey(ACCOUNT_ID, storage)!;
    expect(rewriteAccountSecretForCurrentKey(ACCOUNT_ID, accountNext)).toBeNull();
    config.API_KEY_SECRET_PREVIOUS = '';
    expect(decryptAccountSecret(ACCOUNT_ID, accountNext)).toBe('account-value');
    expect(decryptStorageSecret(ACCOUNT_ID, storageNext)).toBe('storage-value');
    expect(() => decryptAccountSecret(ACCOUNT_ID, account)).toThrow();
  });
});

describe('token hashes', () => {
  test('a row hashed under the previous key still matches, and its candidates are named for the re-hash', async () => {
    const stored = hashSecretKey(TOKEN);
    rotate();
    const candidates = await candidateSecretKeyHashesAsync(TOKEN);
    expect(candidates).toHaveLength(4);
    expect(candidates).toEqual(candidateSecretKeyHashes(TOKEN));
    expect(candidates[0]).toBe(hashSecretKey(TOKEN));
    expect(previousKeyHashes(candidates)).toContain(stored);
    expect(previousKeyHashes(candidates)).not.toContain(candidates[0]);
    expect(await scryptHashCandidatesAsync(TOKEN)).toEqual(scryptHashCandidates(TOKEN));
    expect(scryptHashCandidates(TOKEN)).toContain(stored);
    expect(verifySecretKey(TOKEN, stored)).toBe(true);
  });

  test('outside a rotation only the current pair exists, and an old-key hash no longer matches', async () => {
    const stored = hashSecretKey(TOKEN);
    config.API_KEY_SECRET = NEW_KEY;
    resetTokenHashCache();
    const candidates = await candidateSecretKeyHashesAsync(TOKEN);
    expect(candidates).toHaveLength(2);
    expect(previousKeyHashes(candidates)).toEqual([]);
    expect(candidates).not.toContain(stored);
    expect(verifySecretKey(TOKEN, stored)).toBe(false);
  });
});

describe('session secret handles', () => {
  test('a handle minted before the rotation still parses and re-mints from its stored hash', () => {
    const lookupId = newLookupId(Buffer.alloc(20, 7));
    const handle = mintHandle({ lookupId, prefix: 'sk-test-', rootSecret: OLD_KEY });
    const handleHash = createHash('sha256').update(handle).digest('hex');
    rotate();
    expect(parseHandle(handle, NEW_KEY).ok).toBe(false);
    expect(parseHandle(handle, masterKeysForReading()).ok).toBe(true);
    expect(remintHandle({ lookupId, prefix: 'sk-test-', handleHash, rootSecrets: masterKeysForReading() })).toBe(handle);
    expect(remintHandle({ lookupId, prefix: 'sk-test-', handleHash, rootSecrets: [NEW_KEY] })).toBeNull();
  });
});
