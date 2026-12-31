/**
 * A filled circle as a PNG `data:` URL, for native menus that draw SF Symbols
 * in one colour (the SwiftUI `Menu` strips a symbol's tint). `@expo/ui`'s
 * `Image uiImage` reads the URL with `Data(contentsOf:)`, and a bitmap keeps
 * its own colours.
 *
 * Plain TypeScript, no native code: an RGBA image, stored (uncompressed)
 * deflate blocks, CRC-32 and Adler-32. Results are cached per colour and size.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function chunk(type: string, data: Uint8Array): number[] {
  const body = new Uint8Array(4 + data.length);
  for (let i = 0; i < 4; i += 1) body[i] = type.charCodeAt(i);
  body.set(data, 4);
  return [...u32(data.length), ...body, ...u32(crc32(body))];
}

/** zlib stream of stored blocks (at most 65535 bytes each). */
function zlibStored(raw: Uint8Array): Uint8Array {
  const out: number[] = [0x78, 0x01];
  for (let offset = 0; offset < raw.length || offset === 0; offset += 65535) {
    const len = Math.min(65535, raw.length - offset);
    const last = offset + len >= raw.length ? 1 : 0;
    out.push(last, len & 0xff, (len >>> 8) & 0xff, ~len & 0xff, (~len >>> 8) & 0xff);
    for (let i = 0; i < len; i += 1) out.push(raw[offset + i]);
    if (last) break;
  }
  out.push(...u32(adler32(raw)));
  return Uint8Array.from(out);
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += BASE64[(n >>> 18) & 63] + BASE64[(n >>> 12) & 63];
    out += i + 1 < bytes.length ? BASE64[(n >>> 6) & 63] : '=';
    out += i + 2 < bytes.length ? BASE64[n & 63] : '=';
  }
  return out;
}

/** `#rgb`, `#rrggbb` or `#rrggbbaa` to bytes; anything else is null. */
export function parseHexColor(color: string): [number, number, number, number] | null {
  const hex = color.trim().replace(/^#/, '');
  if (!/^[0-9a-f]+$/i.test(hex)) return null;
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  if (full.length !== 6 && full.length !== 8) return null;
  const v = (i: number) => parseInt(full.slice(i, i + 2), 16);
  return [v(0), v(2), v(4), full.length === 8 ? v(6) : 255];
}

export const MAX_SWATCH_CACHE_ENTRIES = 64;

const cache = new Map<string, string>();

export function swatchCacheSize(): number {
  return cache.size;
}

/**
 * A `size`×`size` pixel PNG of a filled, anti-aliased circle in `color`
 * (hex), as a `data:image/png;base64,` URL. The circle spans `fill` of the
 * width and the rest stays clear, so a menu that fits the image to its icon
 * slot draws a dot the size of an SF Symbol. Null for a colour it cannot read.
 */
export function circleSwatchPng(color: string, size = 48, fill = 1): string | null {
  const key = `${color}|${size}|${fill}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const rgba = parseHexColor(color);
  if (!rgba) return null;
  const [r, g, b, a] = rgba;

  const stride = size * 4 + 1;
  const raw = new Uint8Array(stride * size);
  const center = size / 2;
  const radius = (size * Math.max(0.1, Math.min(1, fill))) / 2;
  for (let y = 0; y < size; y += 1) {
    raw[y * stride] = 0; // filter: none
    for (let x = 0; x < size; x += 1) {
      const dx = x + 0.5 - center;
      const dy = y + 0.5 - center;
      // One pixel of edge softening.
      const coverage = Math.max(0, Math.min(1, radius - Math.sqrt(dx * dx + dy * dy) + 0.5));
      const p = y * stride + 1 + x * 4;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
      raw[p + 3] = Math.round(a * coverage);
    }
  }

  const header = new Uint8Array([...u32(size), ...u32(size), 8, 6, 0, 0, 0]);
  const png = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', header),
    ...chunk('IDAT', zlibStored(raw)),
    ...chunk('IEND', new Uint8Array(0)),
  ]);
  const url = `data:image/png;base64,${toBase64(png)}`;
  if (cache.size >= MAX_SWATCH_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, url);
  return url;
}
