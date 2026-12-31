/**
 * Bakes single-weight Keyline Icons (`@iconify-json/keyline-icons`, 24×24 rounded
 * stroke & solid `-fill` glyphs) — with Phosphor 256×256 fallback only for brand
 * logos and niche file-extension glyphs without a Keyline match — into
 * `lib/icons/paths.generated.ts`, eliminating runtime icon-library bundle bloat.
 *
 * Run: `bun scripts/bake-icons.ts` (from `apps/mobile`).
 *
 * Extracts:
 * - `DEFAULT_ICON_WEIGHT` (from `lib/icons/icon-config.ts`, currently `'regular'`)
 *   for every `withAppWeight(...)` icon in `lib/icons/index.ts`;
 * - the pinned weight for every `withFixedWeight(...)` icon in `lib/icons/index.ts`;
 * - `'fill'` for every icon in `STATIC_FILL_ICONS` (dynamic icon maps + common
 *   toggleable/status icons) PLUS any icon directly passed `weight="fill"` anywhere
 *   in the app source tree.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

type BakeWeight = 'thin' | 'light' | 'regular' | 'bold' | 'fill';
const VALID_WEIGHTS = new Set<BakeWeight>(['thin', 'light', 'regular', 'bold', 'fill']);

const MOBILE_ROOT = path.join(import.meta.dir, '..');
const INDEX_PATH = path.join(MOBILE_ROOT, 'lib/icons/index.ts');
const CONFIG_PATH = path.join(MOBILE_ROOT, 'lib/icons/icon-config.ts');
const OUT_PATH = path.join(MOBILE_ROOT, 'lib/icons/paths.generated.ts');
const SOURCE_DIRS = ['app', 'components', 'lib', 'hooks', 'stores', 'contexts', 'api', 'types'];

/**
 * Curated mapping from every registry glyph name in `lib/icons/index.ts` to its
 * Keyline rounded stroke icon name in `@iconify-json/keyline-icons/icons.json`.
 *
 * `null` opts into Phosphor fallback — reserved strictly for brand logos and
 * file-extension glyphs that Keyline does not ship.
 */
