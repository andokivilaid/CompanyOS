import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { SecretValueStatus } from '@kortix/api-contract';
import { secretEnvValueIssue } from '@kortix/api-contract/secret-env-value';
import { config } from '../../config';
import { masterKeysForReading, openWithMasterKeys } from '../../shared/master-key';
import { SecretUndecryptableError } from '../../secrets/undecryptable';

const ENVELOPE_VERSION = 'v1';
const GCM_AUTH_TAG_LENGTH = 16;

function b64url(input: Buffer): string {
  return input.toString('base64url');
}

function fromB64url(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

function projectSecretKey(projectId: string, masterKey: string = config.API_KEY_SECRET): Buffer {
  if (!masterKey) {
    throw new Error('API_KEY_SECRET not configured; cannot encrypt project secrets');
  }
  const key = hkdfSync(
    'sha256',
    Buffer.from(masterKey, 'utf8'),
    Buffer.from(projectId, 'utf8'),
    Buffer.from('kortix-project-secret-v1', 'utf8'),
    32,
  );
  return Buffer.from(key);
}

export function encryptProjectSecret(projectId: string, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', projectSecretKey(projectId), iv, {
    authTagLength: GCM_AUTH_TAG_LENGTH,
  });
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENVELOPE_VERSION}:${b64url(iv)}:${b64url(tag)}:${b64url(ciphertext)}`;
}

/**
 * Decrypt with the current master key, then with the previous one during a
 * rotation (shared/master-key.ts). GCM's tag decides which key wrote it.
 */
export function decryptProjectSecret(projectId: string, valueEnc: string): string {
  return openWithMasterKeys((masterKey) => decryptProjectSecretWith(projectId, valueEnc, masterKey));
}

/**
 * The envelope re-encrypted under the current master key when only the
 * previous key opens it; null when the current key already does. Throws when
 * no key opens it. Used by scripts/rotate-master-key.ts.
 */
export function rewriteProjectSecretForCurrentKey(projectId: string, valueEnc: string): string | null {
  const [current] = masterKeysForReading();
  try {
    decryptProjectSecretWith(projectId, valueEnc, current!);
    return null;
  } catch {
    return encryptProjectSecret(projectId, decryptProjectSecret(projectId, valueEnc));
  }
}

function decryptProjectSecretWith(projectId: string, valueEnc: string, masterKey: string): string {
  const [version, ivB64, tagB64, ciphertextB64] = valueEnc.split(':');
  if (
    version !== ENVELOPE_VERSION ||
    !ivB64 ||
    !tagB64 ||
    ciphertextB64 === undefined
  ) {
    throw new Error('Unsupported project secret envelope');
  }
  const tag = fromB64url(tagB64);
  if (tag.length !== GCM_AUTH_TAG_LENGTH) {
    throw new Error('Unsupported project secret auth tag length');
  }
  const decipher = createDecipheriv('aes-256-gcm', projectSecretKey(projectId, masterKey), fromB64url(ivB64), {
    authTagLength: GCM_AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(fromB64url(ciphertextB64)), decipher.final()]).toString(
    'utf8',
  );
}

/** Can this server decrypt the envelope? The plaintext is discarded. */
export function probeProjectSecret(projectId: string, valueEnc: string): SecretValueStatus {
  try {
    decryptProjectSecret(projectId, valueEnc);
    return 'ok';
  } catch {
    return 'undecryptable';
  }
}

/**
 * `probeProjectSecret`, plus why the sandbox environment cannot carry the
 * value as `name` (`secretEnvValueIssue`). One decrypt; the plaintext is
 * discarded.
 */
export function inspectProjectSecret(
  projectId: string,
  valueEnc: string,
  name: string,
): { status: SecretValueStatus; envIssue: 'contains_nul' | 'too_large' | null } {
  let value: string;
  try {
    value = decryptProjectSecret(projectId, valueEnc);
  } catch {
    return { status: 'undecryptable', envIssue: null };
  }
  return { status: 'ok', envIssue: secretEnvValueIssue(name, value) };
}

/** `decryptProjectSecret`, but a failure throws `SecretUndecryptableError` naming `label`. */
export function decryptNamedProjectSecret(
  projectId: string,
  valueEnc: string,
  label: string,
  remedy?: string,
): string {
  try {
    return decryptProjectSecret(projectId, valueEnc);
  } catch {
    throw new SecretUndecryptableError(label, remedy);
  }
}
