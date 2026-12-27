import { afterEach, describe, expect, test } from 'bun:test';
import { Activity, act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import { useAutoScroll } from '@kortix/ui/internal/hooks/use-auto-scroll';

/**
 * A sent message sits at the top of the viewport with its reply filling the page under it, the
 * way ChatGPT and Claude.ai move a chat (KRTX-5238), through the real hook. The room under the
 * content belongs to the sent message, never to the agent being busy: the old hook sized a room
 * that appeared while the agent worked and vanished when it stopped, the reported jumping.
 */

const win = new Window({ width: 1000, height: 600 });
let frames: ((t: number) => void)[] = [];
/** Run the queued animation frames at each time (ms), in order. */
const runFrames = (...times: number[]) => {
  for (const t of times) {
    const due = frames;
    frames = [];
    act(() => due.forEach((cb) => cb(t)));
  }
};
/** A ResizeObserver a test fires by hand (`live().resize`), the way layout fires it. */
const observers = new Set<TestResizeObserver>();
class TestResizeObserver {
  constructor(private readonly callback: () => void) {}
  observe() {
    observers.add(this);
  }
  unobserve() {}
  disconnect() {
    observers.delete(this);
  }
  fire() {
    this.callback();
  }
}
Object.defineProperties(globalThis, {
  window: { value: win, configurable: true },
  document: { value: win.document, configurable: true },
  // Frames run only when a test runs them (`runFrames`), at the times it names.
  requestAnimationFrame: {
    value: (cb: (t: number) => void) => frames.push(cb),
    configurable: true,
  },
  cancelAnimationFrame: { value: () => {}, configurable: true },
  ResizeObserver: { value: TestResizeObserver, configurable: true },
  MutationObserver: { value: win.MutationObserver, configurable: true },
  IS_REACT_ACT_ENVIRONMENT: { value: true, configurable: true },
});

interface Rect {
  top: number;
  height: number;
}

const stubRect = (el: Element, rect: Rect) => {
  Object.defineProperty(el, 'getBoundingClientRect', {
    value: () => ({
      top: rect.top,
      bottom: rect.top + rect.height,
      height: rect.height,
      left: 0,
      right: 0,
      width: 0,
      x: rect.top,
      y: rect.top,
      toJSON: () => ({}),
    }),
    configurable: true,
  });
};

/** A viewport over `scrollHeight` px of content; `scrollTop` is a plain value the hook writes. */
const stubViewport = (el: Element, clientHeight: number, scrollHeight = clientHeight) => {
  let top = 0;
  Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = v), configurable: true });
};

/** The stubbed geometry of one fixture row. */

interface Row {
  id: string;
  top: number;
  height: number;
  /** Carries `data-turn-continues` (a compaction or the work after it). */
  continues?: boolean;
}

let autoRef: ReturnType<typeof useAutoScroll> | null = null;

function Harness({ rows }: { rows: Row[] }) {
  const auto = useAutoScroll({ hasContent: true });
  // Captured in an effect, not render: the test drives the hook's public
  // methods (scrollToBottom) from outside act() via this module-level ref.
  useEffect(() => {
    autoRef = auto;
  });
  return (
    <div ref={auto.scrollRef} data-test="scroll">
      <div ref={auto.contentRef} data-test="content">
        {rows.map((row) => (
          <div
            key={row.id}
            data-turn-id={row.id}
            data-turn-continues={row.continues ? '' : undefined}
          >
            <button type="button" aria-expanded={false} />
          </div>
        ))}
        <div ref={auto.spacerElRef} data-test="spacer" />
      </div>
    </div>
  );
}

// DOM values are typed through the global document (lib.dom) while the
// runtime objects are happy-dom's — the same lie every happy-dom test here
// tells (game-of-life.test.tsx). `win` is only for the runtime globals above.
const host = document.createElement('div');
document.body.appendChild(host);
const root = createRoot(host);