const KEYLINE_MAP: Readonly<Record<string, string | null>> = {
  Alarm: 'alarm-clock',
  AppWindow: 'app-window',
  Archive: 'archive',
  ArrowBendUpLeft: 'reply',
  ArrowClockwise: 'rotate-cw',
  ArrowCounterClockwise: 'rotate-ccw',
  ArrowDown: 'arrow-down',
  ArrowElbowLeftUp: 'corner-left-up',
  ArrowLeft: 'arrow-left',
  ArrowRight: 'arrow-right',
  ArrowSquareOut: 'square-arrow-out-up-right',
  ArrowUp: 'arrow-up',
  ArrowUpRight: 'arrow-up-right',
  ArrowsInSimple: 'fullscreen-exit',
  ArrowsOutSimple: 'fullscreen',
  Backspace: 'delete',
  Bell: 'bell',
  BookOpen: 'book-open',
  Books: 'library-big',
  Brain: 'brain',
  Browser: 'app-window-2',
  Buildings: 'buildings',
  Calendar: 'calendar',
  CalendarDots: 'calendar-days',
  Camera: 'camera',
  CardsThree: 'flashcards',
  CaretDown: 'chevron-down',
  CaretLeft: 'chevron-left',
  CaretRight: 'chevron-right',
  CaretUp: 'chevron-up',
  CaretUpDown: 'chevrons-up-down',
  Certificate: 'award',
  Chat: 'message-square',
  ChatCircle: 'message',
  ChatCircleSlash: 'message-off',
  ChatsTeardrop: 'messages',
  Check: 'check',
  CheckCircle: 'circle-check',
  CheckSquare: 'square-check',
  Checks: 'double-check',
  Circle: 'circle',
  Clipboard: 'clipboard',
  Clock: 'clock',
  ClockCounterClockwise: 'history',
  CodeSimple: 'code',
  Cpu: 'cpu',
  CreditCard: 'credit-card',
  Cube: 'box',
  Database: 'database',
  DotsThree: 'more-horizontal',
  DotsThreeVertical: 'more-vertical',
  DownloadSimple: 'download',
  Envelope: 'mail',
  Eyeglasses: 'glasses',
  File: 'file',
  FileArchive: 'file-zip',
  FileAudio: 'file-audio',
  FileC: null,
  FileCode: 'file-code',
  FileCpp: null,
  FileCss: 'file-css',
  FileCsv: 'file-csv',
  FileDashed: 'file-dashed',
  FileDoc: 'file-doc',
  FileHtml: 'file-html',
  FileImage: 'file-image',
  FileIni: null,
  FileJpg: 'file-jpg',
  FileJs: 'file-js',
  FileJsx: 'file-jsx',
  FileLock: 'file-lock',
  FileMd: 'file-md',
  FileMinus: 'file-minus',
  FilePdf: 'file-pdf',
  FilePlus: 'file-plus',
  FilePng: 'file-png',
  FilePpt: 'file-ppt',
  FilePy: 'file-py',
  FileRs: null,
  FileSql: 'file-sql',
  FileSvg: 'file-svg',
  FileText: 'file-text',
  FileTs: null,
  FileTsx: 'file-tsx',
  FileTxt: 'file-txt',
  FileVideo: 'file-video',
  FileVue: null,
  FileX: 'file-x',
  FileXls: 'file-xls',
  FileZip: 'file-zip',
  Files: 'files',
  Fingerprint: 'fingerprint-pattern',
  Folder: 'folder',
  FolderOpen: 'folder-open',
  FolderPlus: 'folder-plus',
  FolderSimpleDashed: 'folder-dashed',
  Funnel: 'filter',
  GearSix: 'settings',
  GitBranch: 'git-branch',
  GitCommit: 'git-commit-horizontal',
  GitDiff: 'git-compare',
  GitPullRequest: 'git-pull-request',
  GithubLogo: null,
  Globe: 'globe',
  GoogleLogo: null,
  Hash: 'hash',
  Image: 'image',
  Infinity: 'infinity',
  Info: 'info',
  Kanban: 'columns-3',
  Key: 'key-round',
  Lifebuoy: 'lifebuoy',
  Lightning: 'zap',
  Link: 'link',
  LinkSimple: 'link-2',
  LinkedinLogo: null,
  List: 'list',
  ListChecks: 'list-checks',
  Lock: 'lock',
  MagnifyingGlass: 'search',
  Microphone: 'mic',
  Minus: 'minus',
  Monitor: 'monitor',
  MonitorPlay: 'monitor-2-play',
  Moon: 'moon',
  MusicNotes: 'music-note',
  NotePencil: 'square-pen',
  Palette: 'palette',
  PaperPlaneTilt: 'send',
  Pause: 'pause',
  Pencil: 'pen',
  PencilSimple: 'pen-line',
  Phone: 'phone',
  Play: 'play',
  Plug: 'plug',
  Plus: 'plus',
  Presentation: 'easel',
  PresentationChart: 'easel-chart',
  Prohibit: 'ban',
  PushPin: 'pin',
  PushPinSlash: 'pin-off',
  Question: 'circle-question',
  ReadCvLogo: 'book-open-text',
  ReduceMotion: 'reduce-motion',
  RedditLogo: null,
  Robot: 'bot',
  Scissors: 'scissors',
  ShareNetwork: 'share',
  ShieldCheck: 'shield-check',
  ShieldWarning: 'shield-alert',
  SignOut: 'log-out',
  SlidersHorizontal: 'sliders-horizontal',
  Sparkle: 'sparkles',
  SpeakerHigh: 'volume',
  Square: 'square',
  SquaresFour: 'grid-squares',
  Stack: 'layers',
  Star: 'star',
  StopCircle: 'circle-stop',
  Sun: 'sun',
  Table: 'table',
  Terminal: 'terminal',
  TerminalWindow: 'square-terminal',
  TextT: 'type',
  TiktokLogo: null,
  Trash: 'bin-2',
  Tray: 'inbox',
  TreeStructure: 'workflow',
  TrendDown: 'trending-down',
  TrendUp: 'trending-up',
  User: 'user',
  UserPlus: 'user-plus',
  Users: 'users',
  UsersThree: 'users-3',
  Vibrate: 'smartphone-ringing',
  Video: 'video',
  Warning: 'triangle-alert',
  WarningCircle: 'circle-alert',
  WebhooksLogo: 'webhook',
  WifiHigh: 'wifi',
  WifiSlash: 'wifi-x',
  X: 'x',
  XCircle: 'circle-x',
  XLogo: null,
  YoutubeLogo: null,
};

