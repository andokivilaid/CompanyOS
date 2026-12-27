/**
 * File preview classification, moved out of `FilePreviewRenderers.tsx`
 * (KRTX-1292) so the data hook and the preview limits can import it without
 * importing the renderer (which imports react-native-webview and the whole
 * renderer graph). `FilePreviewRenderers` re-exports these names for its
 * callers.
 */


// File preview type enum
export enum FilePreviewType {
  IMAGE = 'image',
  PDF = 'pdf',
  MARKDOWN = 'markdown',
  MERMAID = 'mermaid',
  CSV = 'csv',
  XLSX = 'xlsx',
  PPTX = 'pptx',
  DOCX = 'docx',
  HTML = 'html',
  ZIP = 'zip',
  SQLITE = 'sqlite',
  VIDEO = 'video',
  AUDIO = 'audio',
  JSON = 'json',
  CODE = 'code',
  TEXT = 'text',
  BINARY = 'binary',
  OTHER = 'other',
}

// Helper to get file preview type
export function getFilePreviewType(filename: string): FilePreviewType {
  const ext = filename.split('.').pop()?.toLowerCase() || '';

  const imageExtensions = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'ico', 'heic', 'heif', 'tiff', 'tif', 'avif'];
  const documentExtensions = ['pdf'];
  const markdownExtensions = ['md', 'markdown', 'mdx'];
  const csvExtensions = ['csv', 'tsv'];
  const xlsxExtensions = ['xlsx', 'xls'];
  const pptxExtensions = ['pptx', 'ppt'];
  const docxExtensions = ['docx'];
  const htmlExtensions = ['html', 'htm'];
  // Web's lists (`getFileCategory`, packages/ui): a format the device cannot
  // decode still reaches the player, which shows its own failure.
  const videoExtensions = ['mp4', 'webm', 'mov', 'avi', 'mkv', 'm4v', 'ogv'];
  const audioExtensions = ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'opus', 'wma'];
  const jsonExtensions = ['json', 'jsonc', 'json5'];
  const codeExtensions = [
    'js', 'jsx', 'ts', 'tsx', 'py', 'pyi', 'pyx', 'pyw',
    'java', 'c', 'cpp', 'cc', 'cxx', 'h', 'hpp', 'hxx', 'm', 'mm',
    'cs', 'rb', 'erb', 'go', 'rs', 'php', 'swift', 'kt', 'kts', 'scala',
    'r', 'rmd', 'hs', 'lhs', 'lua', 'perl', 'pl', 'pm',
    'sql', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
    'css', 'scss', 'sass', 'less', 'styl',
    'yaml', 'yml', 'toml', 'ini', 'conf', 'config', 'cfg', 'properties',
    'xml', 'xsl', 'xslt', 'wsdl',
    'dart', 'vim', 'dockerfile', 'makefile',
    'vue', 'svelte',
    'proto', 'graphql', 'gql',
    'gradle', 'groovy', 'clj', 'cljs', 'ex', 'exs',
    'f90', 'f95', 'f03', 'for',
    'zig', 'nim', 'v', 'cr', 'jl',
    'env', 'gitignore', 'editorconfig',
  ];
  const textExtensions = ['txt', 'log', 'rtf', 'tex', 'rst', 'org', 'nfo', 'info'];
  // Web's zip containers and SQLite files (`getFileCategory`). `.tar.gz` is not zip.
  const zipExtensions = ['zip', 'jar', 'war', 'whl', 'vsix', 'nupkg', 'xpi', 'apk'];
  const sqliteExtensions = ['db', 'sqlite', 'sqlite3', 'db3', 'sdb', 's3db'];
  const binaryExtensions = ['tar', 'gz', 'rar', '7z', 'exe', 'dmg', 'pkg', 'deb', 'rpm'];

  // SVG is never drawn on mobile (Jay, 2026-09-22, `lib/files/svg-policy`):
  // it reads as its markup, so Copy works, and Download hands the real file to
  // the device. The `SvgXml` renderer that briefly lived here is gone.
  if (ext === 'mmd' || ext === 'mermaid') return FilePreviewType.MERMAID;
  if (ext === 'svg') return FilePreviewType.TEXT;
  if (imageExtensions.includes(ext)) return FilePreviewType.IMAGE;
  if (documentExtensions.includes(ext)) return FilePreviewType.PDF;
  if (markdownExtensions.includes(ext)) return FilePreviewType.MARKDOWN;
  if (csvExtensions.includes(ext)) return FilePreviewType.CSV;
  if (xlsxExtensions.includes(ext)) return FilePreviewType.XLSX;
  if (pptxExtensions.includes(ext)) return FilePreviewType.PPTX;
  if (docxExtensions.includes(ext)) return FilePreviewType.DOCX;
  if (htmlExtensions.includes(ext)) return FilePreviewType.HTML;
  if (zipExtensions.includes(ext)) return FilePreviewType.ZIP;
  if (sqliteExtensions.includes(ext)) return FilePreviewType.SQLITE;
  if (videoExtensions.includes(ext)) return FilePreviewType.VIDEO;
  if (audioExtensions.includes(ext)) return FilePreviewType.AUDIO;
  if (jsonExtensions.includes(ext)) return FilePreviewType.JSON;
  if (codeExtensions.includes(ext)) return FilePreviewType.CODE;
  if (textExtensions.includes(ext)) return FilePreviewType.TEXT;
  if (binaryExtensions.includes(ext)) return FilePreviewType.BINARY;

  return FilePreviewType.OTHER;
}

