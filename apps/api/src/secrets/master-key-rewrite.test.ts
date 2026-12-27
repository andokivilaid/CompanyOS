/**
 * The connection-credential rewrite moves both layers of a Kortix agent
 * account state (`ka1.<project>.<sealed>` inside the credential envelope).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { config } from '../config';
import { decryptProjectSecret, encryptProjectSecret } from '../projects/secrets/envelope';
import { rewriteConnectionCredential } from './master-key-rewrite';

const PROJECT_ID = '44444444-4444-4444-8444-444444444444';
const OLD_KEY = config.API_KEY_SECRET;
const NEW_KEY = `${OLD_KEY}-rotated-to-a-new-256-bit-key`;

afterEach(() => {
  config.API_KEY_SECRET = OLD_KEY;
  config.API_KEY_SECRET_PREVIOUS = '';
});

function agentState(): string {
  return `ka1.${PROJECT_ID}.${encryptProjectSecret(PROJECT_ID, JSON.stringify({ service: 'vault', data: { totp: 'synthetic' } }))}`;
}

describe('rewriteConnectionCredential', () => {
  test('moves the outer envelope and the agent state inside it to the current key', () => {
    const stored = encryptProjectSecret(PROJECT_ID, agentState());
    config.API_KEY_SECRET = NEW_KEY;
    config.API_KEY_SECRET_PREVIOUS = OLD_KEY;
    const next = rewriteConnectionCredential(PROJECT_ID, stored)!;
    expect(rewriteConnectionCredential(PROJECT_ID, next)).toBeNull();
    config.API_KEY_SECRET_PREVIOUS = '';
    const inner = decryptProjectSecret(PROJECT_ID, next);
    const sealed = inner.split('.').slice(2).join('.');
    expect(JSON.parse(decryptProjectSecret(PROJECT_ID, sealed))).toEqual({ service: 'vault', data: { totp: 'synthetic' } });
  });

  test('a current outer envelope around an old-key agent state is still rewritten', () => {
    const innerOld = agentState();
    config.API_KEY_SECRET = NEW_KEY;
    config.API_KEY_SECRET_PREVIOUS = OLD_KEY;
    const stored = encryptProjectSecret(PROJECT_ID, innerOld);
    const next = rewriteConnectionCredential(PROJECT_ID, stored);
    expect(next).not.toBeNull();
    config.API_KEY_SECRET_PREVIOUS = '';
    const sealed = decryptProjectSecret(PROJECT_ID, next!).split('.').slice(2).join('.');
    expect(() => decryptProjectSecret(PROJECT_ID, sealed)).not.toThrow();
  });

  test('a plain credential on the current key is left alone', () => {
    config.API_KEY_SECRET = NEW_KEY;
    config.API_KEY_SECRET_PREVIOUS = OLD_KEY;
    expect(rewriteConnectionCredential(PROJECT_ID, encryptProjectSecret(PROJECT_ID, 'plain-token'))).toBeNull();
  });
});