/**
 * Icons whose `'fill'` weight is baked in addition to any direct `weight="fill"`
 * JSX call sites discovered by scanning the source tree.
 *
 * Covers:
 * - dynamic icon tables rendered with `weight="fill"` (`file-icons.tsx` GLYPHS,
 *   `toast.tsx` typeIcon, `genui/components/inline.tsx` CALLOUT,
 *   `SessionErrorBanner.tsx` StatusTile -> `error-row.tsx`);
 * - common toggleable/status glyphs for safe future `weight="fill"` overrides.
 */
const STATIC_FILL_ICONS = [
  // Dynamic status / toast / callout / error-banner / filter / folder / media glyphs
  'ChatCircleSlash',
  'CheckCircle',
  'CreditCard',
  'Folder',
  'Funnel',
  'ShareNetwork',
  'GitPullRequest',
  'Info',
  'Key',
  'Lightning',
  'Play',
  'Prohibit',
  'Star',
  'Warning',
  'WarningCircle',
  'XCircle',
  // components/files/file-icons.tsx GLYPHS (all 35 entries)
  'Certificate',
  'Database',
  'File',
  'FileArchive',
  'FileAudio',
  'FileC',
  'FileCode',
  'FileCpp',
  'FileCss',
  'FileCsv',
  'FileDoc',
  'FileHtml',
  'FileImage',
  'FileIni',
  'FileJpg',
  'FileJs',
  'FileJsx',
  'FileLock',
  'FileMd',
  'FilePdf',
  'FilePng',
  'FilePpt',
  'FilePy',
  'FileRs',
  'FileSql',
  'FileSvg',
  'FileTs',
  'FileTsx',
  'FileTxt',
  'FileVideo',
  'FileVue',
  'FileXls',
  'FileZip',
  'GitBranch',
  'TerminalWindow',
  // Common toggleable / status / media glyphs (safety net)
  'Bell',
  'CheckSquare',
  'Circle',
  'FileText',
  'FolderOpen',
  'Lock',
  'Moon',
  'Pause',
  'PushPin',
  'PushPinSlash',
  'Question',
  'ShieldCheck',
  'ShieldWarning',
  'Sparkle',
  'Square',
  'StopCircle',
  'Sun',
] as const;

type KeylineIconSet = {
  icons: Record<string, { body: string }>;
  aliases?: Record<string, { parent: string }>;
};

type IconPathLayer = readonly [d: string, mode: 's' | 'f' | 'e', sw?: number];

type IconGraphic =
  | { readonly vb: 24; readonly m: 's'; readonly d: string | readonly string[] }
  | { readonly vb: 24; readonly m: 'f'; readonly d: string | readonly string[]; readonly eo?: 1 }
  | { readonly vb: 24; readonly m: 'm'; readonly p: readonly IconPathLayer[] }
  | { readonly vb: 256; readonly m: 'f'; readonly d: string | readonly string[] };

const req = createRequire(path.join(MOBILE_ROOT, 'package.json'));

function loadKeylineIcons(): KeylineIconSet {
  const jsonPath = req.resolve('@iconify-json/keyline-icons/icons.json');
  return JSON.parse(readFileSync(jsonPath, 'utf8')) as KeylineIconSet;
}

function resolveKeylineBody(set: KeylineIconSet, name: string): string | undefined {
  const direct = set.icons[name];
  if (direct) return direct.body;
  const alias = set.aliases?.[name];
  if (alias) return set.icons[alias.parent]?.body;
  return undefined;
}

function resolvePhosphorDefsDir(): string {
  const local = path.join(MOBILE_ROOT, 'node_modules/phosphor-react-native/src/defs');
  if (existsSync(local)) return local;
  const pkgPath = req.resolve('phosphor-react-native/package.json');
  const resolved = path.join(path.dirname(pkgPath), 'src/defs');
  if (!existsSync(resolved)) {
    throw new Error(`Could not find phosphor-react-native/src/defs at ${resolved}`);
  }
  return resolved;
}

