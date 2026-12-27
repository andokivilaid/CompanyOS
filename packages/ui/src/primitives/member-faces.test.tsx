import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { IntlTestProvider } from '../test-utils/intl';
import { MemberFaces, moreFaces } from './member-faces';

const people = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `u${i}`, name: `Person ${i}`, email: `p${i}@example.test`, avatarUrl: null }));
const draw = (count: number, total?: number) =>
  renderToStaticMarkup(
    <IntlTestProvider>
      <MemberFaces people={people(count)} total={total} wrap={(person, face) => <i data-face={person.id}>{face}</i>} />
    </IntlTestProvider>,
  );
const faces = (html: string) => html.match(/data-face=/g)?.length ?? 0;
const counts = (html: string) => [...html.matchAll(/data-slot="avatar-group-count"[^>]*>([^<]*)</g)].map((match) => match[1]);

test('two thousand members draw five faces and one short count per width', () => {
  const html = draw(2_000);
  expect(faces(html)).toBe(5);
  expect(counts(html)).toEqual(['+2K', '+2K']);
  // The list carries a page of people; the total counts everyone.
  expect(counts(draw(20, 97))).toEqual(['+94', '+92']);
});

test('a small group shows everyone and no count', () => {
  expect(faces(draw(3))).toBe(3);
  expect(counts(draw(3))).toEqual([]);
  // Four fit on a desktop; a phone draws three and says one more.
  expect(counts(draw(4))).toEqual(['+1']);
});

test('the count stays short', () => {
  expect(moreFaces(8, 'en')).toBe('+8');
  expect(moreFaces(1_234, 'en')).toBe('+1.2K');
});