/** Mount the fixture and stub the geometry `sizeRoom` reads. */
function mount(rows: Row[], viewport = 600, scrollHeight = viewport) {
  act(() => {
    root.render(<Harness rows={rows} />);
  });
  const content = host.querySelector('[data-test="content"]')!;
  const scroll = host.querySelector('[data-test="scroll"]')!;
  stubViewport(scroll, viewport, scrollHeight);
  const els = Array.from(content.querySelectorAll('[data-turn-id]'));
  for (const [i, row] of rows.entries()) stubRect(els[i]!, { top: row.top, height: row.height });
  // The spacer lives at the end of the content: its top edge is the content end.
  const end = rows.reduce((max, r) => Math.max(max, r.top + r.height), 0);
  stubRect(content.querySelector('[data-test="spacer"]')!, { top: end, height: 0 });
  return { content, scroll };
}

/**
 * A live layout: each row's rect and the spacer's follow `scrollTop`, `scrollHeight` is the
 * content plus the room, and a shorter content clamps `scrollTop` the way a browser does.
 */
function live(rows: { id: string; height: number }[], initialViewport = 600) {
  let viewport = initialViewport;
  const heights = new Map(rows.map((row) => [row.id, row.height] as const));
  act(() => {
    root.render(<Harness rows={rows.map((row) => ({ id: row.id, top: 0, height: row.height }))} />);
  });
  const el = host.querySelector<HTMLElement>('[data-test="scroll"]')!;
  const content = host.querySelector('[data-test="content"]')!;
  const spacer = content.querySelector<HTMLElement>('[data-test="spacer"]')!;
  let top = 0;
  const contentEnd = () => [...heights.values()].reduce((sum, h) => sum + h, 0);
  const room = () => parseFloat(spacer.style.height || '0');
  // A browser rounds it, and never reports less than the viewport.
  const scrollHeight = () => Math.max(viewport, Math.round(contentEnd() + room()));
  const max = () => scrollHeight() - viewport;
  Object.defineProperty(el, 'clientHeight', { get: () => viewport, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { get: scrollHeight, configurable: true });
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = Math.min(Math.max(0, v), max())), configurable: true });
  const rowEls = Array.from(content.querySelectorAll('[data-turn-id]'));
  const docTop = (id: string) => {
    let y = 0;
    for (const [rowId, h] of heights) {
      if (rowId === id) return y;
      y += h;
    }
    return y;
  };
  rows.forEach((row, i) => {
    stubLive(rowEls[i]!, () => docTop(row.id) - top, () => heights.get(row.id)!);
    stubLive(rowEls[i]!.querySelector('button')!, () => docTop(row.id) - top, () => 20);
  });
  /** A row changes height: the browser lays out and clamps, then its observers run, then it paints. */
  const layout = (id: string, height: number) => {
    heights.set(id, height);
    top = Math.min(top, max());
    act(() => observers.forEach((observer) => observer.fire()));
  };
  /** The reader presses a control: React flips its state in the same event. */
  const press = (control: Element, event: Event = new win.MouseEvent('click', { bubbles: true }) as unknown as Event) => {
    act(() => void control.dispatchEvent(event));
    control.setAttribute('aria-expanded', String(control.getAttribute('aria-expanded') === 'false'));
  };
  const toggleOf = (id: string) => rowEls[rows.findIndex((row) => row.id === id)]!.querySelector('button')!;
  stubLive(spacer, () => contentEnd() - top, room);
  return {
    el,
    room,
    max,
    layout,
    press,
    toggleOf,
    /** The composer shrinks or a panel closes: the viewport changes size, the content does not. */
    resizeViewport: (height: number) => {
      viewport = height;
      top = Math.min(top, max());
      act(() => observers.forEach((observer) => observer.fire()));
    },
    /** Where a row's header is in the viewport. */
    rowTop: (id: string) => docTop(id) - top,
    /** The reader presses a row's header; its content then takes `height`. */
    toggle: (id: string, height: number) => {
      press(toggleOf(id));
      layout(id, height);
    },
    /** The scroll event of the last move, delivered in the next frame before its layout. */
    scrollEvent: () => {
      act(() => void el.dispatchEvent(new win.Event('scroll') as unknown as Event));
      runFrames(2000);
    },
    /** A settle, the way the content observer drives one. */
    settle: () => act(() => autoRef?.scrollToBottom()),
    /** A row changes height: the browser clamps first, then the observer settles on the next frame. */
    resize: (id: string, height: number) => {
      layout(id, height);
      runFrames(1000);
    },
    /** The reader scrolls: the scroll event follows the move. */
    scrollTo: (y: number) => {
      top = y;
      act(() => {
        el.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -1 }) as unknown as Event);
        el.dispatchEvent(new win.Event('scroll') as unknown as Event);
      });
    },
  };
}