// Helper to get language for syntax highlighting
export function getLanguageFromFilename(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || '';

  const languageMap: Record<string, string> = {
    'js': 'javascript', 'jsx': 'javascript', 'mjs': 'javascript', 'cjs': 'javascript',
    'ts': 'typescript', 'tsx': 'typescript',
    'py': 'python', 'pyi': 'python', 'pyx': 'python', 'pyw': 'python',
    'rb': 'ruby', 'erb': 'ruby', 'gemspec': 'ruby',
    'java': 'java',
    'c': 'c', 'h': 'c', 'm': 'objectivec',
    'cpp': 'cpp', 'cc': 'cpp', 'cxx': 'cpp', 'hpp': 'cpp', 'hxx': 'cpp', 'mm': 'objectivec',
    'cs': 'csharp',
    'go': 'go',
    'rs': 'rust',
    'php': 'php',
    'swift': 'swift',
    'kt': 'kotlin', 'kts': 'kotlin',
    'scala': 'scala',
    'r': 'r', 'rmd': 'r',
    'hs': 'haskell', 'lhs': 'haskell',
    'lua': 'lua',
    'perl': 'perl', 'pl': 'perl', 'pm': 'perl',
    'sql': 'sql',
    'sh': 'bash', 'bash': 'bash', 'zsh': 'bash', 'fish': 'bash',
    'ps1': 'powershell', 'bat': 'dos', 'cmd': 'dos',
    'css': 'css', 'scss': 'scss', 'sass': 'scss', 'less': 'less',
    'html': 'html', 'htm': 'html',
    'xml': 'xml', 'xsl': 'xml', 'xslt': 'xml', 'wsdl': 'xml',
    'yaml': 'yaml', 'yml': 'yaml',
    'toml': 'ini', 'ini': 'ini', 'conf': 'ini', 'cfg': 'ini', 'properties': 'properties',
    'json': 'json', 'jsonc': 'json', 'json5': 'json',
    'md': 'markdown', 'mdx': 'markdown',
    'dart': 'dart',
    'vim': 'vim',
    'vue': 'xml', 'svelte': 'xml',
    'proto': 'protobuf', 'graphql': 'graphql', 'gql': 'graphql',
    'gradle': 'gradle', 'groovy': 'groovy',
    'clj': 'clojure', 'cljs': 'clojure',
    'ex': 'elixir', 'exs': 'elixir',
    'jl': 'julia',
    'zig': 'zig', 'nim': 'nim',
    'dockerfile': 'dockerfile', 'makefile': 'makefile',
  };

  return languageMap[ext] || 'plaintext';
}
/**
 * How a preview's content reaches the renderer: as text (the hook fetches and
 * the renderer truncates), as a blob (image / PDF / Office / archive /
 * database / video / audio), or not at all — other binaries download instead
 * of loading.
 */
export function previewFetchKind(previewType: FilePreviewType): 'text' | 'blob' | 'none' {
  switch (previewType) {
    case FilePreviewType.IMAGE:
    case FilePreviewType.PDF:
    case FilePreviewType.DOCX:
    case FilePreviewType.XLSX:
    case FilePreviewType.PPTX:
    case FilePreviewType.ZIP:
    case FilePreviewType.SQLITE:
    case FilePreviewType.VIDEO:
    case FilePreviewType.AUDIO:
      return 'blob';
    case FilePreviewType.BINARY:
      return 'none';
    default:
      return 'text';
  }
}

/**
 * A blob preview that renders from a file on disk instead of a base64 data
 * URL: the bytes stream to the cache natively and never enter the JS heap.
 * An image and media draw from `file://` on both platforms, and a PDF on iOS
 * (the native WebView). Android's PDF (pdf.js) and DOCX (mammoth.js) on both
 * platforms read the bytes inside a WebView HTML page, so they keep the data
 * URL.
 */
export function previewReadsFromFile(previewType: FilePreviewType, os: string): boolean {
  if (isMediaPreview(previewType)) return true;
  if (previewType === FilePreviewType.IMAGE) return true;
  if (previewType === FilePreviewType.PDF) return os === 'ios';
  return false;
}

/**
 * Video and audio play only from the cache file (`previewReadsFromFile`): a
 * failed download is the preview's error, never a fall back to a data URL,
 * which would hold the whole recording in JS.
 */
export function isMediaPreview(previewType: FilePreviewType): boolean {
  return previewType === FilePreviewType.VIDEO || previewType === FilePreviewType.AUDIO;
}

/** The files a WebView page opens from their bytes with a cdnjs library (`file-preview-scripted-html`). */
export type ScriptedPreviewType =
  | FilePreviewType.XLSX
  | FilePreviewType.PPTX
  | FilePreviewType.ZIP
  | FilePreviewType.SQLITE;

export function isScriptedPreview(
  previewType: FilePreviewType,
): previewType is ScriptedPreviewType {
  return (
    previewType === FilePreviewType.XLSX ||
    previewType === FilePreviewType.PPTX ||
    previewType === FilePreviewType.ZIP ||
    previewType === FilePreviewType.SQLITE
  );
}
