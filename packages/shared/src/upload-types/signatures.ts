/**
 * What a file's first bytes say it is: the magic-number signature of every
 * accepted format, the text test, and the program detector. Pure functions on
 * the first `UPLOAD_SNIFF_BYTES` bytes; no name, no policy (see ./index.ts).
 */

/** Bytes of a file's start the content check reads. Callers pass at least this much when the file is longer. */
export const UPLOAD_SNIFF_BYTES = 64 * 1024;

export type UploadCategory = 'image' | 'audio' | 'video' | 'document' | 'text' | 'data' | 'archive' | 'font' | 'design';

const ascii = (head: Uint8Array, at: number, text: string): boolean => {
  if (head.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (head[at + i] !== text.charCodeAt(i)) return false;
  return true;
};
const bytes = (head: Uint8Array, at: number, values: number[]): boolean => {
  if (head.length < at + values.length) return false;
  for (let i = 0; i < values.length; i++) if (head[at + i] !== values[i]) return false;
  return true;
};
const u16le = (head: Uint8Array, at: number) => head[at]! | (head[at + 1]! << 8);
const u32le = (head: Uint8Array, at: number) => (head[at]! | (head[at + 1]! << 8) | (head[at + 2]! << 16) | (head[at + 3]! << 24)) >>> 0;
const u32be = (head: Uint8Array, at: number) => ((head[at]! << 24) | (head[at + 1]! << 16) | (head[at + 2]! << 8) | head[at + 3]!) >>> 0;

/** ISO base media file (MP4, MOV, HEIF, AVIF, M4A): `ftyp` box first, its major brand after it. */
const ftypBrand = (head: Uint8Array): string | null => (ascii(head, 4, 'ftyp') && head.length >= 12 ? String.fromCharCode(...head.subarray(8, 12)) : null);
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const M4A_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);
/** A QuickTime file without `ftyp` starts with one of these top-level atoms. */
const QT_ATOMS = ['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'];

const riff = (head: Uint8Array, form: string) => ascii(head, 0, 'RIFF') && ascii(head, 8, form);