const stubLive = (el: Element, top: () => number, height: () => number) => {
  Object.defineProperty(el, 'getBoundingClientRect', {
    value: () => ({ top: top(), bottom: top() + height(), height: height(), left: 0, right: 0, width: 0, x: 0, y: top(), toJSON: () => ({}) }),
    configurable: true,
  });
};

/** The spacer height after a settle (`scrollToBottom` drives one). */
function spacerHeight(): string | null {
  const spacer = host.querySelector<HTMLElement>('[data-test="spacer"]');
  act(() => autoRef?.scrollToBottom());
  return spacer?.style.height ?? null;
}

afterEach(async () => {
  await act(async () => root.render(null));
  autoRef = null;
  frames = [];
});

describe('a sent message sits at the top, its reply fills the page under it', () => {
  test('a session opened from the list ends with the 24 px gap only', () => {
    mount([
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 40 },
    ]);
    expect(spacerHeight()).toBe('24px');
  });

  test('a send leaves one page under the sent message: 600 − 16 − 40 = 544 px', () => {
    mount([
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 40 },
    ]);
    act(() => autoRef?.anchorTurn('u1'));
    expect(spacerHeight()).toBe('544px');
  });

  test('the room shrinks as the reply grows, so the content height and the screen stay put', () => {
    const rows = [
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 40 },
    ];
    mount(rows);
    act(() => autoRef?.anchorTurn('u1'));
    expect(spacerHeight()).toBe('544px');
    // The reply streamed 200 px, the turn ended, another agent's report folded in under it.
    mount([
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 240 },
      { id: 'report', top: 640, height: 20, continues: true },
    ]);
    expect(spacerHeight()).toBe('324px');
  });

  test('a turn above the view that shrinks never opens blank space under the content', () => {
    // A live layout: rects follow scrollTop, scrollHeight is the content plus the room.
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 900 }]);
    act(() => autoRef?.anchorTurn('u1'));
    page.settle();
    // 900 px of reply: more than the page, so only the gap, and the view at the end (1324 − 600).
    expect(page.room()).toBe(24);
    expect(page.el.scrollTop).toBe(724);
    // The turn above scrolls out and stands in 80 px shorter, three times: the browser clamps
    // the view, so the lines on screen stay put and the end stays the end.
    for (const height of [320, 240, 160]) {
      page.resize('u0', height);
      expect(page.room()).toBe(24);
      expect(page.el.scrollHeight - page.el.scrollTop - page.el.clientHeight).toBe(0);
    }
    expect(page.el.scrollTop).toBe(484);
  });

  test('the sent message stays where the glide lands: a long reply runs on below, the chevron offers its end', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 40 }]);
    act(() => autoRef?.anchorTurn('u1'));
    runFrames(0, 225, 450);
    // At the top: 400 px above it, then the page of room under it (600 − 16 − 40).
    expect(page.el.scrollTop).toBe(384);
    expect(page.el.dataset.follow).toBe('false');
    // The reply streams 1500 px: the view does not follow it.
    page.resize('u1', 1540);
    expect(page.el.scrollTop).toBe(384);
    expect(autoRef?.chevron.getState()).toBe(true);
  });

  test('a reply longer than the page leaves only the gap, and the viewport glides to the end', () => {
    // 2000 px of content and the 24 px gap: the end is 2024 − 600.
    const { scroll } = mount([{ id: 'u0', top: 0, height: 2000 }], 600, 2024);
    act(() => autoRef?.anchorTurn('u0'));
    expect(spacerHeight()).toBe('24px');
    expect((scroll as HTMLElement).dataset.follow).toBe('true');
    runFrames(0, 225, 450);
    expect((scroll as HTMLElement).scrollTop).toBe(1424);
  });

  test('the send glide eases toward the end and re-aims when the end moves mid-glide', () => {
    const { scroll } = mount([{ id: 'u0', top: 0, height: 2000 }], 600, 2000);
    const el = scroll as HTMLElement;
    act(() => autoRef?.anchorTurn('u0'));
    runFrames(0, 225);
    // Halfway in time is 87.5% of the way on the ease-out curve: 1400 × 0.875.
    expect(el.scrollTop).toBe(1225);
    // The reply grew 300 px during the glide: it lands on the new end, not the old one.
    Object.defineProperty(scroll, 'scrollHeight', { value: 2300, configurable: true });
    runFrames(450);
    expect(el.scrollTop).toBe(1700);
  });

  test('the send glide waits for the sent message to render', () => {
    const { scroll } = mount([{ id: 'u0', top: 0, height: 2000 }], 600, 2000);
    act(() => autoRef?.anchorTurn('later'));
    runFrames(0, 450);
    expect((scroll as HTMLElement).scrollTop).toBe(0);
  });
});