function readDefaultWeight(): BakeWeight {
  const src = readFileSync(CONFIG_PATH, 'utf8');
  const match = src.match(/export\s+const\s+DEFAULT_ICON_WEIGHT\b[^=]*=\s*['"](\w+)['"]/);
  if (!match) {
    throw new Error(`Could not parse DEFAULT_ICON_WEIGHT from ${CONFIG_PATH}`);
  }
  const weight = match[1] as BakeWeight;
  if (!VALID_WEIGHTS.has(weight)) {
    throw new Error(`Unsupported DEFAULT_ICON_WEIGHT "${weight}" in ${CONFIG_PATH}`);
  }
  return weight;
}

function parseRegistry(defaultWeight: BakeWeight): {
  glyphs: string[];
  weightsByGlyph: Map<string, Set<BakeWeight>>;
} {
  const src = readFileSync(INDEX_PATH, 'utf8');
  const weightsByGlyph = new Map<string, Set<BakeWeight>>();

  const add = (glyph: string, weight: BakeWeight) => {
    let set = weightsByGlyph.get(glyph);
    if (!set) {
      set = new Set();
      weightsByGlyph.set(glyph, set);
    }
    set.add(weight);
  };

  for (const m of src.matchAll(/^export\s+const\s+\w+\s*=\s*withAppWeight\(\s*['"](\w+)['"]\s*,/gm)) {
    add(m[1]!, defaultWeight);
  }

  for (const m of src.matchAll(
    /^export\s+const\s+\w+\s*=\s*withFixedWeight\(\s*['"](\w+)['"]\s*,\s*['"](\w+)['"]\s*,/gm,
  )) {
    const glyph = m[1]!;
    const weight = m[2] as BakeWeight;
    if (!VALID_WEIGHTS.has(weight)) {
      throw new Error(`Unsupported withFixedWeight "${weight}" for "${glyph}" in ${INDEX_PATH}`);
    }
    add(glyph, weight);
  }

  if (weightsByGlyph.size === 0) {
    throw new Error(`No withAppWeight/withFixedWeight entries found in ${INDEX_PATH}`);
  }

  const glyphs = [...weightsByGlyph.keys()].sort();
  return { glyphs, weightsByGlyph };
}

/**
 * Scans the mobile source tree for direct `weight="fill"` (or conditional `'fill'`)
 * usages on icons imported from `@/lib/icons` and returns their registry glyph names.
 */
function scanDirectFillGlyphs(registryGlyphs: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();

  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path.relative(MOBILE_ROOT, fullPath) === 'lib/icons') continue;
        walk(fullPath);
        continue;
      }
      if (!/\.(tsx?|jsx?)$/.test(entry.name) || /\.test\.(tsx?|jsx?)$/.test(entry.name)) continue;

      const source = readFileSync(fullPath, 'utf8');
      if (!source.includes('weight=')) continue;

      const localToGlyph = new Map<string, string>();
      for (const imp of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]@\/lib\/icons['"]/g)) {
        for (const raw of imp[1]!.split(',')) {
          const item = raw.trim().replace(/^type\s+/, '');
          if (!item) continue;
          const [exported, alias] = item.split(/\s+as\s+/).map((s) => s.trim());
          if (!exported || !exported.endsWith('Icon')) continue;
          const glyph = exported.slice(0, -4);
          if (registryGlyphs.has(glyph)) {
            localToGlyph.set(alias || exported, glyph);
          }
        }
      }
      if (localToGlyph.size === 0) continue;

      for (const tag of source.matchAll(
        /<([A-Z]\w*)\b([^>]*?\bweight=(?:"fill"|'fill'|\{[^}]*['"]fill['"][^}]*\})[^>]*?)>/gs,
      )) {
        const tagName = tag[1]!;
        const attrs = tag[2]!;
        const directGlyph = localToGlyph.get(tagName);
        if (directGlyph) {
          found.add(directGlyph);
          continue;
        }
        if (tagName === 'Icon') {
          const asMatch = attrs.match(/\bas=\{(\w+)\}/);
          const asGlyph = asMatch ? localToGlyph.get(asMatch[1]!) : undefined;
          if (asGlyph) found.add(asGlyph);
        }
      }
    }
  };

  for (const dir of SOURCE_DIRS) walk(path.join(MOBILE_ROOT, dir));
  return found;
}

function parseSvgAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of raw.matchAll(/([\w-]+)\s*=\s*"([^"]*)"/g)) {
    attrs[m[1]!] = m[2]!;
  }
  return attrs;
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(4)));
}

function primitiveToPathD(tag: string, attrs: Record<string, string>, iconName: string): string {
  switch (tag) {
    case 'path': {
      const d = attrs.d?.trim();
      if (!d) throw new Error(`Empty <path d> in Keyline icon "${iconName}"`);
      return d;
    }
    case 'circle': {
      const cx = Number(attrs.cx ?? 0);
      const cy = Number(attrs.cy ?? 0);
      const r = Number(attrs.r ?? 0);
      return `M${fmtNum(cx - r)} ${fmtNum(cy)}a${fmtNum(r)} ${fmtNum(r)} 0 1 0 ${fmtNum(r * 2)} 0a${fmtNum(r)} ${fmtNum(r)} 0 1 0 ${fmtNum(-r * 2)} 0`;
    }
    case 'rect': {
      const x = Number(attrs.x ?? 0);
      const y = Number(attrs.y ?? 0);
      const w = Number(attrs.width ?? 0);
      const h = Number(attrs.height ?? 0);
      const rx = Math.min(Number(attrs.rx ?? attrs.ry ?? 0), w / 2);
      const ry = Math.min(Number(attrs.ry ?? attrs.rx ?? 0), h / 2);
      if (rx <= 0 && ry <= 0) {
        return `M${fmtNum(x)} ${fmtNum(y)}H${fmtNum(x + w)}V${fmtNum(y + h)}H${fmtNum(x)}Z`;
      }
      return [
        `M${fmtNum(x + rx)} ${fmtNum(y)}`,
        `H${fmtNum(x + w - rx)}`,
        `A${fmtNum(rx)} ${fmtNum(ry)} 0 0 1 ${fmtNum(x + w)} ${fmtNum(y + ry)}`,
        `V${fmtNum(y + h - ry)}`,
        `A${fmtNum(rx)} ${fmtNum(ry)} 0 0 1 ${fmtNum(x + w - rx)} ${fmtNum(y + h)}`,
        `H${fmtNum(x + rx)}`,
        `A${fmtNum(rx)} ${fmtNum(ry)} 0 0 1 ${fmtNum(x)} ${fmtNum(y + h - ry)}`,
        `V${fmtNum(y + ry)}`,
        `A${fmtNum(rx)} ${fmtNum(ry)} 0 0 1 ${fmtNum(x + rx)} ${fmtNum(y)}Z`,
      ].join('');
    }
    case 'line': {
      const x1 = Number(attrs.x1 ?? 0);
      const y1 = Number(attrs.y1 ?? 0);
      const x2 = Number(attrs.x2 ?? 0);
      const y2 = Number(attrs.y2 ?? 0);
      return `M${fmtNum(x1)} ${fmtNum(y1)}L${fmtNum(x2)} ${fmtNum(y2)}`;
    }
    case 'polyline':
    case 'polygon': {
      const nums = (attrs.points ?? '')
        .trim()
        .split(/[\s,]+/)
        .filter(Boolean)
        .map(Number);
      if (nums.length < 4 || nums.length % 2 !== 0) {
        throw new Error(`Invalid <${tag} points> in Keyline icon "${iconName}"`);
      }
      const parts = [`M${fmtNum(nums[0]!)} ${fmtNum(nums[1]!)}`];
      for (let i = 2; i < nums.length; i += 2) {
        parts.push(`L${fmtNum(nums[i]!)} ${fmtNum(nums[i + 1]!)}`);
      }
      if (tag === 'polygon') parts.push('Z');
      return parts.join('');
    }
    default:
      throw new Error(`Unsupported SVG element <${tag}> in Keyline icon "${iconName}"`);
  }
}

interface InheritedStyle {
  fill: string;
  stroke: string;
  strokeWidth: number;
  fillRule: string;
}

const DEFAULT_STYLE: InheritedStyle = {
  fill: 'none',
  stroke: 'none',
  strokeWidth: 2,
  fillRule: 'nonzero',
};

function mergeStyle(parent: InheritedStyle, attrs: Record<string, string>): InheritedStyle {
  return {
    fill: attrs.fill ?? parent.fill,
    stroke: attrs.stroke ?? parent.stroke,
    strokeWidth: attrs['stroke-width'] !== undefined ? Number(attrs['stroke-width']) : parent.strokeWidth,
    fillRule: attrs['fill-rule'] ?? parent.fillRule,
  };
}

/**
 * Parses a Keyline 24×24 SVG body into a compact `IconGraphic` descriptor.
 * Preserves exact paint order, fill rules (`evenodd`), mixed stroke+fill layers,
 * and per-layer optical stroke widths (e.g. `1.5` on file-extension letters).
 */
function parseKeylineBody(body: string, iconName: string): IconGraphic {
  const tokenRe = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g;
  const stack: InheritedStyle[] = [DEFAULT_STYLE];
  const layers: Array<{ d: string; mode: 's' | 'f' | 'e'; sw: number }> = [];
  let cursor = 0;

  for (const match of body.matchAll(tokenRe)) {
    const leading = body.slice(cursor, match.index!).trim();
    if (leading.length > 0) {
      throw new Error(`Unexpected text "${leading}" in Keyline icon "${iconName}"`);
    }
    cursor = match.index! + match[0].length;

    const isClose = match[1] === '/';
    const tag = match[2]!;
    const rawAttrs = match[3] ?? '';
    const isSelfClosing = match[4] === '/';

    if (isClose) {
      if (tag !== 'g' || stack.length <= 1) {
        throw new Error(`Unexpected closing tag </${tag}> in Keyline icon "${iconName}"`);
      }
      stack.pop();
      continue;
    }

    const attrs = parseSvgAttrs(rawAttrs);
    const style = mergeStyle(stack[stack.length - 1]!, attrs);

    if (tag === 'g') {
      if (!isSelfClosing) stack.push(style);
      continue;
    }

    const d = primitiveToPathD(tag, attrs, iconName);
    const hasFill = style.fill !== 'none';
    const hasStroke = style.stroke !== 'none';
    if (!hasFill && !hasStroke) {
      throw new Error(`Element <${tag}> has neither fill nor stroke in Keyline icon "${iconName}"`);
    }
    if (hasFill) {
      layers.push({ d, mode: style.fillRule === 'evenodd' ? 'e' : 'f', sw: 0 });
    }
    if (hasStroke) {
      layers.push({ d, mode: 's', sw: style.strokeWidth });
    }
  }

  const trailing = body.slice(cursor).trim();
  if (trailing.length > 0 || stack.length !== 1 || layers.length === 0) {
    throw new Error(`Failed to parse Keyline icon "${iconName}": leftover="${trailing}", depth=${stack.length}`);
  }

  const allStandardStroke = layers.every((l) => l.mode === 's' && l.sw === 2);
  if (allStandardStroke) {
    return {
      vb: 24,
      m: 's',
      d: layers.length === 1 ? layers[0]!.d : layers.map((l) => l.d),
    };
  }

  const allNonZeroFill = layers.every((l) => l.mode === 'f');
  if (allNonZeroFill) {
    return {
      vb: 24,
      m: 'f',
      d: layers.length === 1 ? layers[0]!.d : layers.map((l) => l.d),
    };
  }

  const allEvenOddFill = layers.every((l) => l.mode === 'e');
  if (allEvenOddFill) {
    return {
      vb: 24,
      m: 'f',
      d: layers.length === 1 ? layers[0]!.d : layers.map((l) => l.d),
      eo: 1,
    };
  }

  const packed: IconPathLayer[] = layers.map((l) =>
    l.mode === 's' && l.sw !== 2 ? [l.d, 's', l.sw] : [l.d, l.mode],
  );
  return { vb: 24, m: 'm', p: packed };
}

function extractPhosphorGraphic(defsDir: string, glyph: string, weight: BakeWeight): IconGraphic {
  const defPath = path.join(defsDir, `${glyph}.tsx`);
  if (!existsSync(defPath)) {
    throw new Error(`Missing Phosphor definition file for "${glyph}": ${defPath}`);
  }
  const src = readFileSync(defPath, 'utf8');
  const blockRe = new RegExp(`\\[\\s*['"]${weight}['"],\\s*<>([\\s\\S]*?)</>,\\s*\\]`);
  const blockMatch = src.match(blockRe);
  if (!blockMatch) {
    throw new Error(`Could not find weight "${weight}" in ${defPath}`);
  }

  const inner = blockMatch[1]!.trim();
  const pathRe = /<Path\s+d="([^"]+)"\s*\/>/g;
  const paths = [...inner.matchAll(pathRe)].map((m) => m[1]!);
  const leftover = inner.replace(pathRe, '').trim();
  if (paths.length === 0 || leftover.length > 0) {
    throw new Error(
      `Unsupported SVG primitives in ${defPath} [${weight}]. Leftover content: ${leftover || '(empty)'}`,
    );
  }
  return { vb: 256, m: 'f', d: paths.length === 1 ? paths[0]! : paths };
}

