import { describe, expect, test } from 'bun:test';

import { barRowsFit, cardImageShape, cardListLayout, cellLink, checklistKey, foldedCount, masonryColumns, numericColumns, statTone } from './genui-layout';

describe('genui layout', () => {
  test('masonry puts each image in the shorter column, so a tall image never leaves a hole beside a short one', () => {
    // The headphones answer: a short landscape shot, a tall portrait, then a short one. CSS columns put the
    // first alone on the left and stacked the other two on the right; shortest-column fills the left.
    expect(masonryColumns([0.87, 1.31, 0.53])).toEqual([[0, 2], [1]]);
    expect(masonryColumns([0.75, 0.75, 0.75, 0.75])).toEqual([[0, 2], [1, 3]]);
    expect(masonryColumns([2, 0.5, 0.5, 0.5])).toEqual([[0], [1, 2, 3]]);
  });
  test('a card image keeps its own shape: a logo or near-square shot is an inset square, a photo keeps its ratio, extremes show whole', () => {
    expect(cardImageShape(0, 0)).toEqual({ ratio: 3 / 4, fit: 'cover', inset: false });
    expect(cardImageShape(800, 600)).toEqual({ ratio: 3 / 4, fit: 'cover', inset: false });
    // Near-square photos keep their own shape and fill the tile: no grey side bars.
    expect(cardImageShape(1280, 1441)).toEqual({ ratio: 1441 / 1280, fit: 'cover', inset: false });
    expect(cardImageShape(620, 720)).toEqual({ ratio: 720 / 620, fit: 'cover', inset: false });
    expect(cardImageShape(1000, 1000)).toEqual({ ratio: 1, fit: 'cover', inset: false });
    // An exactly square image up to 512 px is a brand logo or icon, not a photo: inset, shown whole.
    expect(cardImageShape(512, 512)).toEqual({ ratio: 1, fit: 'contain', inset: true });
    expect(cardImageShape(160, 90)).toEqual({ ratio: 1, fit: 'contain', inset: true });
    expect(cardImageShape(1200, 300)).toEqual({ ratio: 9 / 16, fit: 'contain', inset: false });
    expect(cardImageShape(600, 1200)).toEqual({ ratio: 4 / 3, fit: 'contain', inset: false });
    expect(cardImageShape(600, 780)).toEqual({ ratio: 1.3, fit: 'cover', inset: false });
    // Just past a limit (900x500 is a hair wider than 16:9): fill the tile, a 1% crop beats two bars.
    expect(cardImageShape(900, 500)).toEqual({ ratio: 9 / 16, fit: 'cover', inset: false });
  });
  test('the layout hint wins; without one, a grid only when most loaded images are photos', () => {
    const photo = cardImageShape(1920, 1080);
    const logo = cardImageShape(200, 200);
    expect(cardListLayout('list', [photo, photo])).toBe('list');
    expect(cardListLayout('grid', [logo, logo])).toBe('grid');
    expect(cardListLayout(undefined, [])).toBe('list');
    expect(cardListLayout(undefined, [photo, photo, logo])).toBe('grid');
    expect(cardListLayout(undefined, [photo, logo])).toBe('list');
    expect(cardListLayout(undefined, [logo, logo, logo])).toBe('list');
  });
});

describe('genui reading rules', () => {
  test('a delta is colored by what it means; without a tone, by its direction', () => {
    // Fewer open bugs is good news: the arrow points down and the color says good.
    expect(statTone({ delta: '-9 this week', tone: 'good' })).toEqual({ trend: 'down', tone: 'good' });
    expect(statTone({ delta: '+12%', trend: 'up', tone: 'bad' })).toEqual({ trend: 'up', tone: 'bad' });
    expect(statTone({ delta: '+12%' })).toEqual({ trend: 'up', tone: 'good' });
    expect(statTone({ delta: '\u22123 pts' })).toEqual({ trend: 'down', tone: 'bad' });
    expect(statTone({ delta: '0', trend: 'flat' })).toEqual({ trend: 'flat', tone: 'neutral' });
    expect(statTone({ delta: 'vs last week' })).toEqual({ trend: null, tone: 'neutral' });
  });

  test('a column of prices, percentages, or amounts reads as numbers; dates, times, and names do not', () => {
    const one = (...cells: unknown[]) => numericColumns(['x'], cells.map((cell) => [cell]))[0];
    expect(one('$1,200', '$90', '$15,400')).toBe(true);
    expect(one('8,400 EUR', '4,100 EUR')).toBe(true);
    expect(one('+4%', '-2%', '0%')).toBe(true);
    expect(one(120, '\u2014', '', 64)).toBe(true);
    expect(one('1.2M', '900K')).toBe(true);
    expect(one('07:00', '09:30')).toBe(false);
    expect(one('2026-01-05', '2026-01-06')).toBe(false);
    expect(one('10 am', '2 pm')).toBe(false);
    expect(one('v1.2.3')).toBe(false);
    expect(one('Alpha', 12)).toBe(false);
    expect(one('', null)).toBe(false);
  });

  test('a long list folds, and never hides only one or two rows', () => {
    expect(foldedCount(12, 10)).toBe(12);
    expect(foldedCount(13, 10)).toBe(10);
    expect(foldedCount(3, 5)).toBe(3);
  });

  test('bars turn into rows when their names do not fit under them', () => {
    const long = ['Search engine optimization', 'Paid social campaigns', 'Partner referrals', 'Email newsletter'];
    expect(barRowsFit(long, [[1, 2, 3, 4]], 350)).toBe(true);
    expect(barRowsFit(['Q1', 'Q2', 'Q3', 'Q4'], [[1, 2, 3, 4]], 350)).toBe(false);
    // Dates run left to right, and a bar below zero needs the zero line.
    expect(barRowsFit(['5 January 2026', '6 January 2026', '7 January 2026'], [[1, 2, 3]], 200)).toBe(false);
    expect(barRowsFit(long, [[1, -2, 3, 4]], 350)).toBe(false);
  });

  test('a cell that is only a web address links by its site name', () => {
    expect(cellLink('https://www.example.com/a/long/path')).toEqual({ href: 'https://www.example.com/a/long/path', label: 'example.com' });
    expect(cellLink('see https://example.com')).toBeNull();
    expect(cellLink('javascript:alert(1)')).toBeNull();
    expect(cellLink(12)).toBeNull();
    expect(cellLink('http://www.')).toEqual({ href: 'http://www.', label: 'www.' });
    // A pattern that backtracks takes minutes on this cell.
    expect(cellLink(`http://${'!'.repeat(500_000)} x`)).toBeNull();
  });

  test('a checklist keeps one key for one title and items', () => {
    expect(checklistKey('Pack', ['a', 'b'])).toBe(checklistKey('Pack', ['a', 'b']));
    expect(checklistKey('Pack', ['a', 'b'])).not.toBe(checklistKey('Pack', ['a', 'c']));
    expect(checklistKey('Pack', ['a', 'b'])).not.toBe(checklistKey('Pack', ['ab']));
  });
});