/** A tar header: `ustar` magic, or a v7 header whose checksum adds up. */
function isTar(head: Uint8Array): boolean {
  if (head.length < 512) return false;
  if (ascii(head, 257, 'ustar')) return true;
  const field = String.fromCharCode(...head.subarray(148, 156)).replace(/[\0 ]+$/, '').trim();
  if (!/^[0-7]{1,7}$/.test(field)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : head[i]!;
  return sum === parseInt(field, 8);
}

function isPdf(head: Uint8Array): boolean {
  const at = indexOfAscii(head.subarray(0, 1024), '%PDF-');
  if (at <= 0) return at === 0;
  return !/<(?:!doctype|!--|\?xml|html|head|body|script|svg)/i.test(String.fromCharCode(...head.subarray(0, at)));
}

/** The first line of an email message is a header field (`Received: …`), or a mailbox's `From ` line. */
function isEmailMessage(head: Uint8Array): boolean {
  if (head.indexOf(0) !== -1) return false;
  const start = String.fromCharCode(...head.subarray(0, 1024));
  return /^(?:From [^\r\n]+\r?\n)?[A-Za-z][A-Za-z0-9-]{0,75}:[ \t\r\n]/.test(start);
}

function isBinaryStl(head: Uint8Array): boolean {
  if (head.length < 84) return false;
  const size = 84 + u32le(head, 80) * 50;
  return head.length < UPLOAD_SNIFF_BYTES ? size === head.length : size >= head.length;
}

/** An OpenPGP packet header (RFC 9580, section 4.2) with a packet type a key, message or signature starts with. */
function isOpenPgp(head: Uint8Array): boolean {
  const first = head[0] ?? 0;
  if ((first & 0x80) === 0 || head.length < 3) return false;
  const tag = first & 0x40 ? first & 0x3f : (first >> 2) & 0x0f;
  return [1, 2, 3, 4, 5, 6, 8, 9, 11, 14, 18, 20].includes(tag);
}

export interface Signature {
  mime: string;
  category: UploadCategory;
  /** Strong signatures identify a file on their own; weak ones (two bytes, a sync word) only confirm the format the extension names. */
  strong: boolean;
  test: (head: Uint8Array) => boolean;
  /** The stricter test `sniff` uses when the extension does not name this format. */
  sniffTest?: (head: Uint8Array) => boolean;
}

export const SIGNATURES = {
  // Images
  png: { mime: 'image/png', category: 'image', strong: true, test: (h) => bytes(h, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  jpeg: { mime: 'image/jpeg', category: 'image', strong: true, test: (h) => bytes(h, 0, [0xff, 0xd8, 0xff]) },
  gif: { mime: 'image/gif', category: 'image', strong: true, test: (h) => ascii(h, 0, 'GIF87a') || ascii(h, 0, 'GIF89a') },
  webp: { mime: 'image/webp', category: 'image', strong: true, test: (h) => riff(h, 'WEBP') },
  bmp: { mime: 'image/bmp', category: 'image', strong: false, test: (h) => ascii(h, 0, 'BM') && h.length >= 26 && [12, 16, 40, 52, 56, 64, 108, 124].includes(u32le(h, 14)) },
  tiff: { mime: 'image/tiff', category: 'image', strong: true, test: (h) => bytes(h, 0, [0x49, 0x49, 0x2a, 0x00]) || bytes(h, 0, [0x4d, 0x4d, 0x00, 0x2a]) || bytes(h, 0, [0x49, 0x49, 0x2b, 0x00]) || bytes(h, 0, [0x4d, 0x4d, 0x00, 0x2b]) },
  ico: { mime: 'image/x-icon', category: 'image', strong: false, test: (h) => bytes(h, 0, [0x00, 0x00, 0x01, 0x00]) || bytes(h, 0, [0x00, 0x00, 0x02, 0x00]) },
  heif: { mime: 'image/heic', category: 'image', strong: true, test: (h) => HEIF_BRANDS.has(ftypBrand(h) ?? '') },
  avif: { mime: 'image/avif', category: 'image', strong: true, test: (h) => AVIF_BRANDS.has(ftypBrand(h) ?? '') },
  jxl: { mime: 'image/jxl', category: 'image', strong: true, test: (h) => bytes(h, 0, [0xff, 0x0a]) || bytes(h, 0, [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]) },
  jp2: { mime: 'image/jp2', category: 'image', strong: true, test: (h) => bytes(h, 0, [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]) },
  psd: { mime: 'image/vnd.adobe.photoshop', category: 'design', strong: true, test: (h) => ascii(h, 0, '8BPS') },
  // Audio
  mp3: { mime: 'audio/mpeg', category: 'audio', strong: false, test: (h) => (ascii(h, 0, 'ID3') && h.length > 4 && h[3]! >= 2 && h[3]! <= 4) || (h[0] === 0xff && h.length > 1 && (h[1]! & 0xe0) === 0xe0 && (h[1]! & 0x06) !== 0) },
  id3: { mime: 'audio/mpeg', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'ID3') && h.length > 4 && h[3]! >= 2 && h[3]! <= 4 && h[4] === 0 },
  wav: { mime: 'audio/wav', category: 'audio', strong: true, test: (h) => riff(h, 'WAVE') },
  flac: { mime: 'audio/flac', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'fLaC') },
  ogg: { mime: 'audio/ogg', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'OggS') },
  aiff: { mime: 'audio/aiff', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'FORM') && (ascii(h, 8, 'AIFF') || ascii(h, 8, 'AIFC')) },
  amr: { mime: 'audio/amr', category: 'audio', strong: false, test: (h) => ascii(h, 0, '#!AMR') },
  midi: { mime: 'audio/midi', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'MThd') },
  aac: { mime: 'audio/aac', category: 'audio', strong: false, test: (h) => ascii(h, 0, 'ADIF') || (h[0] === 0xff && h.length > 1 && (h[1]! & 0xf6) === 0xf0) },
  caf: { mime: 'audio/x-caf', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'caff') },
  m4a: { mime: 'audio/mp4', category: 'audio', strong: true, test: (h) => M4A_BRANDS.has(ftypBrand(h) ?? '') },
  wma: { mime: 'audio/x-ms-wma', category: 'audio', strong: false, test: (h) => bytes(h, 0, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]) },
  // Video
  mp4: {
    mime: 'video/mp4',
    category: 'video',
    strong: true,
    test: (h) => {
      const brand = ftypBrand(h);
      return brand !== null && !HEIF_BRANDS.has(brand) && !AVIF_BRANDS.has(brand) && !M4A_BRANDS.has(brand) && brand !== 'qt  ';
    },
  },
  mov: { mime: 'video/quicktime', category: 'video', strong: true, test: (h) => ftypBrand(h) === 'qt  ' || QT_ATOMS.some((atom) => ascii(h, 4, atom)) },
  matroska: { mime: 'video/webm', category: 'video', strong: true, test: (h) => bytes(h, 0, [0x1a, 0x45, 0xdf, 0xa3]) },
  avi: { mime: 'video/x-msvideo', category: 'video', strong: true, test: (h) => riff(h, 'AVI ') },
  asf: { mime: 'video/x-ms-asf', category: 'video', strong: true, test: (h) => bytes(h, 0, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]) },
  flv: { mime: 'video/x-flv', category: 'video', strong: true, test: (h) => ascii(h, 0, 'FLV') && h[3] === 0x01 },
  mpeg: { mime: 'video/mpeg', category: 'video', strong: true, test: (h) => bytes(h, 0, [0x00, 0x00, 0x01, 0xba]) || bytes(h, 0, [0x00, 0x00, 0x01, 0xb3]) },
  mpegts: { mime: 'video/mp2t', category: 'video', strong: false, test: (h) => (h[0] === 0x47 && h[188] === 0x47) || (h[4] === 0x47 && h[196] === 0x47) },
  // Documents
  // A reader accepts the header anywhere in the first 1 KiB (printer jobs put bytes before it), but not after markup:
  // an HTML page that mentions the header is a page. A file not named .pdf counts as one only when it starts with it.
  pdf: { mime: 'application/pdf', category: 'document', strong: true, test: isPdf, sniffTest: (h) => ascii(h, 0, '%PDF-') },
  rtf: { mime: 'application/rtf', category: 'document', strong: false, test: (h) => ascii(h, 0, '{\\rtf') },
  /** An email message (.eml) or mailbox (.mbox): header lines first, in any 8-bit charset. */
  rfc822: { mime: 'message/rfc822', category: 'document', strong: false, test: isEmailMessage },
  postscript: { mime: 'application/postscript', category: 'document', strong: false, test: (h) => ascii(h, 0, '%!PS') || bytes(h, 0, [0xc5, 0xd0, 0xd3, 0xc6]) },
  /** OLE compound file: legacy Office (.doc, .xls, .ppt), Outlook .msg, Visio .vsd. A Windows Installer package is one too: detectProgram refuses it first. */
  cfb: { mime: 'application/x-cfb', category: 'document', strong: true, test: (h) => bytes(h, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) },
  // Archives (and the ZIP container of OOXML, OpenDocument, EPUB, Sketch, XD, NumPy .npz)
  zip: { mime: 'application/zip', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x50, 0x4b, 0x03, 0x04]) || bytes(h, 0, [0x50, 0x4b, 0x05, 0x06]) || bytes(h, 0, [0x50, 0x4b, 0x07, 0x08]) },
  gzip: { mime: 'application/gzip', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x1f, 0x8b, 0x08]) },
  bzip2: { mime: 'application/x-bzip2', category: 'archive', strong: true, test: (h) => ascii(h, 0, 'BZh') && h.length > 3 && h[3]! >= 0x31 && h[3]! <= 0x39 },
  xz: { mime: 'application/x-xz', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]) },
  zstd: { mime: 'application/zstd', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x28, 0xb5, 0x2f, 0xfd]) },
  lz4: { mime: 'application/x-lz4', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x04, 0x22, 0x4d, 0x18]) },
  sevenzip: { mime: 'application/x-7z-compressed', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) },
  rar: { mime: 'application/vnd.rar', category: 'archive', strong: true, test: (h) => ascii(h, 0, 'Rar!\x1a\x07') },
  tar: { mime: 'application/x-tar', category: 'archive', strong: true, test: isTar },
  zlib: { mime: 'application/zlib', category: 'archive', strong: false, test: (h) => h[0] === 0x78 && h.length > 1 && ((0x78 << 8) | h[1]!) % 31 === 0 },
  // Fonts
  woff: { mime: 'font/woff', category: 'font', strong: true, test: (h) => ascii(h, 0, 'wOFF') },
  woff2: { mime: 'font/woff2', category: 'font', strong: true, test: (h) => ascii(h, 0, 'wOF2') },
  ttf: { mime: 'font/ttf', category: 'font', strong: false, test: (h) => bytes(h, 0, [0x00, 0x01, 0x00, 0x00]) || ascii(h, 0, 'true') },
  otf: { mime: 'font/otf', category: 'font', strong: true, test: (h) => ascii(h, 0, 'OTTO') },
  ttc: { mime: 'font/collection', category: 'font', strong: true, test: (h) => ascii(h, 0, 'ttcf') },
  eot: { mime: 'application/vnd.ms-fontobject', category: 'font', strong: false, test: (h) => bytes(h, 34, [0x4c, 0x50]) },
  // Data, 3D, design and model files
  sqlite: { mime: 'application/vnd.sqlite3', category: 'data', strong: true, test: (h) => ascii(h, 0, 'SQLite format 3\0') },
  parquet: { mime: 'application/vnd.apache.parquet', category: 'data', strong: true, test: (h) => ascii(h, 0, 'PAR1') },
  arrow: { mime: 'application/vnd.apache.arrow.file', category: 'data', strong: true, test: (h) => ascii(h, 0, 'ARROW1') },
  avro: { mime: 'application/avro', category: 'data', strong: true, test: (h) => bytes(h, 0, [0x4f, 0x62, 0x6a, 0x01]) },
  orc: { mime: 'application/x-orc', category: 'data', strong: false, test: (h) => ascii(h, 0, 'ORC') },
  hdf5: { mime: 'application/x-hdf5', category: 'data', strong: true, test: (h) => bytes(h, 0, [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]) },
  npy: { mime: 'application/x-npy', category: 'data', strong: true, test: (h) => bytes(h, 0, [0x93]) && ascii(h, 1, 'NUMPY') },
  gguf: { mime: 'application/x-gguf', category: 'data', strong: true, test: (h) => ascii(h, 0, 'GGUF') },
  tflite: { mime: 'application/x-tflite', category: 'data', strong: false, test: (h) => ascii(h, 4, 'TFL3') },
  pickle: { mime: 'application/octet-stream', category: 'data', strong: false, test: (h) => h[0] === 0x80 && h[1]! >= 2 && h[1]! <= 5 },
  /** Protocol Buffers of a model (ONNX, TensorFlow): field 1 first, a small version number or a message. */
  protobuf: { mime: 'application/octet-stream', category: 'data', strong: false, test: (h) => (h[0] === 0x08 && h[1]! > 0 && h[1]! < 0x80) || h[0] === 0x0a },
  /** A 64-bit header length, then the JSON header. */
  safetensors: { mime: 'application/octet-stream', category: 'data', strong: false, test: (h) => bytes(h, 4, [0, 0, 0, 0]) && ascii(h, 8, '{') },
  /** An Apple binary property list. */
  bplist: { mime: 'application/x-plist', category: 'data', strong: true, test: (h) => ascii(h, 0, 'bplist0') },
  /** WebAssembly runs only inside a page's own sandbox, as its JavaScript does. */
  wasm: { mime: 'application/wasm', category: 'data', strong: true, test: (h) => bytes(h, 0, [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]) },
  matlab: { mime: 'application/x-matlab-data', category: 'data', strong: true, test: (h) => ascii(h, 0, 'MATLAB 5.0 MAT-file') || ascii(h, 0, 'MATLAB 7.3 MAT-file') },
  spss: { mime: 'application/x-spss-sav', category: 'data', strong: true, test: (h) => ascii(h, 0, '$FL2') || ascii(h, 0, '$FL3') },
  stata: { mime: 'application/x-stata-dta', category: 'data', strong: false, test: (h) => ascii(h, 0, '<stata_dta>') || (h[0]! >= 0x69 && h[0]! <= 0x73 && (h[1] === 1 || h[1] === 2) && h[2] === 1 && h[3] === 0) },
  sas: { mime: 'application/x-sas-data', category: 'data', strong: true, test: (h) => bytes(h, 12, [0xc2, 0xea, 0x81, 0x60, 0xb3, 0x14, 0x11, 0xcf, 0xbd, 0x92, 0x08, 0x00, 0x09, 0xc7, 0x31, 0x8c, 0x18, 0x1f, 0x10, 0x11]) },
  access: { mime: 'application/vnd.ms-access', category: 'data', strong: true, test: (h) => bytes(h, 0, [0, 1, 0, 0]) && (ascii(h, 4, 'Standard Jet DB') || ascii(h, 4, 'Standard ACE DB')) },
  dbase: { mime: 'application/vnd.dbf', category: 'data', strong: false, test: (h) => [0x03, 0x30, 0x31, 0x43, 0x83, 0x8b, 0xf5].includes(h[0]!) && h.length >= 32 && h[2]! >= 1 && h[2]! <= 12 && h[3]! >= 1 && h[3]! <= 31 },
  shapefile: { mime: 'application/vnd.shp', category: 'data', strong: true, test: (h) => bytes(h, 0, [0, 0, 0x27, 0x0a]) && bytes(h, 28, [0xe8, 3, 0, 0]) },
  pcap: { mime: 'application/vnd.tcpdump.pcap', category: 'data', strong: true, test: (h) => bytes(h, 0, [0xd4, 0xc3, 0xb2, 0xa1]) || bytes(h, 0, [0xa1, 0xb2, 0xc3, 0xd4]) || (bytes(h, 0, [0x0a, 0x0d, 0x0d, 0x0a]) && bytes(h, 8, [0x4d, 0x3c, 0x2b, 0x1a])) },
  dicom: { mime: 'application/dicom', category: 'data', strong: true, test: (h) => ascii(h, 128, 'DICM') },
  outlookStore: { mime: 'application/vnd.ms-outlook', category: 'data', strong: true, test: (h) => ascii(h, 0, '!BDN') },
  mobi: { mime: 'application/x-mobipocket-ebook', category: 'document', strong: true, test: (h) => ascii(h, 60, 'BOOKMOBI') },
  icns: { mime: 'image/icns', category: 'image', strong: true, test: (h) => ascii(h, 0, 'icns') && h[4] === 0 },
  dwg: { mime: 'image/vnd.dwg', category: 'design', strong: true, test: (h) => ascii(h, 0, 'AC10') && h.length > 6 && h[6] === 0 },
  indesign: { mime: 'application/x-indesign', category: 'design', strong: true, test: (h) => bytes(h, 0, [0x06, 0x06, 0xed, 0xf5, 0xd8, 0x1d, 0x46, 0xe5]) },
  /** A binary STL: an 80-byte header, the triangle count, 50 bytes a triangle. */
  stl: { mime: 'model/stl', category: 'design', strong: false, test: isBinaryStl },
  // Certificates, keys and signatures in binary form
  der: { mime: 'application/octet-stream', category: 'document', strong: false, test: (h) => h[0] === 0x30 && h.length > 2 && (h[1]! <= 0x84) },
  openpgp: { mime: 'application/pgp-encrypted', category: 'document', strong: false, test: isOpenPgp },
  glb: { mime: 'model/gltf-binary', category: 'design', strong: true, test: (h) => ascii(h, 0, 'glTF') },
  blend: { mime: 'application/x-blender', category: 'design', strong: true, test: (h) => ascii(h, 0, 'BLENDER') },
  fbx: { mime: 'application/octet-stream', category: 'design', strong: true, test: (h) => ascii(h, 0, 'Kaydara FBX Binary') },
  fig: { mime: 'application/x-figma', category: 'design', strong: true, test: (h) => ascii(h, 0, 'fig-kiwi') },
} satisfies Record<string, Signature>;

