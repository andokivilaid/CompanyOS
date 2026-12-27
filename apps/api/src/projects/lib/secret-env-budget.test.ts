import { describe, expect, test } from 'bun:test';
import { encryptProjectSecret } from '../secrets/envelope';
import { envSecretBytes } from './secret-env-budget';

const PROJECT = '00000000-0000-4000-8000-000000000001';
const row = (name: string, value: string, strategy = 'runtime', consumer: string | null = 'sandbox') => ({
  name,
  strategy,
  consumer,
  valueEnc: encryptProjectSecret(PROJECT, value),
});

describe('envSecretBytes', () => {
  test('counts NAME=VALUE\\0 from the envelope length, without decrypting', () => {
    expect(envSecretBytes([row('A', 'x'.repeat(1000)), row('BB', '漢')], 'Z')).toBe(1 + 2 + 1000 + 2 + 2 + 3);
  });

  test('a stored value over the per-variable limit is never delivered and uses no budget', () => {
    // dev 2026-12-02: one planted 1 MiB value made a 10-byte write fail with "would total 1645 KiB".
    expect(envSecretBytes([row('KV_T_1M', 'C'.repeat(1024 * 1024)), row('OK', 'v')], 'NEW')).toBe(2 + 2 + 1);
  });

  test('leaves out the KEY being written, rows outside the environment, and counts a KEY once', () => {
    const rows = [
      row('SAME', 'x'.repeat(10)),
      row('SAME', 'x'.repeat(30)),
      row('CONNECTOR', 'x'.repeat(5000), 'runtime', 'connector'),
      row('BROKER', 'x'.repeat(5000), 'broker', 'llm_gateway'),
      row('TARGET', 'x'.repeat(5000)),
    ];
    expect(envSecretBytes(rows, 'TARGET')).toBe(4 + 2 + 30);
  });
});
