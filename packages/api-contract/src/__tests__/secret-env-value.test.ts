import { describe, expect, test } from 'bun:test';
import { MAX_ENV_STRING_BYTES, envStringBytes } from '../compiled-agent-config-env';
import {
  SECRET_ENV_TOTAL_MAX_BYTES,
  SECRET_ENV_VALUE_MAX_BYTES,
  secretEnvValueIssue,
  secretValueWriteRefusal,
  withholdUndeliverableEnv,
} from '../secret-env-value';

const NUL = String.fromCharCode(0);

describe('secretEnvValueIssue', () => {
  test('a NUL anywhere in the value', () => {
    expect(secretEnvValueIssue('A', `before${NUL}after`)).toBe('contains_nul');
    expect(secretEnvValueIssue('A', NUL)).toBe('contains_nul');
    expect(secretEnvValueIssue('A', `x${NUL}`)).toBe('contains_nul');
  });

  test('the kernel limit counts NAME=VALUE and the trailing NUL, in UTF-8 bytes', () => {
    const name = 'KEY';
    const fits = 'a'.repeat(MAX_ENV_STRING_BYTES - name.length - 2);
    expect(envStringBytes(name, fits)).toBe(MAX_ENV_STRING_BYTES);
    expect(secretEnvValueIssue(name, fits)).toBeNull();
    expect(secretEnvValueIssue(name, `${fits}a`)).toBe('too_large');
    // 3 UTF-8 bytes per character: under the limit in UTF-16 units, over it in bytes.
    const cjk = '漢'.repeat(Math.ceil(MAX_ENV_STRING_BYTES / 3));
    expect(cjk.length).toBeLessThan(MAX_ENV_STRING_BYTES);
    expect(secretEnvValueIssue(name, cjk)).toBe('too_large');
  });

  test('values that an env var carries as they are', () => {
    for (const value of ['', 'line1\nline2', '$(id) `id` $HOME', '{"a":1}', '🔑 漢字 שלום', 'a'.repeat(100 * 1024)]) {
      expect(secretEnvValueIssue('A', value)).toBeNull();
    }
  });
});

describe('withholdUndeliverableEnv', () => {
  test('one poison secret among ten good ones: nine arrive, the poison is named, no value is reported', () => {
    const env: Record<string, string> = {};
    for (let i = 0; i < 9; i++) env[`GOOD_${i}`] = `value-${i}`;
    env.POISON = `before${NUL}after`;
    const withheld = withholdUndeliverableEnv(env);
    expect(Object.keys(env).sort()).toEqual([...Array(9)].map((_, i) => `GOOD_${i}`));
    expect(withheld).toEqual([{ name: 'POISON', issue: 'contains_nul', bytes: envStringBytes('POISON', `before${NUL}after`) }]);
    expect(JSON.stringify(withheld)).not.toContain('before');
  });

  test('a value over the kernel limit is withheld, the rest arrive', () => {
    const env: Record<string, string> = { BIG: 'C'.repeat(1024 * 1024), SMALL: 'ok' };
    expect(withholdUndeliverableEnv(env).map((w) => [w.name, w.issue])).toEqual([['BIG', 'too_large']]);
    expect(env).toEqual({ SMALL: 'ok' });
  });

  test('a 64–128 KiB value stored before the write limit keeps arriving', () => {
    const env = { LEGACY: 'x'.repeat(100 * 1024) };
    expect(withholdUndeliverableEnv(env)).toEqual([]);
    expect(Object.keys(env)).toEqual(['LEGACY']);
  });

  test('the total budget withholds the same names every time, in name order', () => {
    const value = 'v'.repeat(120 * 1024);
    const make = () => Object.fromEntries([...Array(12)].map((_, i) => [`S_${String(i).padStart(2, '0')}`, value]));
    const first = make();
    const withheld = withholdUndeliverableEnv(first);
    const kept = Object.keys(first);
    const keptBytes = kept.reduce((sum, name) => sum + envStringBytes(name, value), 0);
    expect(keptBytes).toBeLessThanOrEqual(SECRET_ENV_TOTAL_MAX_BYTES);
    expect(withheld.every((w) => w.issue === 'over_env_budget')).toBe(true);
    expect(kept.length + withheld.length).toBe(12);
    expect(withheld.map((w) => w.name)).toEqual([...withheld.map((w) => w.name)].sort());
    expect(kept.every((name) => withheld.every((w) => name < w.name))).toBe(true);
    const second = make();
    withholdUndeliverableEnv(second);
    expect(Object.keys(second)).toEqual(kept);
  });

  test('an over-limit value does not use the budget of the values after it', () => {
    const env = { A_BIG: 'x'.repeat(200 * 1024), B: 'y'.repeat(60 * 1024) };
    withholdUndeliverableEnv(env);
    expect(Object.keys(env)).toEqual(['B']);
  });
});

describe('secretValueWriteRefusal', () => {
  test('NUL is refused for every delivery, named, without the value', () => {
    for (const envDelivered of [true, false]) {
      const refusal = secretValueWriteRefusal({ label: 'KV_T_NUL', name: 'KV_T_NUL', value: `before${NUL}after`, envDelivered });
      expect(refusal?.code).toBe('secret_value_contains_nul');
      expect(refusal?.error).toContain('KV_T_NUL');
      expect(refusal?.error).not.toContain('before');
    }
  });

  test('64 KiB is accepted, one byte more is refused with the size', () => {
    const at = 'C'.repeat(SECRET_ENV_VALUE_MAX_BYTES);
    expect(secretValueWriteRefusal({ label: 'K', name: 'K', value: at, envDelivered: true })).toBeNull();
    const over = secretValueWriteRefusal({ label: 'K', name: 'K', value: `${at}C`, envDelivered: true });
    expect(over?.code).toBe('secret_value_too_large');
    expect(over?.error).toContain('65 KiB');
    expect(over?.error).not.toContain('CCCC');
    const mib = secretValueWriteRefusal({ label: 'K', name: 'K', value: 'C'.repeat(1024 * 1024), envDelivered: true });
    expect(mib?.error).toContain('1024 KiB');
  });

  test('a value that never enters the environment may be large', () => {
    expect(secretValueWriteRefusal({ label: 'K', name: 'K', value: 'C'.repeat(1024 * 1024), envDelivered: false })).toBeNull();
  });

  test('the total budget counts the other environment secrets', () => {
    const value = 'C'.repeat(60 * 1024);
    expect(secretValueWriteRefusal({ label: 'K', name: 'K', value, envDelivered: true, otherEnvBytes: 900 * 1024 })).toBeNull();
    const refusal = secretValueWriteRefusal({ label: 'K', name: 'K', value, envDelivered: true, otherEnvBytes: 1000 * 1024 });
    expect(refusal?.code).toBe('secret_env_budget_exceeded');
  });
});
