/**
 * The title, site name, icon, description and image at the start of an HTML
 * page, read without a DOM. Pure functions over text the caller already
 * fetched: a channel link's page (projects/lib/link-unfurl.ts), a static
 * App's `index.html` and an external App's page (apps/site-icon.ts).
 */

const TITLE_MAX = 200;
const SITE_MAX = 100;
const URL_MAX = 2048;
const DESCRIPTION_MAX = 300;

/** `description` and `imageUrl` feed a doc's link card (the link-preview route); a channel link stores the first three. */
export type LinkMeta = { title: string | null; siteName: string | null; iconUrl: string | null; description: string | null; imageUrl: string | null };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Control, bidi, zero-width and BOM characters, and lone surrogates: never stored. */
const INVISIBLE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Anything shaped like an HTML tag, after decoding. `1 < 2` and `<2026>` are not tags. */
const TAG_LIKE = /<\/?[a-z!?][^<>]*>/gi;

/**
 * Tag-shaped text removed until none is left: removing `<b>` from `<scr<b>ipt>`
 * forms `<script>`. Past 10 passes the input is built to nest, so every angle
 * bracket goes; the pass cap keeps a crafted page linear.
 */
function stripTags(text: string): string {
  for (let pass = 0; pass < 10; pass++) {
    const next = text.replace(TAG_LIKE, '');
    if (next === text) return text;
    text = next;
  }
  return text.replace(/[<>]/g, '');
}

/**
 * Plain text from page text: entities decoded (the common named ones and every
 * numeric one), then tag-shaped text, control, bidi and zero-width characters
 * removed, whitespace collapsed, capped. The result is untrusted outside text:
 * a consumer that is not React escaping must still escape it, and an agent
 * prompt must frame it as outside content.
 */
function cleanText(raw: string, max: number): string | null {
  const decoded = raw
    .replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (whole, name: string) => {
      if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole;
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\s+/g, ' ')
    .replace(INVISIBLE, '');
  const text = stripTags(decoded).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

/** The attributes of one tag, names lowercased. */
function attributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const m of tag.matchAll(/([a-z_:][-a-z0-9_:.]{0,63})\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    const name = m[1]!.toLowerCase();
    if (!attrs.has(name)) attrs.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/** An http(s) URL of `href` against `base`, or null. */
function absoluteHttpUrl(href: string, base: string): string | null {
  try {
    const url = new URL(href.trim(), base);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    return url.href.length <= URL_MAX ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Read the title, site name, icon, description and image from the start of an
 * HTML page. `og:title` wins over `<title>`, `og:description` over
 * `description`; `rel="icon"` wins over `apple-touch-icon`. The image
 * (`og:image`) is kept only as an https URL. The icon is
 * resolved against `baseUrl`; a non-http(s) icon is dropped. A tag's
 * attributes are read only up to 1,024 characters and a name only up to 64,
 * so a crafted page costs at most a constant per character.
 */
export function parseLinkMeta(html: string, baseUrl: string): LinkMeta {
  // Only the head carries these tags; the rest is not scanned.
  const headEnd = html.search(/<\/head\s*>|<body[\s>]/i);
  const head = headEnd === -1 ? html : html.slice(0, headEnd);
  let title: string | null = null;
  let ogTitle: string | null = null;
  let siteName: string | null = null;
  let icon: string | null = null;
  let touchIcon: string | null = null;
  let ogDescription: string | null = null;
  let description: string | null = null;
  let image: string | null = null;
  for (const m of head.matchAll(/<(title|meta|link)\b([^<>]{0,1024})>/gi)) {
    const name = m[1]!.toLowerCase();
    if (name === 'title') {
      if (title !== null) continue;
      const start = m.index! + m[0].length;
      const end = head.slice(start).search(/<\/title\s*>/i);
      title = cleanText(end === -1 ? '' : head.slice(start, start + end), TITLE_MAX) ?? '';
      continue;
    }
    const attrs = attributes(m[2]!);
    if (name === 'meta') {
      const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
      const content = attrs.get('content');
      if (content === undefined) continue;
      if (key === 'og:title' && ogTitle === null) ogTitle = cleanText(content, TITLE_MAX);
      else if (key === 'og:site_name' && siteName === null) siteName = cleanText(content, SITE_MAX);
      else if (key === 'og:description' && ogDescription === null) ogDescription = cleanText(content, DESCRIPTION_MAX);
      else if (key === 'description' && description === null) description = cleanText(content, DESCRIPTION_MAX);
      else if (key === 'og:image' && image === null) {
        const url = absoluteHttpUrl(content, baseUrl);
        image = url?.startsWith('https:') ? url : null;
      }
      continue;
    }
    const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    const href = attrs.get('href');
    if (!href) continue;
    if (rel.includes('icon') && icon === null) icon = absoluteHttpUrl(href, baseUrl);
    else if (rel.includes('apple-touch-icon') && touchIcon === null) touchIcon = absoluteHttpUrl(href, baseUrl);
  }
  return { title: ogTitle || title || null, siteName, iconUrl: icon ?? touchIcon, description: ogDescription || description || null, imageUrl: image };
}

/** At most `max` bytes of the body, then the stream is cancelled. */
export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(Math.min(size, max));
  let at = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, out.length - at);
    out.set(part, at);
    at += part.length;
    if (at === out.length) break;
  }
  return out;
}