describe('a row the reader opens or closes stays under the pointer (KRTX-6049)', () => {
  /** u0 400, a tool row 40, the answer 500: following at the end (940 + 24 − 600 = 364). */
  const atEnd = () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'row', height: 40 }, { id: 'u1', height: 500 }]);
    page.settle();
    expect(page.el.scrollTop).toBe(364);
    expect(page.rowTop('row')).toBe(36);
    return page;
  };

  test('opening a row at the end moves nothing: the content grows under it and the follow stops', () => {
    const page = atEnd();
    page.toggle('row', 340);
    expect(page.rowTop('row')).toBe(36);
    expect(page.el.scrollTop).toBe(364);
    expect(page.el.dataset.follow).toBe('false');
    expect(autoRef?.chevron.getState()).toBe(true);
    // The answer goes on streaming under it.
    page.layout('u1', 700);
    expect(page.rowTop('row')).toBe(36);
  });

  test('closing it again is back at the end, and follows again', () => {
    const page = atEnd();
    page.toggle('row', 340);
    page.toggle('row', 40);
    expect(page.rowTop('row')).toBe(36);
    expect(page.room()).toBe(24);
    expect(page.el.dataset.follow).toBe('true');
    page.layout('u1', 520);
    expect(page.el.scrollTop).toBe(384);
  });

  test('closing a row at the end keeps it in place; the next words fill the space, then the view follows', () => {
    const page = live([{ id: 'u0', height: 600 }, { id: 'row', height: 340 }, { id: 'u1', height: 100 }]);
    page.settle();
    expect(page.rowTop('row')).toBe(136);
    page.toggle('row', 40);
    expect(page.rowTop('row')).toBe(136);
    expect(page.room()).toBe(324);
    // 200 px of words fill the space: nothing moves.
    page.layout('u1', 300);
    expect(page.rowTop('row')).toBe(136);
    expect(page.room()).toBe(124);
    // 150 px more: the space is used up, and the newest line stays in view.
    page.layout('u1', 450);
    expect(page.room()).toBe(24);
    expect(page.el.scrollTop).toBe(page.max());
  });

  test('closing a row a little above the end keeps it in place, and the view does not start to follow', () => {
    const page = live([{ id: 'u0', height: 600 }, { id: 'row', height: 340 }, { id: 'u1', height: 100 }]);
    page.settle();
    page.scrollTo(344);
    runFrames(100);
    const before = page.rowTop('row');
    page.toggle('row', 40);
    expect(page.rowTop('row')).toBe(before);
    page.scrollEvent();
    expect(page.rowTop('row')).toBe(before);
    expect(page.el.dataset.follow).toBe('false');
  });

  test('the space it leaves is never one to scroll into: it goes as the reader scrolls up', () => {
    const page = live([{ id: 'u0', height: 600 }, { id: 'row', height: 340 }, { id: 'u1', height: 100 }]);
    page.settle();
    page.toggle('row', 40);
    page.scrollTo(364);
    runFrames(100);
    expect(page.el.scrollTop).toBe(364);
    expect(page.max()).toBe(364);
    page.scrollTo(100);
    runFrames(200);
    expect(page.room()).toBe(24);
  });

  test('a key toggles it the same way', () => {
    const page = atEnd();
    page.press(page.toggleOf('row'), new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event);
    page.resize('row', 340);
    expect(page.rowTop('row')).toBe(36);
  });

  test('a press that opens nothing, or opens a menu, leaves the follow alone', () => {
    const page = atEnd();
    // The control stays as it was, and a line lands in the same frame.
    act(() => void page.toggleOf('row').dispatchEvent(new win.MouseEvent('click', { bubbles: true }) as unknown as Event));
    page.layout('u1', 700);
    expect(page.el.scrollTop).toBe(page.max());
    // It opens content that takes no space, and a line lands two frames later.
    page.press(page.toggleOf('row'));
    runFrames(16, 32);
    page.layout('u1', 800);
    expect(page.el.scrollTop).toBe(page.max());
    page.toggleOf('row').setAttribute('aria-haspopup', 'menu');
    page.toggle('row', 80);
    expect(page.el.scrollTop).toBe(page.max());
    expect(page.el.dataset.follow).toBe('true');
  });

  test('a control that leaves once pressed ("Show all") holds its turn', () => {
    const page = atEnd();
    const control = page.toggleOf('row');
    page.press(control);
    control.remove();
    page.layout('row', 340);
    expect(page.rowTop('row')).toBe(36);
    expect(page.el.dataset.follow).toBe('false');
  });

  test('in a chat shorter than the page nothing scrolls, and the follow goes on', () => {
    const page = live([{ id: 'u0', height: 100 }, { id: 'row', height: 40 }, { id: 'u1', height: 230 }]);
    page.settle();
    expect(page.room()).toBe(24);
    page.layout('u1', 240);
    expect(page.room()).toBe(24);
    page.toggle('row', 140);
    expect(page.el.scrollTop).toBe(0);
    expect(page.room()).toBe(24);
    expect(page.el.dataset.follow).toBe('true');
    // The answer grows past the page: its newest line stays in view.
    page.layout('u1', 900);
    expect(page.max()).toBeGreaterThan(0);
    expect(page.el.scrollTop).toBe(page.max());
  });

  test('a "Show more" under the text it opens keeps the text in place, and "Show less" the control', () => {
    const page = live([{ id: 'u0', height: 100 }, { id: 'text', height: 200 }, { id: 'u1', height: 700 }]);
    page.settle();
    page.scrollTo(80);
    runFrames(100);
    // The control sits at the bottom edge of the text it opens.
    const control = page.toggleOf('text');
    const region = document.createElement('div');
    region.id = 'clamped';
    control.before(region);
    control.setAttribute('aria-controls', 'clamped');
    let height = 200;
    stubLive(region, () => page.rowTop('text'), () => height);
    stubLive(control, () => page.rowTop('text') + height, () => 20);
    page.press(control);
    height = 900;
    page.layout('text', 900);
    expect(page.rowTop('text')).toBe(20);
    // Read to its end, then closed from there: the control stays, the text above it folds down.
    page.scrollTo(700);
    runFrames(200);
    const at = page.rowTop('text') + height;
    page.press(control);
    height = 700;
    page.layout('text', 700);
    expect(page.rowTop('text') + height).toBe(at);
  });
});

