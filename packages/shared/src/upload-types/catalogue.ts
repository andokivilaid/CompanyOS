/**
 * The catalogue: every file type Kortix accepts and the content each one must
 * have, and the program and installer types it always refuses. A surface
 * takes the whole catalogue or a part of it (./surfaces.ts).
 */
import type { SignatureId, UploadCategory } from './signatures';

/**
 * Extensions of programs, installers, app packages and the Windows formats
 * that run on a double-click. Refused whatever the bytes are.
 */
export const BLOCKED_EXTENSIONS: ReadonlySet<string> = new Set([
  // Windows programs, libraries and installers
  'exe', 'dll', 'sys', 'scr', 'com', 'cpl', 'ocx', 'drv', 'efi', 'msi', 'msp', 'mst', 'msm', 'msix', 'msixbundle',
  'appx', 'appxbundle', 'appinstaller', 'application', 'appref-ms', 'xbap', 'gadget', 'cab', 'chm',
  // Windows formats that run on a double-click
  'vbs', 'vbe', 'jse', 'wsf', 'wsh', 'wsc', 'hta', 'pif', 'lnk', 'scf', 'reg', 'url', 'inf', 'msc', 'settingcontent-ms',
  // macOS
  'app', 'dmg', 'pkg', 'mpkg', 'dylib', 'kext', 'xip',
  // Linux
  'so', 'deb', 'rpm', 'flatpak', 'flatpakref', 'appimage', 'run',
  // Mobile app packages
  'apk', 'aab', 'apks', 'xapk', 'ipa',
  // Java programs
  'jar', 'war', 'ear', 'class', 'jnlp',
  // Browser and editor extension packages
  'crx', 'xpi', 'vsix',
]);

/** Declared Content-Types of programs and installers. Refused whatever the name and bytes are. */
export const BLOCKED_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-dosexec',
  'application/x-ms-dos-executable',
  'application/vnd.microsoft.portable-executable',
  'application/x-msi',
  'application/x-ms-installer',
  'application/x-ms-shortcut',
  'application/x-ms-application',
  'application/vnd.ms-cab-compressed',
  'application/x-executable',
  'application/x-elf',
  'application/x-sharedlib',
  'application/x-mach-binary',
  'application/x-apple-diskimage',
  'application/vnd.apple.installer+xml',
  'application/vnd.android.package-archive',
  'application/java-archive',
  'application/x-java-archive',
  'application/java-vm',
  'application/x-java-jnlp-file',
  'application/x-debian-package',
  'application/vnd.debian.binary-package',
  'application/x-rpm',
  'application/x-redhat-package-manager',
  'application/x-chrome-extension',
  'application/x-xpinstall',
  'application/hta',
]);

// ─── The allowlist ───────────────────────────────────────────────────────────

/** The content an entry accepts: a signature, or `text` / `svg` (UTF-8 text). A pair names the MIME type that content is stored with. */
type ContentKind = SignatureId | 'text' | 'svg';
type Accept = ContentKind | readonly [ContentKind, string];

export interface UploadType {
  category: UploadCategory;
  /** The MIME type an accepted file is stored and served with. */
  mime: string;
  /** The contents this type accepts; the first match wins. */
  accept: readonly Accept[];
  extensions: readonly string[];
  /** Other MIME types a client declares for this type (used only for a file without an extension). */
  aliases?: readonly string[];
}

const type = (category: UploadCategory, mime: string, accept: readonly Accept[], extensions: readonly string[], aliases?: readonly string[]): UploadType => ({
  category,
  mime,
  accept,
  extensions,
  ...(aliases ? { aliases } : {}),
});

