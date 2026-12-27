import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile } from '../src/fixtures/repo';

// The README renders on the git page with local media referenced by relative
// path. Nothing links the markup to the files, so a rename or a deletion breaks
// the README into a broken-image icon — which is how the showcase asset survived
// two re-records with no check behind it. These read the paths straight out of
// README.md; the source text is the contract.

const README = readRepoFile('README.md');

/** Every local `src="..."` the README references, in source order. */
function localImagePaths(): string[] {
  return [...README.matchAll(/<img\s[^>]*src="([^":]+)"/g)]
    .map((m) => m[1])
    .filter((src) => !src.startsWith('//'));
}

describe('rendered README intro', () => {
  const intro = execFileSync(
    'bun',
    ['-e', 'console.log(Bun.markdown.html(await Bun.stdin.text()))'],
    {
      input: README,
      encoding: 'utf8',
    },
  ).split('<h2>', 1)[0];

  it('leads with CompanyOS and not the competitor comparison', () => {
    expect(intro).toMatch(
      /<h1>Kortix CompanyOS<\/h1>\s*<p><strong>The open-source CompanyOS: the operating system for the AI-native company\.<\/strong><\/p>/,
    );
    expect(intro).not.toMatch(/Claude Cowork|ChatGPT Work/);
  });

  it('keeps the original cloud CTA, demo and docs links', () => {
    expect(intro).toMatch(
      /<a href="https:\/\/kortix\.com\/auth\?utm_source=github&amp;utm_medium=readme&amp;utm_campaign=readme_cta"><img [^>]+alt="TRY KORTIX CLOUD →"/,
    );
    expect(intro).toContain('src="apps/web/public/media/showcase/kortix-readme.gif"');
    expect(intro).toContain('href="https://kortix.com/docs/guide">Guide</a>');
    expect(intro).toContain('href="MANIFESTO.md">Manifesto</a>');
  });
});

describe('README media', () => {
  it('references at least one local asset', () => {
    expect(localImagePaths().length).toBeGreaterThan(0);
  });

  it('every referenced file exists in the repo', () => {
    const missing = localImagePaths().filter((p) => {
      try {
        // `src` is a URL: a space in a path is written %20.
        return !statSync(join(REPO_ROOT, decodeURI(p))).isFile();
      } catch {
        return true;
      }
    });
    expect(missing, `referenced but not in the repo:\n${missing.join('\n')}`).toEqual([]);
  });

  it('no referenced file is empty', () => {
    const empty = localImagePaths().filter((p) => {
      try {
        return statSync(join(REPO_ROOT, p)).size === 0;
      } catch {
        return false;
      }
    });
    expect(empty).toEqual([]);
  });
});