function serializeGraphic(graphic: IconGraphic): string {
  if (graphic.vb === 256) {
    const d =
      typeof graphic.d === 'string'
        ? JSON.stringify(graphic.d)
        : `[${graphic.d.map((s) => JSON.stringify(s)).join(', ')}]`;
    return `{ vb: 256, m: 'f', d: ${d} }`;
  }
  if (graphic.m === 'm') {
    const layers = graphic.p
      .map(([d, mode, sw]) =>
        sw !== undefined
          ? `[${JSON.stringify(d)}, '${mode}', ${sw}]`
          : `[${JSON.stringify(d)}, '${mode}']`,
      )
      .join(', ');
    return `{ vb: 24, m: 'm', p: [${layers}] }`;
  }
  const d =
    typeof graphic.d === 'string'
      ? JSON.stringify(graphic.d)
      : `[${graphic.d.map((s) => JSON.stringify(s)).join(', ')}]`;
  if (graphic.m === 'f' && graphic.eo === 1) {
    return `{ vb: 24, m: 'f', d: ${d}, eo: 1 }`;
  }
  return `{ vb: 24, m: '${graphic.m}', d: ${d} }`;
}

function main() {
  const keylineSet = loadKeylineIcons();
  const defsDir = resolvePhosphorDefsDir();
  const defaultWeight = readDefaultWeight();
  const { glyphs, weightsByGlyph } = parseRegistry(defaultWeight);
  const registrySet = new Set(glyphs);

  // Fail loudly if any registry glyph is missing from KEYLINE_MAP or maps to a missing Keyline key.
  const unmappedRegistryGlyphs = glyphs.filter((g) => !(g in KEYLINE_MAP));
  if (unmappedRegistryGlyphs.length > 0) {
    throw new Error(
      `Registry glyphs missing from KEYLINE_MAP in scripts/bake-icons.ts: ${unmappedRegistryGlyphs.join(', ')}`,
    );
  }
  const staleMapEntries = Object.keys(KEYLINE_MAP).filter((g) => !registrySet.has(g));
  if (staleMapEntries.length > 0) {
    throw new Error(
      `Stale KEYLINE_MAP entries not present in lib/icons/index.ts: ${staleMapEntries.join(', ')}`,
    );
  }
  const missingKeylineNames: string[] = [];
  for (const [glyph, klName] of Object.entries(KEYLINE_MAP)) {
    if (klName === null) continue;
    if (!resolveKeylineBody(keylineSet, klName)) {
      missingKeylineNames.push(`${glyph} -> ${klName}`);
    }
  }
  if (missingKeylineNames.length > 0) {
    throw new Error(
      `Mapped Keyline icon(s) not found in @iconify-json/keyline-icons/icons.json: ${missingKeylineNames.join(', ')}`,
    );
  }

  const fillGlyphs = new Set<string>();
  for (const name of STATIC_FILL_ICONS) {
    if (registrySet.has(name)) fillGlyphs.add(name);
  }
  for (const name of scanDirectFillGlyphs(registrySet)) {
    fillGlyphs.add(name);
  }
  for (const name of fillGlyphs) {
    weightsByGlyph.get(name)?.add('fill');
  }

  // Group glyphs by weight in deterministic order: defaultWeight first, then 'fill', then any others.
  const weightOrder: BakeWeight[] = [defaultWeight];
  if (!weightOrder.includes('fill')) weightOrder.push('fill');
  for (const set of weightsByGlyph.values()) {
    for (const w of set) {
      if (!weightOrder.includes(w)) weightOrder.push(w);
    }
  }

  const stats = new Map<BakeWeight, { keyline: number; phosphor: number }>();
  const byWeight = new Map<BakeWeight, Array<[string, IconGraphic]>>();

  for (const weight of weightOrder) {
    const entries: Array<[string, IconGraphic]> = [];
    let keylineCount = 0;
    let phosphorCount = 0;

    for (const glyph of glyphs) {
      if (!weightsByGlyph.get(glyph)?.has(weight)) continue;

      const klName = KEYLINE_MAP[glyph] ?? null;
      if (klName !== null) {
        if (weight === 'fill') {
          const fillBody = resolveKeylineBody(keylineSet, `${klName}-fill`);
          if (fillBody) {
            entries.push([glyph, parseKeylineBody(fillBody, `${klName}-fill`)]);
            keylineCount++;
            continue;
          }
          // Mapped Keyline icon lacks a -fill counterpart -> fall back to Phosphor fill.
          entries.push([glyph, extractPhosphorGraphic(defsDir, glyph, 'fill')]);
          phosphorCount++;
          continue;
        }
        const strokeBody = resolveKeylineBody(keylineSet, klName)!;
        entries.push([glyph, parseKeylineBody(strokeBody, klName)]);
        keylineCount++;
      } else {
        entries.push([glyph, extractPhosphorGraphic(defsDir, glyph, weight)]);
        phosphorCount++;
      }
    }

    if (entries.length > 0) {
      byWeight.set(weight, entries);
      stats.set(weight, { keyline: keylineCount, phosphor: phosphorCount });
    }
  }

  const lines: string[] = [
    '// GENERATED by scripts/bake-icons.ts. Do not edit.',
    '// Run `bun scripts/bake-icons.ts` after changing lib/icons/index.ts or lib/icons/icon-config.ts.',
    '',
    "export type IconPathLayer = readonly [d: string, mode: 's' | 'f' | 'e', sw?: number];",
    '',
    'export type IconGraphic =',
    "  | { readonly vb: 24; readonly m: 's'; readonly d: string | readonly string[] }",
    "  | { readonly vb: 24; readonly m: 'f'; readonly d: string | readonly string[]; readonly eo?: 1 }",
    "  | { readonly vb: 24; readonly m: 'm'; readonly p: readonly IconPathLayer[] }",
    "  | { readonly vb: 256; readonly m: 'f'; readonly d: string | readonly string[] };",
    '',
    'export type IconGlyphName =',
    ...glyphs.map((g) => `  | '${g}'`),
    ';',
    '',
    'export const ICON_PATHS: Readonly<Partial<Record<string, Readonly<Partial<Record<IconGlyphName, IconGraphic>>>>>> = {',
  ];

  for (const [weight, entries] of byWeight) {
    lines.push(`  ${weight}: {`);
    for (const [glyph, graphic] of entries) {
      lines.push(`    ${glyph}: ${serializeGraphic(graphic)},`);
    }
    lines.push('  },');
  }

  lines.push('};', '');

  const output = lines.join('\n');
  writeFileSync(OUT_PATH, output, 'utf8');

  const summary = [...byWeight.entries()]
    .map(([w, e]) => {
      const s = stats.get(w)!;
      return `${w}=${e.length} (keyline=${s.keyline}, phosphor=${s.phosphor})`;
    })
    .join(', ');
  console.log(
    `wrote ${path.relative(MOBILE_ROOT, OUT_PATH)}: ${glyphs.length} glyphs [${summary}], ${output.length} bytes (${(output.length / 1024).toFixed(1)} KB)`,
  );
}

main();
