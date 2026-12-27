/**
 * The project-secret envelope family (project secrets, connector and OAuth
 * credentials): the decrypt probe the secrets list reports per row, and the
 * named decrypt that session start uses (KRTX-1719).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { config } from '../../config';
import { SecretUndecryptableError } from '../../secrets/undecryptable';
import {
  decryptNamedProjectSecret,
  decryptProjectSecret,
  encryptProjectSecret,
  probeProjectSecret,
  rewriteProjectSecretForCurrentKey,
} from './envelope';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const PLAINTEXT = 'synthetic-secret-value';
const originalKey = config.API_KEY_SECRET;

afterEach(() => {
  config.API_KEY_SECRET = originalKey;
  config.API_KEY_SECRET_PREVIOUS = '';
});

/** Flip one character of the ciphertext segment: the GCM tag no longer matches. */
function damaged(envelope: string): string {
  const parts = envelope.split(':');
  const ciphertext = parts[3]!;
  parts[3] = `${ciphertext[0] === 'A' ? 'B' : 'A'}${ciphertext.slice(1)}`;
  return parts.join(':');
}

describe('probeProjectSecret', () => {
  test('a value written under the current key is ok', () => {
    expect(probeProjectSecret(PROJECT_ID, encryptProjectSecret(PROJECT_ID, PLAINTEXT))).toBe('ok');
  });

  test('a changed API_KEY_SECRET makes every earlier value undecryptable', () => {
    const envelope = encryptProjectSecret(PROJECT_ID, PLAINTEXT);
    config.API_KEY_SECRET = `${originalKey}-rotated`;
    expect(probeProjectSecret(PROJECT_ID, envelope)).toBe('undecryptable');
    config.API_KEY_SECRET = originalKey;
    expect(probeProjectSecret(PROJECT_ID, envelope)).toBe('ok');
  });

  test('a damaged, malformed or foreign-project envelope is undecryptable', () => {
    const envelope = encryptProjectSecret(PROJECT_ID, PLAINTEXT);
    expect(probeProjectSecret(PROJECT_ID, damaged(envelope))).toBe('undecryptable');
    expect(probeProjectSecret(PROJECT_ID, 'not-an-envelope')).toBe('undecryptable');
    expect(probeProjectSecret(PROJECT_ID, `v2:${envelope.slice(3)}`)).toBe('undecryptable');
    expect(probeProjectSecret(OTHER_PROJECT_ID, envelope)).toBe('undecryptable');
  });
});

describe('decryptNamedProjectSecret', () => {
  test('returns the value when the envelope decrypts', () => {
    const envelope = encryptProjectSecret(PROJECT_ID, PLAINTEXT);
    expect(decryptNamedProjectSecret(PROJECT_ID, envelope, 'Project secret OPENAI_API_KEY')).toBe(PLAINTEXT);
  });

  test('a failure throws SecretUndecryptableError naming the label, never the value', () => {
    const envelope = encryptProjectSecret(PROJECT_ID, PLAINTEXT);
    config.API_KEY_SECRET = `${originalKey}-rotated`;
    let thrown: unknown;
    try {
      decryptNamedProjectSecret(PROJECT_ID, envelope, 'Project secret OPENAI_API_KEY');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SecretUndecryptableError);
    const error = thrown as SecretUndecryptableError;
    expect(error.label).toBe('Project secret OPENAI_API_KEY');
    expect(error.message).toBe(
      "Project secret OPENAI_API_KEY cannot be decrypted with this server's encryption key. Re-enter its value.",
    );
    expect(error.message).not.toContain(PLAINTEXT);
  });
});

describe('a master-key rotation (API_KEY_SECRET_PREVIOUS)', () => {
  const NEW_KEY = `${originalKey}-rotated-to-a-new-256-bit-key`;

  test('a value written under the previous key still decrypts', () => {
    const envelope = encryptProjectSecret(PROJECT_ID, PLAINTEXT);
    config.API_KEY_SECRET = NEW_KEY;
    config.API_KEY_SECRET_PREVIOUS = originalKey;
    expect(decryptProjectSecret(PROJECT_ID, envelope)).toBe(PLAINTEXT);
    expect(probeProjectSecret(PROJECT_ID, envelope)).toBe('ok');
  });

  test('the rewrite moves a previous-key value to the current key and leaves a current one alone', () => {
    const old = encryptProjectSecret(PROJECT_ID, PLAINTEXT);
    config.API_KEY_SECRET = NEW_KEY;
    config.API_KEY_SECRET_PREVIOUS = originalKey;
    const rewritten = rewriteProjectSecretForCurrentKey(PROJECT_ID, old);
    expect(rewritten).not.toBeNull();
    expect(rewriteProjectSecretForCurrentKey(PROJECT_ID, rewritten!)).toBeNull();
    config.API_KEY_SECRET_PREVIOUS = '';
    expect(decryptProjectSecret(PROJECT_ID, rewritten!)).toBe(PLAINTEXT);
    expect(probeProjectSecret(PROJECT_ID, old)).toBe('undecryptable');
  });

  test('new values are written under the current key only', () => {
    config.API_KEY_SECRET = NEW_KEY;
    config.API_KEY_SECRET_PREVIOUS = originalKey;
    const envelope = encryptProjectSecret(PROJECT_ID, PLAINTEXT);
    config.API_KEY_SECRET_PREVIOUS = '';
    expect(decryptProjectSecret(PROJECT_ID, envelope)).toBe(PLAINTEXT);
    config.API_KEY_SECRET = originalKey;
    expect(probeProjectSecret(PROJECT_ID, envelope)).toBe('undecryptable');
  });

  test('a value no key opens still fails, and the rewrite reports it by throwing', () => {
    const envelope = encryptProjectSecret(PROJECT_ID, PLAINTEXT);
    config.API_KEY_SECRET = NEW_KEY;
    config.API_KEY_SECRET_PREVIOUS = `${originalKey}-some-other-key`;
    expect(probeProjectSecret(PROJECT_ID, envelope)).toBe('undecryptable');
    expect(() => rewriteProjectSecretForCurrentKey(PROJECT_ID, envelope)).toThrow();
  });
});
