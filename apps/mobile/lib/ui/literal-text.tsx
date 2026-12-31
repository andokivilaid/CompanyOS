import * as React from 'react';
// Namespace import: component tests that mock `react-native` with only the names they use still load this.
import * as RN from 'react-native';
import type { TextStyle } from 'react-native';

/**
 * Roobert joins some characters: `(5)` becomes a circled 5, `->` one arrow, `<<`
 * one mark. The screen then shows other characters than the text holds, so the
 * web app turns this off everywhere. Android has two ways, by element:
 *
 * - A text field takes it as a font variant: `LITERAL_FIELD_VARIANTS`.
 * - A `Text` cannot: React Native drops these two variants before they reach it,
 *   and logs an error for each. There `literalChildren` puts the first character
 *   of a join in a `Text` of its own. The font joins only inside one `Text`, and
 *   what is read aloud, selected and copied stays the same.
 *
 * iOS ignores the variants: `modules/kortix-context-menu/ios/KortixLiteralFont.m`
 * makes the font without the joins.
 */
export const LITERAL_FIELD_VARIANTS = ['no-common-ligatures', 'no-contextual'] satisfies TextStyle['fontVariant'];

/** The first character of each join in Roobert (its `calt` table). */
const JOIN = /(\((?=[1-9CRP]\))|<(?=[-–—<])|[-–—](?=>))/;

export function literalChildren(children: React.ReactNode): React.ReactNode {
  if (typeof children === 'string') {
    if (!JOIN.test(children)) return children;
    // `split` keeps the captured character: every second piece is one.
    return children.split(JOIN).map((piece, index) => (index % 2 ? <RN.Text key={index}>{piece}</RN.Text> : piece));
  }
  // Nested, not flattened: every other child keeps its place, so nothing remounts.
  if (Array.isArray(children)) {
    return children.some((child) => typeof child === 'string' && JOIN.test(child)) ? children.map(literalChildren) : children;
  }
  return children;
}
