import { describe, expect, test } from 'bun:test';
import { bytesAddSecret } from './secret-scan';

// Built at run time: the repository's own secret scan reads this file.
const TOKEN = `ghp_${'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY1zA2'}`;
const ascii = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));
const MIB = 1024 * 1024;

describe('bytesAddSecret', () => {
  for (const [what, bytes] of [
    ['a file with a NUL byte', ascii(`\0PNG ${TOKEN} \0`)],
    ['a file that is not UTF-8', ascii(`caf\xe9 ${TOKEN}`)],
    ['UTF-16, little endian', new Uint8Array(Buffer.from(`\ufeffkey=${TOKEN}\r\n`, 'utf16le'))],
    ['UTF-16, big endian', new Uint8Array(Buffer.from(`\ufeffkey=${TOKEN}\r\n`, 'utf16le').swap16())],
    ['a large file, at its end', ascii(`${'x '.repeat(MIB)}${TOKEN}`)],
    ['a large file, across two windows', ascii(`${' '.repeat(MIB - 20)}${TOKEN}${' '.repeat(MIB)}`)],
  ] as const)
    test(`${what}: found`, async () => expect(await bytesAddSecret(null, bytes)).toBe(true));

  test('clean bytes, and a secret the old copy holds already, add none', async () => {
    expect(await bytesAddSecret(null, ascii(`\0${'data '.repeat(MIB)}`))).toBe(false);
    expect(await bytesAddSecret(ascii(`\0${TOKEN}`), ascii(`\0\0moved ${TOKEN}`))).toBe(false);
    expect(await bytesAddSecret(ascii(`\0${TOKEN}`), ascii(`\0${TOKEN} ${TOKEN.replace('aB3', 'zZ9')}`))).toBe(true);
  });
});
