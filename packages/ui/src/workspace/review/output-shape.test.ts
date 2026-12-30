import { describe, expect, test } from 'bun:test';
import { countByKind, groupByFolder, leadsWithOutputs, outputShape } from './output-shape';

const files = (...paths: string[]) => paths.map((path) => ({ path, additions: 10, deletions: 2 }));

describe('outputShape', () => {
  test('no files is a text answer', () => {
    expect(outputShape([])).toEqual({ kind: 'text' });
  });

  test('one document, one Markdown file, one page or one image is shown as itself', () => {
    for (const path of ['out/menu.pdf', 'docs/onboarding.md', 'site/index.html', 'deck.pptx', 'hero.png']) {
      expect(outputShape(files(path))).toEqual({ kind: 'single', main: path });
    }
  });

  test('only images is an image grid', () => {
    expect(outputShape(files('a.png', 'b.jpg', 'c.webp'))).toEqual({
      kind: 'images',
      paths: ['a.png', 'b.jpg', 'c.webp'],
    });
  });

  test('one video with its captions is one player', () => {
    expect(outputShape(files('launch.mp4', 'captions.srt'))).toEqual({
      kind: 'video',
      main: 'launch.mp4',
      rest: ['captions.srt'],
    });
  });

  test('a small code change shows its diff; a big one is summarised', () => {
    expect(outputShape(files('src/auth/session.ts')).kind).toBe('code-small');
    expect(outputShape([{ path: 'src/a.ts', additions: 600, deletions: 0 }]).kind).toBe('code-large');
    expect(outputShape(files('a.ts', 'b.ts', 'c.ts', 'd.ts')).kind).toBe('code-large');
  });

  test('mostly code with a README is still a code change', () => {
    expect(outputShape(files('README.md', 'src/a.ts', 'src/b.ts')).kind).toBe('code-small');
  });

  test('thousands of outputs are counted, not listed', () => {
    const many = Array.from({ length: 2418 }, (_, i) => `photos/sku-${i}.webp`);
    expect(outputShape(files(...many, 'manifest.csv')).kind).toBe('many');
  });

  test('different outputs show the document and list the rest', () => {
    expect(outputShape(files('menu.html', 'build_menu.py', 'menu.pdf'))).toEqual({
      kind: 'mixed',
      main: 'menu.pdf',
      rest: ['menu.html', 'build_menu.py'],
    });
  });
});

describe('the main output', () => {
  const main = (...paths: string[]) => {
    const shape = outputShape(files(...paths));
    return shape.kind === 'mixed' ? shape.main : shape.kind;
  };

  test('a video leads, over the notes and the page it was made from', () => {
    expect(main('ref/notes.md', 'src/index.html', 'src/scene.js', 'out/dog-1440.mp4', 'out/dog-720.mp4')).toBe('out/dog-1440.mp4');
  });

  test('Markdown leads only when nothing else can', () => {
    expect(main('README.md', 'chart.png')).toBe('chart.png');
    expect(main('README.md', 'notes.md')).toBe('README.md');
  });

  test('a page leads over a video among its own assets', () => {
    expect(main('site/index.html', 'site/assets/hero.mp4')).toBe('site/index.html');
  });
});

describe('leadsWithOutputs', () => {
  test('a video among code does; code with a README does not; a lone report does', () => {
    expect(leadsWithOutputs(['a.js', 'b.js', 'c.js', 'dog.mp4'])).toBe(true);
    expect(leadsWithOutputs(['README.md', 'src/a.ts'])).toBe(false);
    expect(leadsWithOutputs(['src/a.ts'])).toBe(false);
    expect(leadsWithOutputs(['report.md'])).toBe(true);
    expect(leadsWithOutputs([])).toBe(false);
  });
});

describe('countByKind', () => {
  test('counts each kind, largest first', () => {
    expect(countByKind(['a.webp', 'b.webp', 'manifest.csv'])).toEqual([
      { kind: 'image', count: 2 },
      { kind: 'document', count: 1 },
    ]);
  });
});

describe('groupByFolder', () => {
  test('groups by the top folder, largest first, with line totals', () => {
    const groups = groupByFolder(files('src/a.ts', 'src/b.ts', 'tests/a.test.ts', 'package.json'));
    expect(groups.map((g) => [g.folder, g.files.length, g.additions])).toEqual([
      ['src/', 2, 20],
      ['tests/', 1, 10],
      ['', 1, 10],
    ]);
  });

  test('goes one level deeper when one folder holds everything', () => {
    const groups = groupByFolder(files('src/billing/a.ts', 'src/billing/b.ts', 'src/ui/c.tsx'));
    expect(groups.map((g) => g.folder)).toEqual(['src/billing/', 'src/ui/']);
  });
});