export type SignatureId = keyof typeof SIGNATURES;
const SIGNATURE_IDS = Object.keys(SIGNATURES) as SignatureId[];

function indexOfAscii(head: Uint8Array, text: string): number {
  outer: for (let i = 0; i + text.length <= head.length; i++) {
    for (let j = 0; j < text.length; j++) if (head[i + j] !== text.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/** The strong signature the bytes carry, if any. */
export function sniff(head: Uint8Array): SignatureId | null {
  for (const id of SIGNATURE_IDS) {
    const sig: Signature = SIGNATURES[id];
    if (sig.strong && (sig.sniffTest ?? sig.test)(head)) return id;
  }
  return null;
}

/**
 * The bytes as text, or null when they are not UTF-8 text: a byte sequence
 * UTF-8 does not allow, or a NUL byte. Text-like files (source code, Markdown,
 * CSV, JSON) have no magic number, so this is their content check. A character
 * cut at the end of the bytes read is not an error.
 */
export function decodeText(head: Uint8Array): string | null {
  if (head.indexOf(0) !== -1) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
  } catch {
    return null;
  }
}

export const isTextContent = (head: Uint8Array): boolean => decodeText(head) !== null;

/**
 * An SVG document: UTF-8 text whose root element is `<svg>`. Skips a byte-order
 * mark, whitespace, the XML prolog, comments and the DOCTYPE with a linear
 * scan (a backtracking regex over comment runs is exponential).
 */
export function isSvg(head: Uint8Array): boolean {
  const text = decodeText(head);
  if (text === null) return false;
  let i = 0;
  for (;;) {
    while (i < text.length && /[\s\uFEFF]/.test(text[i]!)) i++;
    const close = text.startsWith('<?', i) ? '?>' : text.startsWith('<!--', i) ? '-->' : null;
    if (close) {
      const end = text.indexOf(close, i + 2);
      if (end === -1) return false;
      i = end + close.length;
      continue;
    }
    if (!/^<!doctype\s/i.test(text.slice(i, i + 10))) break;
    // An internal subset (`[ … ]`, as Illustrator writes it) holds `>` of its own.
    const gt = text.indexOf('>', i);
    const open = text.indexOf('[', i);
    const end = open !== -1 && open < gt ? text.indexOf('>', text.indexOf(']', open)) : gt;
    if (gt === -1 || end === -1 || (open !== -1 && open < gt && text.indexOf(']', open) === -1)) return false;
    i = end + 1;
  }
  return /^<(?:[a-z_][\w.-]{0,30}:)?svg[\s/>]/i.test(text.slice(i, i + 40));
}

// ─── Programs and installers ─────────────────────────────────────────────────

/** Root-entry CLSIDs of Windows Installer files (.msi/.msm, .msp, .mst), as stored (little-endian GUID). */
const INSTALLER_CLSIDS = [0x84, 0x86, 0x82].map((first) => [first, 0x10, 0x0c, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46]);

/** A Windows Installer package: an OLE compound file whose root entry names the installer CLSID. */
function isWindowsInstaller(head: Uint8Array): boolean {
  if (!SIGNATURES.cfb.test(head) || head.length < 0x34) return false;
  const shift = u16le(head, 0x1e);
  if (shift !== 9 && shift !== 12) return false;
  const root = (u32le(head, 0x30) + 1) * (1 << shift);
  return INSTALLER_CLSIDS.some((clsid) => bytes(head, root + 0x50, clsid));
}

/**
 * A Java archive, an Android or an iOS app under another name. All three are
 * ZIP files, so the entry names at the start of the archive tell them from a
 * document. Reads entries until one whose size the header leaves out.
 */
function zipProgram(head: Uint8Array): string | null {
  for (let at = 0; bytes(head, at, [0x50, 0x4b, 0x03, 0x04]) && at + 30 <= head.length; ) {
    const nameLength = u16le(head, at + 26);
    const name = String.fromCharCode(...head.subarray(at + 30, at + 30 + nameLength));
    if (name === 'META-INF/MANIFEST.MF') return 'java-archive';
    if (name === 'AndroidManifest.xml' || name === 'classes.dex') return 'android-package';
    if (/^Payload\/[^/]+\.app\//.test(name)) return 'ios-package';
    const streamed = (u16le(head, at + 6) & 0x08) !== 0;
    const size = u32le(head, at + 18);
    if (streamed && size === 0 && !name.endsWith('/')) return null;
    at += 30 + nameLength + u16le(head, at + 28) + size;
  }
  return null;
}

/** What kind of program the bytes are, or null. Runs before any other check, whatever the name says. */
export function detectProgram(head: Uint8Array): string | null {
  if (ascii(head, 0, 'MZ')) {
    const peAt = head.length >= 0x40 ? u32le(head, 0x3c) : -1;
    if (peAt >= 0x40 && bytes(head, peAt, [0x50, 0x45, 0x00, 0x00])) return 'windows-pe';
    // A DOS header is binary: real executables carry NUL bytes in it. Text that starts with "MZ" does not.
    if (head.subarray(0, 0x40).indexOf(0) !== -1) return 'dos-executable';
  }
  if (bytes(head, 0, [0x7f, 0x45, 0x4c, 0x46])) return 'elf';
  for (const magic of [[0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe]]) {
    if (bytes(head, 0, magic)) return 'mach-o';
  }
  if (bytes(head, 0, [0xca, 0xfe, 0xba, 0xbe]) && head.length >= 8) return u32be(head, 4) < 45 ? 'mach-o-universal' : 'java-class';
  if (bytes(head, 0, [0xca, 0xfe, 0xba, 0xbf])) return 'mach-o-universal';
  if (isWindowsInstaller(head)) return 'windows-installer';
  if (ascii(head, 0, '!<arch>\n')) return 'ar-archive';
  if (bytes(head, 0, [0xed, 0xab, 0xee, 0xdb])) return 'rpm-package';
  if (ascii(head, 0, 'hsqs') && head.length >= 96 && u16le(head, 28) === 4) return 'squashfs-package';
  // The four-letter magics below are followed by binary header fields, so text that starts with the same letters is not refused.
  if (ascii(head, 0, 'xar!') && head[4] === 0x00) return 'xar-package';
  if (ascii(head, 0, 'MSCF') && bytes(head, 4, [0x00, 0x00, 0x00, 0x00])) return 'windows-cabinet';
  if (bytes(head, 0, [0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])) return 'windows-shortcut';
  if (ascii(head, 0, 'Cr24') && bytes(head, 5, [0x00, 0x00, 0x00])) return 'browser-extension';
  if (ascii(head, 0, 'ITSF') && bytes(head, 5, [0x00, 0x00, 0x00])) return 'compiled-help';
  return zipProgram(head);
}
