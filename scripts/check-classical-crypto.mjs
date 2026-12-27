#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

// ponytail: literal, single-line heuristic; use a language-aware scanner for aliases or data flow.
const classical =
  /["'`](?:[REP]S(?:256|384|512)|EdDSA|Ed25519|Ed448|ECDSA|ECDH|RSA(?:-PSS|-OAEP|-SHA\d+)?|DSA)["'`]|\b(?:generateKeyPair(?:Sync)?|generateKey)\s*\(\s*["'`](?:rsa|rsa-pss|dsa|ec|ed25519|ed448|x25519|x448|dh)["'`]/i;
const firstParty = /^(?:apps|packages|scripts)\/.+\.(?:[cm]?[jt]sx?|py|go|rs|sh)$/;
const excluded =
  /(?:^|\/)(?:vendor|node_modules|dist|build|fixtures|__tests__|test|tests)\/|\.(?:test|spec|generated)\./;
const git = (...args) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });

try {
  if (process.argv.length !== 4) throw new Error('arguments');
  const refs = process.argv
    .slice(2)
    .map((ref) => git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim());
  const [base, head] = refs;
  const paths = git(
    'diff',
    '--name-only',
    '-z',
    '--diff-filter=AM',
    '--no-renames',
    base,
    head,
    '--',
  )
    .split('\0')
    .filter((path) => firstParty.test(path) && !excluded.test(path));
  let findings = 0;
  for (const path of paths) {
    const diff = git(
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-renames',
      '--unified=0',
      base,
      head,
      '--',
      path,
    );
    let lineNumber = 0;
    for (const line of diff.split('\n')) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        lineNumber = Number(hunk[1]);
        continue;
      }
      if (!lineNumber) continue;
      if (line.startsWith('+')) {
        const source = line.slice(1);
        if (
          classical.test(source) &&
          !/\/\/\s*crypto-compat:\s*\S|#\s*crypto-compat:\s*\S/.test(source)
        ) {
          // JSON quoting prevents filenames from injecting terminal or Actions commands.
          console.log(`${JSON.stringify(path)}:${lineNumber}: classical public-key crypto`);
          findings++;
        }
        lineNumber++;
      } else if (line.startsWith(' ')) lineNumber++;
    }
  }
  console.log(`crypto guard: ${findings} added-line finding(s)`);
  process.exitCode = findings ? 1 : 0;
} catch {
  console.error(
    'crypto guard: cannot inspect commits (provide valid base and head commits with complete history)',
  );
  process.exitCode = 2;
}
