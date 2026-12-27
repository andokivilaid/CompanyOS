/**
 * Strip everything from untrusted deck HTML that can run code or turn into code on re-parse.
 * Framework-free. `deck-model.parseDeck` runs it on every parse; ops run it on inserted HTML.
 */

/**
 * Removed outright. `noscript`, `noembed`, `noframes` and `xmp` parse their content as raw text
 * in a scripting-enabled document, so markup hidden there goes live after a serialize and a
 * re-parse (mXSS). `template` is handled separately (see `sanitize`).
 */
export const BLOCKED_TAGS =
  'script, iframe, frame, frameset, object, embed, applet, base, meta[http-equiv], noscript, noembed, noframes, xmp';

const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'background']);

/**
 * The `data:` URLs a deck keeps: a picture, a video or a sound (layout placeholders and pasted
 * images are `data:image/…`). Any other type (`text/html`, `application/xhtml+xml`, `text/xml`…)
 * can open as a document that runs script.
 */
const MEDIA_DATA_URL = /^data:(image|video|audio)\//;

/**
 * True for `javascript:`, `vbscript:` and every `data:` URL that is not a picture, video or
 * sound, ignoring whitespace and control chars.
 */
export function isScriptUrl(value: string): boolean {
  const v = value.replace(/[\u0000- ]/g, '').toLowerCase();
  if (v.startsWith('javascript:') || v.startsWith('vbscript:')) return true;
  return v.startsWith('data:') && !MEDIA_DATA_URL.test(v);
}

/** True for a `data:` URL, ignoring whitespace and control chars. */
const isDataUrl = (value: string) => /^data:/i.test(value.replace(/[\u0000- ]/g, ''));

/**
 * Remove script-like elements, `<base>`, `meta[http-equiv]`, every `on*` attribute, SVG
 * animations that rewrite an href, script URLs, and every `data:` URL of an SVG `<use>` (it
 * inserts that document as live markup, not as a picture). Removes every `<template>` (its
 * content is a separate fragment that `querySelectorAll` does not reach) except
 * `template[data-comments]`, whose content is reduced to its plain text.
 */
export function sanitize(root: Document | DocumentFragment | Element): void {
  for (const el of [...root.querySelectorAll(BLOCKED_TAGS)]) el.remove();
  for (const el of [...root.querySelectorAll('template')]) {
    if (!el.hasAttribute('data-comments')) {
      el.remove();
      continue;
    }
    const content = (el as HTMLTemplateElement).content;
    const text = content.textContent ?? '';
    while (content.firstChild) content.removeChild(content.firstChild);
    content.appendChild(el.ownerDocument.createTextNode(text));
  }
  const all = [...root.querySelectorAll('*')];
  if (root.nodeType === 1) all.unshift(root as Element);
  for (const el of all) {
    const tag = el.localName.toLowerCase();
    if ((tag === 'animate' || tag === 'set') && /href$/i.test(el.getAttribute('attributeName') ?? '')) {
      el.remove();
      continue;
    }
    for (const name of [...el.attributes].map((a) => a.name)) {
      const lower = name.toLowerCase();
      const value = el.getAttribute(name) ?? '';
      if (lower.startsWith('on')) el.removeAttribute(name);
      else if (URL_ATTRS.has(lower) && (isScriptUrl(value) || (tag === 'use' && isDataUrl(value))))
        el.removeAttribute(name);
    }
  }
}

/** Elements plus attributes outside template contents: the things `sanitize` removes, counted. */
function weight(doc: Document): number {
  let n = 0;
  for (const el of doc.querySelectorAll('*')) n += 1 + el.attributes.length;
  return n;
}

/**
 * True when `sanitize` would remove anything from this HTML: a `<script>`, an `on*` attribute, a
 * script URL, and also an `<iframe>`, `<object>`, `<embed>`, `<noscript>`, a `<template>` that is
 * not the comments one, or an SVG animation of an href. A deck with any of them loses them on its
 * first save. Runs `sanitize` on the parsed copy and compares what is left.
 */
export function hasActiveContent(html: string): boolean {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const before = weight(doc);
  sanitize(doc);
  return weight(doc) !== before;
}