describe('the view does not shake while the agent works (KRTX-6049)', () => {
  test('a new line is in view in the frame that paints it: no animation frame passes first', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 500 }]);
    page.settle();
    page.layout('u1', 560);
    expect(page.el.scrollTop).toBe(page.max());
  });

  test('the live turn folds its steps: the lines on screen stay, the next words fill the space', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 700 }]);
    page.settle();
    const before = page.rowTop('u1');
    page.layout('u1', 500);
    expect(page.rowTop('u1')).toBe(before);
    expect(page.room()).toBe(224);
    page.layout('u1', 620);
    expect(page.rowTop('u1')).toBe(before);
    page.layout('u1', 760);
    expect(page.room()).toBe(24);
    expect(page.el.scrollTop).toBe(page.max());
  });

  test('a scroll event that reads the clamp before the observer runs does not lose the view', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 700 }]);
    page.settle();
    const before = page.rowTop('u1');
    // The previous line's scroll event lands after React folded the steps, before the observer.
    const observed = [...observers];
    observers.clear();
    page.layout('u1', 500);
    page.scrollEvent();
    observed.forEach((observer) => observers.add(observer));
    page.layout('u1', 500);
    expect(page.rowTop('u1')).toBe(before);
  });

  test('a fold that would leave the screen mostly empty goes to the end instead', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 1200 }]);
    page.settle();
    page.layout('u1', 700);
    expect(page.room()).toBe(24);
    expect(page.el.scrollTop).toBe(page.max());
  });

  test('a viewport that grows opens no blank space: the end stays the end', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 700 }]);
    page.settle();
    page.resizeViewport(700);
    expect(page.room()).toBe(24);
    expect(page.el.scrollTop).toBe(page.max());
  });

  test('a fold under a sent message leaves it at the top of its page, and the view stays pinned', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 40 }]);
    act(() => autoRef?.anchorTurn('u1'));
    runFrames(0, 225, 450);
    page.layout('u1', 440);
    expect(page.rowTop('u1')).toBe(16);
    page.layout('u1', 140);
    page.scrollEvent();
    expect(page.rowTop('u1')).toBe(16);
    expect(page.el.dataset.follow).toBe('false');
  });

  test('a sent message that lands between two pixels stays there too when its busy row leaves', () => {
    const page = live([{ id: 'u0', height: 400.5 }, { id: 'u1', height: 40 }]);
    act(() => autoRef?.anchorTurn('u1'));
    runFrames(0, 225, 450);
    // The browser rounds the end up: the message lands half a pixel past its 16.
    expect(page.rowTop('u1')).toBe(15.5);
    page.layout('u1', 164);
    page.layout('u1', 140);
    expect(page.rowTop('u1')).toBe(15.5);
    expect(page.room()).toBeLessThanOrEqual(445);
  });
});

