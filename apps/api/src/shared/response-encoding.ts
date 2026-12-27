/**
 * The smallest body worth compressing, and the exact number of bytes this
 * middleware will ever hold for one response.
 *
 * Below roughly this size the gzip header and trailer, and the switch from a
 * declared length to chunked transfer, are a bigger deal than the saving — and
 * most API responses (`{"ok":true}`, a status poll, a 402) are far below it.
 */
export const COMPRESSION_MIN_BYTES = 1024;

/**
 * Which encoding the client asked for, or null.
 *
 * Only `gzip` and `deflate` are offered: they are what `CompressionStream`
 * implements, and every client in front of this API (browsers, Cloudflare, the
 * ALB, the Kortix CLI, the sandbox daemon) speaks gzip. `q=0` is honoured — a
 * client can explicitly refuse an encoding it also advertised.
 */
export function negotiateEncoding(
  acceptEncoding: string | null | undefined,
): 'gzip' | 'deflate' | null {
  if (!acceptEncoding) return null;
  const offered = new Map<string, number>();
  for (const part of acceptEncoding.split(',')) {
    const [name, ...params] = part.split(';').map((piece) => piece.trim());
    if (!name) continue;
    const q = params
      .map((param) => /^q=([\d.]+)$/i.exec(param))
      .find((match): match is RegExpExecArray => match !== null);
    offered.set(name.toLowerCase(), q ? Number(q[1]) : 1);
  }
  const usable = (name: string) => (offered.get(name) ?? 0) > 0;
  if (usable('gzip')) return 'gzip';
  if (usable('deflate')) return 'deflate';
  // `*` = "anything you like" — take gzip, unless gzip was refused by name.
  if (usable('*') && (offered.get('gzip') ?? 1) > 0) return 'gzip';
  return null;
}
