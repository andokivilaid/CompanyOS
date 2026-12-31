/**
 * Syntax highlighting for every code surface in apps/mobile.
 *
 * Same engine and palette as web (`apps/web/src/components/markdown/code/
 * shiki-highlighter.ts`): Shiki with `min-light` / `min-dark`. Two differences,
 * both forced by the platform:
 *
 * 1. **Regex engine.** Web runs Oniguruma compiled to WebAssembly. Hermes has
 *    no WebAssembly, so this uses Shiki's JavaScript engine, which rewrites
 *    each Oniguruma pattern into a native `RegExp`. `target: 'ES2018'` keeps
 *    the output off the `v` flag, which Hermes rejects ("Invalid RegExp:
 *    Invalid flags"). The scanner still needs the `d` flag (`match.indices`);
 *    Hermes supports it. Hermes also drops named groups from `matchAll`,
 *    which the pattern translator depends on; `match-all-groups.ts` repairs
 *    that before the engine starts. All three facts were measured on the
 *    Hermes VM the app ships: `scripts/hermes-highlight-check/run.sh`.
 *
 * 2. **Output.** React Native has no DOM, so the API returns tokens
 *    (`CodeLine[]`: lines of `{ content, color }`) instead of HTML. Font
 *    style and weight are dropped, as web's transformer does, so highlighted
 *    code is exactly as wide as plain code.
 *
 * Grammars load lazily, one per language, on the first block that needs it.
 * Metro bundles every `import()` below into the main bundle, but a grammar's
 * module (a large JSON string) is not evaluated until that language appears.
 */
import type {
  GrammarState,
  HighlighterCore,
  LanguageRegistration,
  ThemedToken,
  ThemeRegistration,
} from 'shiki/core';

import { installMatchAllGroupsFix } from './match-all-groups';
import {
  CODE_THEME_FOREGROUND,
  codeThemeFor,
  HIGHLIGHT_LANGS,
  isHighlightLang,
  normalizeLanguage,
  PLAIN_LANGS,
  type CodeScheme,
  type HighlightLang,
} from '@/lib/code-theme';

export type { CodeScheme } from '@/lib/code-theme';

interface CodeToken {
  content: string;
  color: string;
}

export type CodeLine = CodeToken[];

type Loaded<T> = Promise<{ default: T }>;
type GrammarModule = Loaded<LanguageRegistration[]>;

/**
 * Deduplicated languages that reuse a canonical base grammar to cut bundled
 * `@shikijs/langs` weight in Metro. `LANGUAGE_LOADERS` keeps all 48 keys (1:1
 * with `HIGHLIGHT_LANGS`), while runtime highlighting resolves straight to the
 * canonical grammar so Shiki compiles each base grammar once and never collides
 * with embedded languages (`html`'s `javascript`, `ruby`'s `cpp`/`xml`, etc.).
 */
export const DEDUPED_GRAMMAR_BASE: Partial<Record<HighlightLang, HighlightLang>> = {
  javascript: 'tsx',
  jsx: 'tsx',
  typescript: 'tsx',
  cpp: 'c',
  mdx: 'markdown',
  scss: 'css',
  less: 'css',
  vue: 'html',
  svelte: 'html',
  astro: 'html',
  xml: 'html',
  jsonc: 'json',
  terraform: 'hcl',
  dotenv: 'bash',
  ini: 'bash',
};

function resolveGrammarLang(lang: HighlightLang): HighlightLang {
  return DEDUPED_GRAMMAR_BASE[lang] ?? lang;
}

/**
 * Reuse a canonical grammar module under an aliased language id so direct
 * callers of `LANGUAGE_LOADERS[lang]()` (e.g. `reference-child.ts`) can load
 * and tokenize by `lang` without bundling a duplicate grammar.
 */
