# Added-line classical public-key crypto guard

Run without credentials or dependencies:

```sh
node --test scripts/check-classical-crypto.test.mjs
node scripts/check-classical-crypto.mjs <base-commit> <head-commit>
```

The release workflow compares the release PR's base SHA (production) with its immutable head SHA. A manual rehearsal compares `origin/prod` at checkout time with the immutable dispatch SHA. Checkout fetches complete history. The guard compares those two trees, not a moving worktree or merge-base. Exit 0 means no matches, 1 means new matches, and 2 means inspection failed. The required release aggregator requires this job to succeed. There is no new dev PR workflow.

Coverage is intentionally narrow: added lines in tracked first-party JS/TS, Python, Go, Rust and shell files under `apps/`, `packages/` and `scripts/`. It flags quoted classical signing algorithm literals (RS/ES/PS 256/384/512, EdDSA, Ed25519/Ed448, ECDSA/ECDH and RSA/DSA variants) and literal `generateKeyPair`, `generateKeyPairSync` or `generateKey` calls for classical key types. Findings print JSON-quoted file paths and new-file line numbers, never matched source values. Missing history or Git errors fail closed.

Existing untouched lines and deletions do not trigger. Test/spec/generated files, fixtures, vendor, dependency and build directories are excluded. Symmetric algorithms such as HS256/AES and hybrid identifiers such as X25519MLKEM768 do not match. This does not classify an entire application or establish post-quantum safety.

## Compatibility exceptions

Required wire-protocol integrations may retain classical algorithms. Existing uses need no baseline allowlist. For a new or edited required use, review the protocol constraint and put `// crypto-compat: <specific reason>` (or `# crypto-compat: <specific reason>`) on that same line. Empty reasons do not suppress a match. This is a reviewed source exception, not an automatic assertion that the use is safe. Do not mark standalone classical crypto as hybrid merely because another line uses a post-quantum primitive.

## Known misses and limits

This is a single-line literal heuristic, not an AST, dependency or data-flow scanner. Aliases, computed names, multiline calls, configuration loaded from elsewhere, other languages/directories and transitive dependencies can evade it. Comments and unrelated string literals can match. A suppression marker is a review convention, not a security boundary or approval service. A renamed file is treated as an addition. A changed line can reflag an existing algorithm. It does not inspect live traffic, certificates, stored keys or external services. Use a language-aware scanner and a crypto inventory if those become requirements.

The test uses real temporary Git repositories and runs the CLI as a separate process. It covers new signing/key generation, location-only output, deletion, unchanged legacy, symmetric/hybrid cases, justified exceptions, empty exceptions, immutable heads, uncommitted changes, excluded paths and invalid refs. No live credentials are needed.
