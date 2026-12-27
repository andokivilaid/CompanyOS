'use client';

import { useLayoutEffect, useRef } from 'react';

/**
 * Slides the items of a row to their new places after a change of order, so it
 * shows which one moved. Only a change of order moves: an item added or taken
 * out, a wrap or a resize is instant. Items are found by `data-item`.
 */
export function useReorderMotion<T extends HTMLElement>(items: string[]) {
  const ref = useRef<T>(null);
  const last = useRef<{ items: string[]; places: Map<string, { x: number; y: number }> }>({ items: [], places: new Map() });

  // Every render, because the places before a reorder are the ones last drawn.
  // Offsets, not rects: a scroll or a slide still running must not count as a move.
  useLayoutEffect(() => {
    const nodes = [...(ref.current?.querySelectorAll<HTMLElement>('[data-item]') ?? [])];
    const { items: before, places } = last.current;
    const reordered =
      before.length === items.length &&
      before.some((item, index) => item !== items[index]) &&
      items.every((item) => before.includes(item));
    const next = new Map(nodes.map((node) => [node.dataset.item!, { x: node.offsetLeft, y: node.offsetTop }]));
    last.current = { items, places: next };
    if (!reordered || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const node of nodes) {
      const from = places.get(node.dataset.item!);
      const to = next.get(node.dataset.item!);
      if (!from || !to) continue;
      const x = from.x - to.x;
      const y = from.y - to.y;
      if (!x && !y) continue;
      node.animate(
        [{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }],
        // The theme's moderate duration and in-out curve: a thing already on screen changes place.
        { duration: 200, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' },
      );
    }
  });

  return ref;
}