const OOXML = 'zip';
const CODE_EXTENSIONS = [
  'js', 'jsx', 'mjs', 'cjs', 'tsx', 'cts', 'py', 'pyw', 'pyi', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift', 'c', 'h',
  'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'fs', 'vb', 'php', 'pl', 'pm', 'lua', 'r', 'jl', 'dart', 'ex', 'exs', 'erl', 'hs', 'ml',
  'clj', 'elm', 'zig', 'nim', 'sol', 'm', 'mm', 'groovy', 'gradle', 'sql', 'graphql', 'gql', 'proto', 'tf', 'hcl', 'nix', 'vue',
  'svelte', 'astro', 'ejs', 'pug', 'hbs', 'handlebars', 'mustache', 'jinja', 'j2', 'liquid', 'twig', 'scss', 'sass', 'less', 'styl',
  'sh', 'bash', 'zsh', 'fish', 'ksh', 'command', 'ps1', 'psm1', 'psd1', 'bat', 'cmd', 'awk', 'sed', 'make', 'mk', 'cmake',
  'dockerfile', 'containerfile', 'diff', 'patch', 'asm', 's', 'wat', 'cu', 'glsl', 'hlsl', 'wgsl', 'v', 'sv', 'vhd', 'tex', 'bib',
  'sty', 'cls', 'lock', 'env', 'ini', 'cfg', 'conf', 'properties', 'editorconfig', 'gitignore', 'gitattributes', 'npmrc', 'log',
  'kanvax', 'rst', 'adoc', 'org', 'txt', 'text', 'srt', 'vtt', 'sub', 'po', 'gpx', 'kml', 'obj', 'mtl', 'dxf',
  'step', 'stp', 'gltf',
] as const;

/**
 * Every accepted type. Extensions are lowercase, without the dot. A file
 * whose extension is not listed is accepted only as plain text or as an
 * allowlisted signature (`checkUploadType` in ./index.ts).
 */
