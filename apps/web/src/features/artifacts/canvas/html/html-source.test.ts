import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import {
  byTid,
  duplicate,
  elements,
  insert,
  kindOf,
  mergeSources,
  move,
  moveTo,
  parseSource,
  remove,
  renderForEditing,
  rootVariables,
  serializeSource,
  setRootVariable,
  setStyle,
  setText,
  tidOf,
  wrap,
} from './html-source';

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Cart</title>
<style>:root { --accent: #2f6fdf; --radius: 12px; } body { margin: 0 }</style>
</head><body><main style="padding: 64px"><h1>Your cart</h1><p>Two items</p><div class="row"><span>Pro</span><b>$240</b></div></main>
<script>document.body.dataset.ready = "1"</script></body></html>
`;

let win: Window;
beforeAll(() => {
  win = new Window();
  (globalThis as { DOMParser?: unknown }).DOMParser = win.DOMParser;
});
afterAll(() => {
  win.close();
});

const tidOfTag = (html: string, selector: string) => {
  const src = parseSource(html);
  return { src, tid: tidOf(src.doc, src.doc.querySelector(selector)!) };
};

describe('the source', () => {
  test('round-trips: doctype, head, styles and scripts come back as written', () => {
    const out = serializeSource(parseSource(PAGE));
    expect(out.startsWith('<!doctype html>\n<html lang="en">')).toBe(true);
    expect(out).toContain(':root { --accent: #2f6fdf; --radius: 12px; }');
    expect(out).toContain('<script>document.body.dataset.ready = "1"</script>');
    expect(out).toContain('<main style="padding: 64px"><h1>Your cart</h1>');
  });

  test('saving the same page again changes nothing (no line is added each time)', () => {
    const once = serializeSource(parseSource(PAGE));
    expect(serializeSource(parseSource(once))).toBe(once);
    const commented = serializeSource(parseSource(`${PAGE.trim()}\n<!-- a -->\n<!-- b -->\n`));
    expect(serializeSource(parseSource(commented))).toBe(commented);
  });

  test('a Cloudflare bot check saved into the file is dropped, the page\'s own scripts kept', () => {
    const edge = `<script>(function(){function c(){var b=a.contentDocument||(a.contentWindow&&a.contentWindow.document);if(b){var d=b.createElement('script');d.innerHTML="window.__CF$cv$params={r:'a1',t:'MTc='};";b.getElementsByTagName('head')[0].appendChild(d)}}if(document.body){var a=document.createElement('iframe');document.body.appendChild(a);c()}})();</script>`;
    const saved = PAGE.replace('</body>', `${edge}${edge.replace("r:'a1'", "r:'b2'")}</body>`);
    const out = serializeSource(parseSource(saved));
    expect(out).not.toContain('__CF$cv$params');
    expect(out).toBe(serializeSource(parseSource(PAGE)));
  });

  test('a comment written after </html> stays in the file', () => {
    expect(serializeSource(parseSource(`${PAGE.trim()}<!-- edited in code -->`))).toContain('</html>\n<!-- edited in code -->');
  });

  test('a tid is the element\'s place in document order; the drawn copy carries it, the saved source never does', () => {
    const src = parseSource(PAGE);
    const tags = elements(src.doc).map((el) => el.tagName.toLowerCase());
    expect(tags.slice(0, 6)).toEqual(['html', 'head', 'meta', 'title', 'style', 'body']);
    const h1 = tidOf(src.doc, src.doc.querySelector('h1')!);
    const drawn = renderForEditing(src, 'https://files.example/a/', 'window.bridge=1');
    expect(drawn).toContain(`<h1 data-kx-tid="${h1}">Your cart</h1>`);
    expect(drawn).toContain('<base href="https://files.example/a/">');
    expect(drawn).toContain('<script data-kx-ui="">window.bridge=1</script>');
    // The bridge and base go into a copy: tids still match the source's order.
    expect(serializeSource(src)).not.toContain('data-kx-tid');
    expect(serializeSource(src)).not.toContain('<base');
  });

  test('kinds: headings and short leaf text are text, containers are shapes, images are images', () => {
    const src = parseSource(PAGE.replace('<b>$240</b>', '<b>$240</b><img src="a.png" alt="Logo">'));
    expect(kindOf(src.doc.querySelector('h1')!)).toBe('text');
    expect(kindOf(src.doc.querySelector('main')!)).toBe('shape');
    expect(kindOf(src.doc.querySelector('img')!)).toBe('image');
  });
});

describe('edits', () => {
  test('setStyle writes inline style; an empty value removes the property and an empty style attribute', () => {
    const { src, tid } = tidOfTag(PAGE, 'h1');
    setStyle(src, tid, 'font-size', '48px');
    setStyle(src, tid, 'color', '#ff0000');
    expect(byTid(src.doc, tid)!.getAttribute('style')).toBe('font-size: 48px; color: #ff0000');
    setStyle(src, tid, 'font-size', '');
    setStyle(src, tid, 'color', '');
    expect(byTid(src.doc, tid)!.hasAttribute('style')).toBe(false);
  });

  test('a style keeps values as typed, and a ; inside url() or quotes does not split it', () => {
    const { src, tid } = tidOfTag(PAGE.replace('<h1>', `<h1 style="background: url('a;b.png'); font-family: &quot;A;B&quot;, serif">`), 'h1');
    setStyle(src, tid, 'color', '#FF0000');
    expect(byTid(src.doc, tid)!.getAttribute('style')).toBe(`background: url('a;b.png'); font-family: "A;B", serif; color: #FF0000`);
  });

  test('setText keeps inline marks and drops scripts, handlers and javascript: links', () => {
    const { src, tid } = tidOfTag(PAGE, 'p');
    setText(src, tid, 'Three <b>items</b><script>x()</script><img src=x onerror="steal()"><a href="javascript:x()">go</a>');
    const p = byTid(src.doc, tid)!;
    expect(p.innerHTML).toBe('Three <b>items</b><img src="x"><a>go</a>');
  });

  test('remove selects the parent; duplicate selects the copy right after', () => {
    const { src, tid } = tidOfTag(PAGE, 'p');
    const copy = duplicate(src, tid);
    expect(byTid(src.doc, copy)!.previousElementSibling!.tagName).toBe('P');
    expect(src.doc.querySelectorAll('main > p').length).toBe(2);
    const parent = remove(src, copy);
    expect(byTid(src.doc, parent!)!.tagName).toBe('MAIN');
    expect(src.doc.querySelectorAll('main > p').length).toBe(1);
  });

  test('move swaps with a sibling and returns the element\'s new tid', () => {
    const { src, tid } = tidOfTag(PAGE, 'p');
    const now = move(src, tid, -1);
    expect(src.doc.querySelector('main')!.firstElementChild!.tagName).toBe('P');
    expect(byTid(src.doc, now)!.tagName).toBe('P');
  });

  test('moveTo drops an element before a sibling, or into another box; never into itself', () => {
    const src = parseSource(PAGE);
    const at = (sel: string) => tidOf(src.doc, src.doc.querySelector(sel)!);
    // The price moves before the plan name in its row.
    moveTo(src, at('.row b'), at('.row'), at('.row span'));
    expect(src.doc.querySelector('.row')!.innerHTML).toBe('<b>$240</b><span>Pro</span>');
    // The heading moves into the row, as its last child.
    const h1 = moveTo(src, at('h1'), at('.row'), null);
    expect(byTid(src.doc, h1)!.parentElement!.className).toBe('row');
    expect(() => moveTo(src, at('main'), at('.row'), null)).toThrow(/into itself/);
  });

  test('wrap in a flex row puts the element in a new box with that layout', () => {
    const { src, tid } = tidOfTag(PAGE, 'h1');
    const box = byTid(src.doc, wrap(src, tid, 'row'))!;
    expect(box.getAttribute('style')).toBe('display: flex; flex-direction: row; gap: 16px');
    expect(box.firstElementChild!.tagName).toBe('H1');
  });

  test('insert goes inside a container, after a text element, or at the end of body', () => {
    const { src, tid } = tidOfTag(PAGE, 'main');
    const intoMain = byTid(src.doc, insert(src, tid, 'button'))!;
    expect(intoMain.parentElement!.tagName).toBe('MAIN');
    const h1 = tidOf(src.doc, src.doc.querySelector('h1')!);
    const afterH1 = byTid(src.doc, insert(src, h1, 'text'))!;
    expect(afterH1.previousElementSibling!.tagName).toBe('H1');
    const atEnd = byTid(src.doc, insert(src, null, 'box'))!;
    expect(atEnd.parentElement!.tagName).toBe('BODY');
  });

  test(':root variables are the page\'s tweaks: read and changed where they are declared', () => {
    const src = parseSource(PAGE);
    expect(rootVariables(src)).toEqual([{ name: '--accent', value: '#2f6fdf' }, { name: '--radius', value: '12px' }]);
    setRootVariable(src, '--accent', '#ff5500');
    expect(serializeSource(src)).toContain(':root { --accent: #ff5500; --radius: 12px; }');
  });

  test('a variable name is matched as written, never as a pattern', () => {
    const src = parseSource('<html><head><style>:root { --aa: 1px; --b: 2px; }</style></head><body></body></html>');
    setRootVariable(src, '--a+', '9px');
    setRootVariable(src, '--b\\', '9px');
    expect(rootVariables(src)).toEqual([{ name: '--aa', value: '1px' }, { name: '--b', value: '2px' }]);
  });

  test('a tid that is not an element index names nothing: a message from the page cannot reach a prototype', () => {
    const holders = [Array.prototype, Array] as unknown as Record<string, unknown>[];
    try {
      const src = parseSource(PAGE);
      for (const tid of ['__proto__', 'constructor', 'length', -1, 1.5, Number.NaN] as unknown as number[]) {
        expect(byTid(src.doc, tid)).toBeNull();
        expect(() => setText(src, tid, '<b>x</b>')).toThrow(/No element/);
      }
      for (const holder of holders) expect(Object.hasOwn(holder, 'innerHTML')).toBe(false);
    } finally {
      for (const holder of holders) delete holder.innerHTML;
    }
  });
});