/**
 * A session view kept mounted behind the visible one (KRTX-5860) is hidden by its `<Activity>`:
 * `display: none` drops the scroll offset, and showing it again runs the layout effects anew.
 */
function keptView(heights: number[], viewport = 600) {
  const rows = heights.map((height, i) => ({ id: `u${i}`, top: 0, height }));
  const show = (mode: 'visible' | 'hidden') =>
    act(() => {
      root.render(
        <Activity mode={mode}>
          <Harness rows={rows} />
        </Activity>,
      );
    });
  show('visible');
  const el = host.querySelector<HTMLElement>('[data-test="scroll"]')!;
  const spacer = host.querySelector<HTMLElement>('[data-test="spacer"]')!;
  let shown = true;
  let top = 0;
  const contentEnd = heights.reduce((sum, h) => sum + h, 0);
  const room = () => parseFloat(spacer.style.height || '0');
  const max = () => Math.max(0, contentEnd + room() - viewport);
  Object.defineProperty(el, 'clientHeight', { get: () => (shown ? viewport : 0), configurable: true });
  Object.defineProperty(el, 'scrollHeight', { get: () => (shown ? contentEnd + room() : 0), configurable: true });
  Object.defineProperty(el, 'scrollTop', {
    get: () => (shown ? top : 0),
    set: (v: number) => {
      if (shown) top = Math.min(Math.max(0, v), max());
    },
    configurable: true,
  });
  stubRect(spacer, { top: contentEnd, height: 0 });
  // The first settle, the way the content observer drives one once layout exists.
  act(() => autoRef?.scrollToBottom());
  return {
    el,
    end: () => max(),
    /** The reader scrolls up to `y`: the wheel says why, the scroll event follows the move. */
    readTo: (y: number) => {
      act(() => el.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -1 })));
      top = y;
      act(() => el.dispatchEvent(new window.Event('scroll')));
      runFrames(100);
    },
    hide: () => {
      show('hidden');
      shown = false;
      top = 0;
      runFrames(200);
    },
    show: () => {
      shown = true;
      show('visible');
    },
  };
}

describe('a session view shown again after its <Activity> hid it (KRTX-5860)', () => {
  test('a reader above the end is put back where they were', () => {
    const view = keptView([600, 600, 600]);
    view.readTo(300);
    expect(view.el.dataset.follow).toBe('false');
    view.hide();
    view.show();
    expect(view.el.scrollTop).toBe(300);
    expect(view.el.dataset.follow).toBe('false');
  });

  test('a reader at the end comes back at the end, still following', () => {
    const view = keptView([600, 600, 600]);
    expect(view.el.scrollTop).toBe(view.end());
    view.hide();
    view.show();
    expect(view.el.scrollTop).toBe(view.end());
    expect(view.el.dataset.follow).toBe('true');
  });
});