export const UPLOAD_TYPES: readonly UploadType[] = [
  // Images
  type('image', 'image/png', ['png'], ['png'], ['image/apng']),
  type('image', 'image/jpeg', ['jpeg'], ['jpg', 'jpeg', 'jpe', 'jfif', 'pjpeg', 'pjp'], ['image/jpg', 'image/pjpeg']),
  type('image', 'image/gif', ['gif'], ['gif']),
  type('image', 'image/webp', ['webp'], ['webp']),
  type('image', 'image/bmp', ['bmp'], ['bmp', 'dib'], ['image/x-ms-bmp', 'image/x-bmp']),
  type('image', 'image/tiff', ['tiff'], ['tif', 'tiff', 'dng', 'cr2', 'nef', 'arw'], ['image/tif']),
  type('image', 'image/x-icon', ['ico'], ['ico', 'cur'], ['image/vnd.microsoft.icon']),
  type('image', 'image/icns', ['icns'], ['icns']),
  type('image', 'image/heic', ['heif', 'avif'], ['heic', 'heif', 'hif'], ['image/heif', 'image/heic-sequence', 'image/heif-sequence']),
  type('image', 'image/avif', ['avif', 'heif'], ['avif']),
  type('image', 'image/jxl', ['jxl'], ['jxl']),
  type('image', 'image/jp2', ['jp2'], ['jp2', 'j2k', 'jpf', 'jpx']),
  type('image', 'image/svg+xml', ['svg'], ['svg']),
  type('image', 'image/svg+xml', ['gzip'], ['svgz']),
  // Audio
  type('audio', 'audio/mpeg', ['mp3'], ['mp3'], ['audio/mp3', 'audio/mpeg3', 'audio/x-mpeg-3']),
  type('audio', 'audio/wav', ['wav'], ['wav', 'wave'], ['audio/x-wav', 'audio/wave', 'audio/vnd.wave']),
  type('audio', 'audio/flac', ['flac'], ['flac'], ['audio/x-flac']),
  type('audio', 'audio/ogg', ['ogg'], ['ogg', 'oga', 'opus', 'spx'], ['audio/opus', 'application/ogg']),
  type('audio', 'audio/aiff', ['aiff'], ['aif', 'aiff', 'aifc'], ['audio/x-aiff']),
  type('audio', 'audio/amr', ['amr'], ['amr']),
  type('audio', 'audio/midi', ['midi'], ['mid', 'midi'], ['audio/x-midi']),
  type('audio', 'audio/aac', ['aac', 'm4a'], ['aac'], ['audio/x-aac']),
  type('audio', 'audio/mp4', ['m4a', 'mp4'], ['m4a', 'm4b', 'm4p'], ['audio/x-m4a', 'audio/m4a']),
  type('audio', 'audio/x-caf', ['caf'], ['caf']),
  type('audio', 'audio/x-ms-wma', ['wma'], ['wma']),
  type('audio', 'audio/webm', ['matroska'], ['weba', 'mka']),
  // Video
  type('video', 'video/mp4', ['mp4', 'm4a', 'mov'], ['mp4', 'm4v', '3gp', '3g2', 'f4v'], ['video/x-m4v', 'video/3gpp', 'video/3gpp2']),
  type('video', 'video/quicktime', ['mov', 'mp4'], ['mov', 'qt']),
  type('video', 'video/webm', ['matroska'], ['webm', 'mkv'], ['video/x-matroska']),
  type('video', 'video/x-msvideo', ['avi'], ['avi'], ['video/avi', 'video/msvideo']),
  type('video', 'video/x-ms-wmv', ['asf'], ['wmv', 'asf'], ['video/x-ms-asf']),
  type('video', 'video/x-flv', ['flv'], ['flv']),
  type('video', 'video/mpeg', ['mpeg'], ['mpg', 'mpeg', 'mpe', 'm2v', 'vob'], ['video/x-mpeg']),
  type('video', 'video/mp2t', ['mpegts'], ['m2ts']),
  // Documents
  type('document', 'application/pdf', ['pdf'], ['pdf'], ['application/x-pdf']),
  // Programs save RTF and the newer ZIP formats under the old names too.
  type('document', 'application/msword', ['cfb', ['rtf', 'application/rtf'], [OOXML, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']], ['doc', 'dot'], ['application/vnd.ms-word']),
  type('document', 'application/vnd.ms-excel', ['cfb', [OOXML, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']], ['xls', 'xlt', 'xla']),
  type('document', 'application/vnd.ms-powerpoint', ['cfb'], ['ppt', 'pps']),
  // .pot is a PowerPoint template or a gettext catalog.
  type('document', 'application/vnd.ms-powerpoint', ['cfb', ['text', 'text/plain']], ['pot']),
  type('document', 'application/vnd.ms-outlook', ['cfb'], ['msg']),
  type('document', 'application/vnd.visio', ['cfb', OOXML], ['vsd', 'vsdx']),
  type('document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', [OOXML], ['docx', 'docm', 'dotx', 'dotm']),
  type('document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', [OOXML], ['xlsx', 'xlsm', 'xltx', 'xltm', 'xlsb']),
  type('document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', [OOXML], ['pptx', 'pptm', 'potx', 'ppsx']),
  type('document', 'application/vnd.oasis.opendocument.text', [OOXML], ['odt', 'ott']),
  type('document', 'application/vnd.oasis.opendocument.spreadsheet', [OOXML], ['ods', 'ots']),
  type('document', 'application/vnd.oasis.opendocument.presentation', [OOXML], ['odp', 'otp']),
  type('document', 'application/vnd.oasis.opendocument.graphics', [OOXML], ['odg']),
  type('document', 'application/vnd.apple.pages', [OOXML], ['pages']),
  type('document', 'application/vnd.apple.numbers', [OOXML], ['numbers']),
  // .key is a Keynote deck or a PEM key.
  type('document', 'application/vnd.apple.keynote', [OOXML, ['text', 'text/plain']], ['key']),
  type('document', 'application/epub+zip', [OOXML], ['epub']),
  type('document', 'application/postscript', ['postscript', ['pdf', 'application/pdf']], ['ps', 'eps', 'ai']),
  // Certificates, keys and signatures: PEM text or DER/OpenPGP binary.
  type('document', 'application/octet-stream', [['text', 'text/plain'], 'der', 'openpgp'], ['pem', 'crt', 'cer', 'der', 'csr', 'p7b', 'p7s', 'p12', 'pfx', 'pub', 'asc', 'sig', 'gpg']),
  type('document', 'application/rtf', ['rtf'], ['rtf'], ['text/rtf']),
  type('document', 'message/rfc822', ['rfc822'], ['eml', 'mbox']),
  type('document', 'application/x-mobipocket-ebook', ['mobi'], ['mobi', 'azw', 'azw3']),
  // Text and structured data (read and served as text, never run)
  type('text', 'text/plain', ['text'], CODE_EXTENSIONS),
  // .ts and .mts are TypeScript or an MPEG transport stream.
  type('text', 'text/plain', ['text', ['mpegts', 'video/mp2t']], ['ts', 'mts']),
  type('text', 'text/markdown', ['text'], ['md', 'markdown', 'mdx'], ['text/x-markdown']),
  type('text', 'text/csv', ['text'], ['csv'], ['application/csv']),
  type('text', 'text/tab-separated-values', ['text'], ['tsv', 'tab']),
  type('text', 'application/json', ['text'], ['json', 'jsonc', 'json5', 'geojson', 'ipynb', 'har', 'webmanifest']),
  type('text', 'application/x-ndjson', ['text'], ['jsonl', 'ndjson']),
  type('text', 'application/yaml', ['text'], ['yaml', 'yml'], ['application/x-yaml', 'text/yaml', 'text/x-yaml']),
  type('text', 'application/toml', ['text'], ['toml']),
  type('text', 'application/xml', ['text'], ['xml', 'xsd', 'xsl', 'xslt', 'rss', 'atom', 'drawio', 'bpmn'], ['text/xml']),
  type('text', 'text/html', ['text'], ['html', 'htm', 'xhtml', 'shtml']),
  type('text', 'text/css', ['text'], ['css']),
  type('text', 'text/calendar', ['text'], ['ics', 'ifb']),
  type('text', 'text/vcard', ['text'], ['vcf', 'vcard'], ['text/x-vcard']),
  type('text', 'application/xml', ['text', ['bplist', 'application/x-plist']], ['plist', 'stringsdict', 'webarchive', 'mobileconfig']),
  type('text', 'text/plain', ['text', ['bplist', 'application/x-plist']], ['strings']),
  // Archives
  type('archive', 'application/zip', ['zip'], ['zip']),
  type('archive', 'application/gzip', ['gzip'], ['gz', 'tgz'], ['application/x-gzip']),
  type('archive', 'application/x-bzip2', ['bzip2'], ['bz2', 'tbz', 'tbz2']),
  type('archive', 'application/x-xz', ['xz'], ['xz', 'txz']),
  type('archive', 'application/zstd', ['zstd'], ['zst', 'tzst']),
  type('archive', 'application/x-lz4', ['lz4'], ['lz4']),
  type('archive', 'application/x-7z-compressed', ['sevenzip'], ['7z']),
  type('archive', 'application/vnd.rar', ['rar'], ['rar'], ['application/x-rar-compressed', 'application/x-rar']),
  type('archive', 'application/x-tar', ['tar'], ['tar']),
  // Fonts
  type('font', 'font/woff', ['woff'], ['woff']),
  type('font', 'font/woff2', ['woff2'], ['woff2']),
  type('font', 'font/ttf', ['ttf'], ['ttf'], ['application/x-font-ttf', 'font/sfnt']),
  type('font', 'font/otf', ['otf', 'ttf'], ['otf'], ['application/x-font-otf']),
  type('font', 'font/collection', ['ttc'], ['ttc']),
  type('font', 'application/vnd.ms-fontobject', ['eot'], ['eot']),
  // Data, model, 3D and design files
  type('data', 'application/vnd.sqlite3', ['sqlite'], ['sqlite', 'sqlite3', 'db', 'db3'], ['application/x-sqlite3']),
  type('data', 'application/vnd.apache.parquet', ['parquet'], ['parquet']),
  type('data', 'application/vnd.apache.arrow.file', ['arrow'], ['arrow', 'feather']),
  type('data', 'application/avro', ['avro'], ['avro']),
  type('data', 'application/x-orc', ['orc'], ['orc']),
  type('data', 'application/x-hdf5', ['hdf5'], ['h5', 'hdf5', 'hdf', 'keras']),
  type('data', 'application/x-npy', ['npy'], ['npy']),
  type('data', 'application/zip', ['zip'], ['npz']),
  type('data', 'application/x-gguf', ['gguf'], ['gguf']),
  type('data', 'application/x-tflite', ['tflite'], ['tflite']),
  // Model weights and serialized objects
  type('data', 'application/octet-stream', ['zip', 'pickle', 'hdf5'], ['pt', 'pth', 'ckpt']),
  type('data', 'application/octet-stream', ['pickle', 'gzip', 'bzip2', 'xz', 'lz4', 'zlib', 'text'], ['pkl', 'pickle', 'joblib']),
  type('data', 'application/octet-stream', ['safetensors'], ['safetensors']),
  type('data', 'application/octet-stream', ['protobuf'], ['onnx', 'pb']),
  // Statistics, geographic, medical and office data
  type('data', 'application/wasm', ['wasm'], ['wasm']),
  type('data', 'application/x-matlab-data', ['matlab', 'hdf5'], ['mat']),
  type('data', 'application/x-spss-sav', ['spss'], ['sav', 'zsav']),
  type('data', 'application/x-stata-dta', ['stata'], ['dta']),
  type('data', 'application/x-sas-data', ['sas'], ['sas7bdat']),
  type('data', 'application/gzip', ['gzip', 'bzip2', 'xz', 'text'], ['rds', 'rda', 'rdata']),
  type('data', 'application/vnd.ms-access', ['access'], ['mdb', 'accdb']),
  type('data', 'application/vnd.dbf', ['dbase'], ['dbf']),
  type('data', 'application/vnd.shp', ['shapefile'], ['shp', 'shx']),
  type('data', 'application/vnd.tcpdump.pcap', ['pcap'], ['pcap', 'pcapng', 'cap']),
  type('data', 'application/dicom', ['dicom'], ['dcm', 'dicom']),
  type('data', 'application/vnd.ms-outlook', ['outlookStore'], ['pst', 'ost']),
  type('design', 'model/stl', ['text', 'stl'], ['stl']),
  type('design', 'model/gltf-binary', ['glb'], ['glb']),
  type('design', 'application/x-blender', ['blend'], ['blend']),
  type('design', 'application/octet-stream', ['fbx', 'text'], ['fbx']),
  type('design', 'image/vnd.adobe.photoshop', ['psd'], ['psd', 'psb']),
  type('design', 'application/x-figma', ['fig', 'zip'], ['fig']),
  type('design', 'image/vnd.dwg', ['dwg'], ['dwg']),
  type('design', 'application/x-indesign', ['indesign'], ['indd', 'indt']),
  type('design', 'application/zip', [OOXML], ['sketch', 'xd', '3mf', 'usdz']),
];

/** UPLOAD_TYPES by extension. */
export const BY_EXTENSION = new Map<string, UploadType>();
/** UPLOAD_TYPES by declared MIME type, for a file without an extension. */
export const BY_MIME = new Map<string, UploadType>();
for (const entry of UPLOAD_TYPES) {
  for (const ext of entry.extensions) {
    if (BY_EXTENSION.has(ext)) throw new Error(`upload-types: .${ext} is listed twice`);
    if (BLOCKED_EXTENSIONS.has(ext)) throw new Error(`upload-types: .${ext} is both allowed and blocked`);
    BY_EXTENSION.set(ext, entry);
  }
  for (const mime of [entry.mime, ...(entry.aliases ?? [])]) {
    if (mime !== 'application/octet-stream' && !BY_MIME.has(mime)) BY_MIME.set(mime, entry);
  }
}