async function aliasGrammar(loader: () => GrammarModule, lang: HighlightLang): GrammarModule {
  const mod = await loader();
  const regs = mod.default;
  const primary = regs[regs.length - 1];
  return {
    default: [...regs.slice(0, -1), { ...primary, name: lang, aliases: undefined }],
  };
}

const loadJson: () => GrammarModule = () => import('shiki/langs/json.mjs');
const loadHtml: () => GrammarModule = () => import('shiki/langs/html.mjs');
const loadCss: () => GrammarModule = () => import('shiki/langs/css.mjs');
const loadTsx: () => GrammarModule = () => import('shiki/langs/tsx.mjs');
const loadMarkdown: () => GrammarModule = () => import('shiki/langs/markdown.mjs');
const loadC: () => GrammarModule = () => import('shiki/langs/c.mjs');
const loadBash: () => GrammarModule = () => import('shiki/langs/bash.mjs');
const loadHcl: () => GrammarModule = () => import('shiki/langs/hcl.mjs');

/**
 * One loader per bundled grammar. Metro needs each `import()` to be a string
 * literal, so this cannot be generated from `HIGHLIGHT_LANGS`; the test pins
 * that the two lists match.
 */
export const LANGUAGE_LOADERS: Record<HighlightLang, () => GrammarModule> = {
  json: loadJson,
  jsonc: () => aliasGrammar(loadJson, 'jsonc'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  ini: () => aliasGrammar(loadBash, 'ini'),
  dotenv: () => aliasGrammar(loadBash, 'dotenv'),
  xml: () => aliasGrammar(loadHtml, 'xml'),
  diff: () => import('shiki/langs/diff.mjs'),
  html: loadHtml,
  css: loadCss,
  scss: () => aliasGrammar(loadCss, 'scss'),
  less: () => aliasGrammar(loadCss, 'less'),
  javascript: () => aliasGrammar(loadTsx, 'javascript'),
  typescript: () => aliasGrammar(loadTsx, 'typescript'),
  jsx: () => aliasGrammar(loadTsx, 'jsx'),
  tsx: loadTsx,
  vue: () => aliasGrammar(loadHtml, 'vue'),
  svelte: () => aliasGrammar(loadHtml, 'svelte'),
  astro: () => aliasGrammar(loadHtml, 'astro'),
  markdown: loadMarkdown,
  mdx: () => aliasGrammar(loadMarkdown, 'mdx'),
  python: () => import('shiki/langs/python.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  c: loadC,
  cpp: () => aliasGrammar(loadC, 'cpp'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  r: () => import('shiki/langs/r.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  elixir: () => import('shiki/langs/elixir.mjs'),
  bash: loadBash,
  powershell: () => import('shiki/langs/powershell.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
  nginx: () => import('shiki/langs/nginx.mjs'),
  makefile: () => import('shiki/langs/makefile.mjs'),
  hcl: loadHcl,
  terraform: () => aliasGrammar(loadHcl, 'terraform'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  prisma: () => import('shiki/langs/prisma.mjs'),
  proto: () => import('shiki/langs/proto.mjs'),
  mermaid: () => import('shiki/langs/mermaid.mjs'),
};

function isAndroidRuntime(): boolean {
  try {
    // Loaded lazily so pure unit tests (Bun) and standalone Hermes checks can
    // import this module without mocking `react-native`.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Platform } = require('react-native') as { Platform?: { OS?: string } };
    return Platform?.OS === 'android';
  } catch {
    return false;
  }
}

const IS_ANDROID = isAndroidRuntime();

/**
 * Code longer than this renders plain. Web clamps at 50,000 characters on
 * Oniguruma; the JavaScript engine on Hermes is slower and runs on the JS
 * thread, so the ceiling is lower (10,000 on Android, 20,000 on iOS).
 * `scripts/hermes-highlight-check/run.sh` prints the measured Hermes cost of a
 * block just under this ceiling.
 */
export const MAX_HIGHLIGHT_LENGTH = IS_ANDROID ? 10_000 : 20_000;

/** A single line longer than this is left unhighlighted (minified code). */
const MAX_LINE_LENGTH = 2_000;

/** Shiki's default per-line tokenize budget is 500 ms; a loaded phone crossed
 *  it and silently painted the line's rest base-coloured. MAX_LINE_LENGTH
 *  already bounds the work per line, so give the budget real headroom. */
const TOKENIZE_TIME_LIMIT_MS = 5_000;

const CACHE_MAX = 64;

interface HighlighterOptions {
  /**
   * Skip patterns the JavaScript engine cannot translate instead of throwing.
   * The app runs forgiving so one bad pattern degrades one scope, never the
   * block; the test runs strict so an untranslatable pattern fails loudly.
   */
  forgiving?: boolean;
}

let highlighter: HighlighterCore | null = null;
let highlighterPromise: Promise<HighlighterCore> | null = null;
let highlighterOptions: HighlighterOptions = { forgiving: true };
const loadedLangs = new Set<HighlightLang>();
const failedLangs = new Set<HighlightLang>();
const langPromises = new Map<HighlightLang, Promise<boolean>>();
const tokenCache = new Map<string, CodeLine[]>();

/** Create (once) the highlighter core with both themes and no grammars. */
export function ensureHighlighter(options?: HighlighterOptions): Promise<HighlighterCore> {
  if (highlighterPromise) return highlighterPromise;
  if (options) highlighterOptions = options;
  highlighterPromise = (async () => {
    // Before the engine compiles a single grammar: see match-all-groups.ts.
    installMatchAllGroupsFix();
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark] =
      await Promise.all([
        import('shiki/core'),
        import('shiki/engine/javascript'),
        import('shiki/themes/min-light.mjs') as Loaded<ThemeRegistration>,
        import('shiki/themes/min-dark.mjs') as Loaded<ThemeRegistration>,
      ]);
    const core = await createHighlighterCore({
      themes: [light.default, dark.default],
      langs: [],
      engine: createJavaScriptRegexEngine({
        target: 'ES2018',
        forgiving: highlighterOptions.forgiving ?? true,
      }),
    });
    highlighter = core;
    return core;
  })();
  highlighterPromise.catch(() => {
    // Let a later call retry instead of caching the rejection forever.
    highlighterPromise = null;
  });
  return highlighterPromise;
}

/**
 * Load the grammar for `language` (a raw fence hint). Resolves `true` when
 * tokens for it can be produced synchronously, `false` for a language that is
 * not bundled or whose grammar failed to load.
 */
export function ensureLanguage(language: string): Promise<boolean> {
  const lang = normalizeLanguage(language);
  if (PLAIN_LANGS.has(lang)) return Promise.resolve(true);
  if (!isHighlightLang(lang)) return Promise.resolve(false);
  const grammarLang = resolveGrammarLang(lang);
  if (failedLangs.has(grammarLang)) return Promise.resolve(false);
  if (loadedLangs.has(grammarLang) && highlighter) return Promise.resolve(true);
  const pending = langPromises.get(grammarLang);
  if (pending) return pending;

  const promise = ensureHighlighter()
    .then(async (core) => {
      const grammar = await LANGUAGE_LOADERS[grammarLang]();
      await core.loadLanguage(grammar.default);
      // Compile the grammar now, outside any real line's time budget: shiki
      // builds the Grammar object (compiling every pattern to a RegExp)
      // inside the first tokenize call, whose per-line 500 ms limit
      // (`tokenizeTimeLimit` in @shikijs/primitive) then pays for the compile.
      // A compile that crosses the limit leaves the rest of its line base
      // colour and the truncated run lands in the token cache — on a phone,
      // the first visible block. A one-character line absorbs both.
      core.codeToTokensBase('x', {
        lang: grammarLang,
        theme: codeThemeFor('light'),
        tokenizeMaxLineLength: MAX_LINE_LENGTH,
      });
      loadedLangs.add(grammarLang);
      return true;
    })
    .catch(() => {
      failedLangs.add(grammarLang);
      return false;
    })
    .finally(() => {
      langPromises.delete(grammarLang);
    });
  langPromises.set(grammarLang, promise);
  return promise;
}

/** Plain lines in the theme's base colour. */
export function plainTokens(code: string, scheme: CodeScheme): CodeLine[] {
  const color = CODE_THEME_FOREGROUND[scheme];
  return code.split('\n').map((line) => [{ content: line, color }]);
}

/**
 * Can `language` never be highlighted? True for plain ids, unbundled
 * languages, grammars that failed to load, and code over the length ceiling.
 * Such blocks render `plainTokens` without waiting for anything.
 */
export function isPlainOnly(code: string, language: string): boolean {
  const lang = normalizeLanguage(language);
  if (PLAIN_LANGS.has(lang)) return true;
  if (!isHighlightLang(lang) || failedLangs.has(resolveGrammarLang(lang))) return true;
  return code.length > MAX_HIGHLIGHT_LENGTH;
}

// `lang` and `scheme` never contain ':', and the code goes last, so the key is unambiguous.
function cacheKey(code: string, lang: string, scheme: CodeScheme) {
  return `${scheme}:${lang}:${code}`;
}

function readCache(key: string): CodeLine[] | undefined {
  const cached = tokenCache.get(key);
  if (cached) {
    // Refresh recency: Map iteration order is insertion order.
    tokenCache.delete(key);
    tokenCache.set(key, cached);
  }
  return cached;
}

function writeCache(key: string, lines: CodeLine[]) {
  tokenCache.set(key, lines);
  if (tokenCache.size > CACHE_MAX) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
}

/** Shiki tokens → merged `{ content, color }` runs. */
function toCodeLines(raw: ThemedToken[][], fallback: string): CodeLine[] {
  return raw.map((line) => {
    const merged: CodeLine = [];
    for (const token of line) {
      const color = token.color ?? fallback;
      const last = merged[merged.length - 1];
      if (last && last.color === color) last.content += token.content;
      else merged.push({ content: token.content, color });
    }
    return merged;
  });
}

/**
 * Tokens for `code` from the cache only — never tokenizes. `null` on a miss.
 * Plain-only input returns plain lines.
 */
export function peekTokens(code: string, language: string, scheme: CodeScheme): CodeLine[] | null {
  const lang = normalizeLanguage(language);
  if (isPlainOnly(code, lang)) return plainTokens(code, scheme);
  return readCache(cacheKey(code, resolveGrammarLang(lang as HighlightLang), scheme)) ?? null;
}

/**
 * Tokens for `code`, synchronously, from the cache or tokenized now.
 *
 * Returns `null` only while the grammar is still loading — call
 * `ensureLanguage` and retry. Plain-only input (see `isPlainOnly`) returns
 * plain lines at once. Results are memoized by (code, language, scheme).
 *
 * Tokenizing runs on the JS thread: ~1.2 s for 20,000 characters of
 * TypeScript on Hermes (M-series Mac; a phone is slower). UI code should use
 * `highlightToTokensAsync` for anything over `SYNC_HIGHLIGHT_LENGTH`.
 */
export function highlightToTokens(
  code: string,
  language: string,
  scheme: CodeScheme,
): CodeLine[] | null {
  const lang = normalizeLanguage(language);
  if (isPlainOnly(code, lang)) return plainTokens(code, scheme);
  const grammarLang = resolveGrammarLang(lang as HighlightLang);
  const key = cacheKey(code, grammarLang, scheme);
  const cached = readCache(key);
  if (cached) return cached;
  if (!highlighter || !loadedLangs.has(grammarLang)) return null;

  let lines: CodeLine[];
  try {
    const raw = highlighter.codeToTokensBase(code, {
      lang: grammarLang,
      theme: codeThemeFor(scheme),
      tokenizeMaxLineLength: MAX_LINE_LENGTH,
      // Shiki's 500 ms default per line leaves the rest of a slow line base-
      // coloured — a loaded phone or CI runner crossed it on cold cpp/php
      // grammars (the parity test's own comment). MAX_LINE_LENGTH already
      // bounds the work per line; give it real headroom instead.
      tokenizeTimeLimit: TOKENIZE_TIME_LIMIT_MS,
    });
    lines = toCodeLines(raw, CODE_THEME_FOREGROUND[scheme]);
  } catch {
    lines = plainTokens(code, scheme);
  }
  writeCache(key, lines);
  return lines;
}

/**
 * Code at or under this length may tokenize synchronously during render
 * (a few milliseconds on Hermes). Longer code goes through
 * `highlightToTokensAsync`, which never holds the JS thread for a whole block.
 * Android uses a smaller threshold and shorter async slices to avoid JS-thread
 * frame stalls while scrolling or streaming.
 */
export const SYNC_HIGHLIGHT_LENGTH = IS_ANDROID ? 300 : 2_000;

/** Longest stretch one async slice may hold the JS thread, in milliseconds. */
const SLICE_BUDGET_MS = IS_ANDROID ? 4 : 8;

/** Lines tokenized between budget checks. */
const LINES_PER_STEP = IS_ANDROID ? 4 : 8;

const yieldToEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const pendingAsync = new Map<string, Promise<CodeLine[]>>();

/**
 * Tokens for `code` without blocking: loads the grammar, then tokenizes in
 * slices of at most ~8 ms, carrying Shiki's grammar state across slices so the
 * result is identical to a single pass. Concurrent calls for the same input
 * share one run; the result lands in the same cache `highlightToTokens` reads.
 */
export function highlightToTokensAsync(
  code: string,
  language: string,
  scheme: CodeScheme,
): Promise<CodeLine[]> {
  const lang = normalizeLanguage(language);
  if (isPlainOnly(code, lang)) return Promise.resolve(plainTokens(code, scheme));
  const grammarLang = resolveGrammarLang(lang as HighlightLang);
  const key = cacheKey(code, grammarLang, scheme);
  const cached = readCache(key);
  if (cached) return Promise.resolve(cached);
  const inflight = pendingAsync.get(key);
  if (inflight) return inflight;

  const run = (async (): Promise<CodeLine[]> => {
    const ready = await ensureLanguage(grammarLang);
    const core = highlighter;
    if (!ready || !core || isPlainOnly(code, lang)) return plainTokens(code, scheme);

    const theme = codeThemeFor(scheme);
    const fallback = CODE_THEME_FOREGROUND[scheme];
    const source = code.split('\n');
    const lines: CodeLine[] = [];
    let state: GrammarState | undefined;
    let index = 0;
    try {
      while (index < source.length) {
        const sliceStart = Date.now();
        do {
          const end = Math.min(source.length, index + LINES_PER_STEP);
          const raw = core.codeToTokensBase(source.slice(index, end).join('\n'), {
            lang: grammarLang,
            theme,
            grammarState: state,
            tokenizeMaxLineLength: MAX_LINE_LENGTH,
            tokenizeTimeLimit: TOKENIZE_TIME_LIMIT_MS,
          });
          state = core.getLastGrammarState(raw);
          lines.push(...toCodeLines(raw, fallback));
          index = end;
        } while (index < source.length && Date.now() - sliceStart < SLICE_BUDGET_MS);
        if (index < source.length) await yieldToEventLoop();
      }
    } catch {
      return plainTokens(code, scheme);
    }
    writeCache(key, lines);
    return lines;
  })().finally(() => {
    pendingAsync.delete(key);
  });
  pendingAsync.set(key, run);
  return run;
}

/** Test-only access to module state. */
export const __testing = {
  HIGHLIGHT_LANGS,
  tokenCache,
  loadedLangs,
  failedLangs,
  getHighlighter: () => highlighter,
};