describe('two writers (an agent wrote while this editor had changes)', () => {
  const edited = (html: string, change: (src: ReturnType<typeof parseSource>) => void) => {
    const src = parseSource(html);
    change(src);
    return serializeSource(src);
  };
  const retype = (selector: string, words: string) => (src: ReturnType<typeof parseSource>) => setText(src, tidOf(src.doc, src.doc.querySelector(selector)!), words);
  const restyle = (selector: string, prop: string, value: string) => (src: ReturnType<typeof parseSource>) => setStyle(src, tidOf(src.doc, src.doc.querySelector(selector)!), prop, value);

  test('changes to different tags on the same line are both kept', () => {
    const ours = edited(PAGE, retype('h1', 'Your bag'));
    const theirs = edited(PAGE, restyle('p', 'color', 'red'));
    const merged = mergeSources(PAGE, ours, theirs)!;
    expect(merged).toContain('<h1>Your bag</h1><p style="color: red">Two items</p>');
  });

  test('an element the agent added and a person\'s restyle are both kept', () => {
    const ours = edited(PAGE, restyle('b', 'color', 'green'));
    const theirs = PAGE.replace('</main>', '<footer>Checkout</footer></main>');
    const merged = mergeSources(PAGE, ours, theirs)!;
    expect(merged).toContain('<b style="color: green">$240</b></div><footer>Checkout</footer></main>');
  });

  test('both changing the same words is a conflict', () => {
    expect(mergeSources(PAGE, edited(PAGE, retype('h1', 'Bag')), edited(PAGE, retype('h1', 'Basket')))).toBeNull();
  });

  test('both inserting at the same place is a conflict; the same change twice is not', () => {
    expect(mergeSources(PAGE, PAGE.replace('</main>', '<i>a</i></main>'), PAGE.replace('</main>', '<i>b</i></main>'))).toBeNull();
    const same = edited(PAGE, retype('h1', 'Bag'));
    expect(mergeSources(PAGE, same, same)).toBe(same);
  });

  test('nothing changed on one side gives the other side', () => {
    const theirs = edited(PAGE, restyle('main', 'padding', '8px'));
    expect(mergeSources(PAGE, PAGE, theirs)).toBe(theirs);
    expect(mergeSources(PAGE, theirs, PAGE)).toBe(theirs);
  });

  test('a file written by hand (unquoted attributes) merges against its parsed form', () => {
    const base = '<!doctype html><html><body><p class=a>One</p>\n<p class=b>Two</p></body></html>';
    const ours = edited(base, retype('.a', 'Uno'));
    const theirs = base.replace('Two', 'Dos');
    expect(mergeSources(base, ours, theirs)).toContain('<p class="a">Uno</p>\n<p class="b">Dos</p>');
  });
});
