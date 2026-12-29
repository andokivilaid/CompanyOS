import { useState, type DragEvent } from 'react';

/** `list` with `from` moved to the place of `onto`; as it was when either is missing. Pure. */
export function movedOnto<T>(list: readonly T[], from: string, onto: string, idOf: (item: T) => string): T[] {
  const start = list.findIndex((item) => idOf(item) === from);
  const end = list.findIndex((item) => idOf(item) === onto);
  if (start < 0 || end < 0 || start === end) return [...list];
  const next = [...list];
  next.splice(end, 0, ...next.splice(start, 1));
  return next;
}

/**
 * Dragging the items of one strip into another order. `type` keeps a drag of
 * one strip out of the others. A line shows on the side the item lands on.
 */
export function useDragOrder(type: string, ids: readonly string[], onMove: (from: string, onto: string) => void, enabled = true) {
  const [drag, setDrag] = useState<{ from: string; over: string | null } | null>(null);
  const props = (id: string) => ({
    draggable: enabled,
    onDragStart: (event: DragEvent) => {
      event.dataTransfer.setData(type, id);
      event.dataTransfer.effectAllowed = 'move';
      setDrag({ from: id, over: null });
    },
    onDragOver: (event: DragEvent) => {
      if (!drag || !event.dataTransfer.types.includes(type)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (drag.over !== id) setDrag({ ...drag, over: id });
    },
    onDragEnd: () => setDrag(null),
    onDrop: (event: DragEvent) => {
      if (!drag || !event.dataTransfer.types.includes(type)) return;
      event.preventDefault();
      if (drag.from !== id) onMove(drag.from, id);
      setDrag(null);
    },
  });
  /** The classes of an item: the dragged one fades, the one under it shows where the drop lands. */
  const className = (id: string) => {
    if (!drag) return '';
    if (drag.from === id) return 'opacity-50';
    if (drag.over !== id) return '';
    const after = ids.indexOf(drag.from) < ids.indexOf(id);
    return `before:bg-foreground/40 before:pointer-events-none before:absolute before:inset-y-1 before:w-0.5 before:rounded-full ${after ? 'before:-end-px' : 'before:-start-px'}`;
  };
  return { props, className };
}
