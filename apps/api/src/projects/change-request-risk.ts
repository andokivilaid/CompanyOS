// How risky a change request is, and whether it can merge right now.
//
// Risk answers "how bad is it if this change is wrong". It is a pure function
// of what the merge would land: the governed manifest sections it changes, the
// agent grants before and after, the secrets its commits add, and the files it
// touches. `low` is an allow-list: every changed file must be a document, data
// table or image outside the folders that steer an agent or run code. A file the
// rules do not recognise is `medium`. Text an agent writes about its change
// (title, description) is never an input.

import type { AgentGrant } from '@kortix/db';

export type ChangeRiskLevel = 'low' | 'medium' | 'high';

/** Why a change is rated above `low`. The client turns each code into one sentence. */
export type ChangeRiskReasonCode =
  | 'governed_manifest'
  | 'grant_change'
  | 'secret_found'
  | 'scan_incomplete'
  | 'steers_agent'
  | 'runs_code'
  | 'config'
  | 'special_file'
  | 'deletes_files'
  | 'large'
  | 'unknown_type';

export interface ChangeRiskReason {
  code: ChangeRiskReasonCode;
  /** How many files carry the reason (0 when it is not about files). */
  count: number;
  /** Up to three of them, for the pane. */
  paths: string[];
}

/** Why a change cannot merge right now. */
export type ChangeBlockedCode = 'conflict' | 'nothing_to_merge';

/** What is stored in `change_requests.metadata.risk`. */
export interface StoredChangeRisk {
  level: ChangeRiskLevel;
  reasons: ChangeRiskReason[];
  files_changed: number;
  lines_changed: number;
  /** True when the change merges cleanly onto its base now. */
  ready: boolean;
  blocked: { code: ChangeBlockedCode; count: number } | null;
  head_sha: string;
  base_sha: string;
  /** The kinds of file the change leaves (`changeFileKinds`), for Review's Output filter. */
  file_kinds: ChangeFileKind[];
  rules_version: number;
  computed_at: string;
}

/** A kind of file a change leaves, as Review's Output filter names it. */
export type ChangeFileKind =
  | 'pdf'
  | 'doc'
  | 'sheet'
  | 'slides'
  | 'web'
  | 'image'
  | 'video'
  | 'code'
  | 'config'
  | 'other';

const FILE_KIND_ORDER: ChangeFileKind[] = ['pdf', 'doc', 'sheet', 'slides', 'web', 'image', 'video', 'code', 'config', 'other'];

const FILE_KIND_BY_EXT: Record<string, ChangeFileKind> = {
  pdf: 'pdf',
  doc: 'doc', docx: 'doc', md: 'doc', mdx: 'doc', txt: 'doc', rtf: 'doc', odt: 'doc',
  csv: 'sheet', tsv: 'sheet', xls: 'sheet', xlsx: 'sheet', ods: 'sheet',
  ppt: 'slides', pptx: 'slides', key: 'slides', odp: 'slides',
  html: 'web', htm: 'web',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', svg: 'image', webp: 'image', avif: 'image',
  mp4: 'video', mov: 'video', webm: 'video', m4v: 'video',
  json: 'config', yaml: 'config', yml: 'config', toml: 'config', ini: 'config', env: 'config', lock: 'config',
  ts: 'code', tsx: 'code', js: 'code', jsx: 'code', mjs: 'code', cjs: 'code', py: 'code', go: 'code', rs: 'code',
  rb: 'code', java: 'code', kt: 'code', swift: 'code', c: 'code', h: 'code', cpp: 'code', cs: 'code', php: 'code',
  sh: 'code', sql: 'code', css: 'code', scss: 'code', vue: 'code', svelte: 'code', wgsl: 'code',
};

/** The kinds of file a change leaves (deleted files excluded), each once, in a fixed order. */
export function changeFileKinds(files: Pick<RiskFileChange, 'path' | 'status'>[]): ChangeFileKind[] {
  const found = new Set<ChangeFileKind>();
  for (const f of files) {
    if (f.status === 'D') continue;
    const name = f.path.split('/').pop() ?? '';
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    found.add(FILE_KIND_BY_EXT[ext] ?? 'other');
  }
  return FILE_KIND_ORDER.filter((k) => found.has(k));
}

/** Bump when the rules change: every stored value is computed again. */
export const RISK_RULES_VERSION = 4;

/** A change above either bound is `large`. First values, not measured. */
export const RISK_MAX_LINES = 300;
export const RISK_MAX_FILES = 20;

const HIGH_CODES: ReadonlySet<ChangeRiskReasonCode> = new Set([
  'governed_manifest',
  'grant_change',
  'secret_found',
  'scan_incomplete',
]);

/**
 * Documents, data tables, decks and raster images. Not `.mdx`, `.json`, `.yaml`,
 * `.html` or `.svg`: those run or configure. Not the macro-capable office types
 * (`.docm`, `.xlsm`, `.pptm`): they carry code. Version 2 added the office and
 * open-document types.
 */
const CONTENT_EXTENSIONS = new Set([
  'md', 'markdown', 'txt', 'csv', 'tsv',
  'png', 'jpg', 'jpeg', 'webp', 'gif',
  'pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp',
]);

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'php', 'cs', 'c', 'cc', 'cpp',
  'h', 'sh', 'bash', 'zsh', 'ps1', 'sql', 'html', 'htm', 'css', 'scss', 'vue', 'svelte', 'mdx', 'svg', 'wasm', 'lock',
]);

const CONFIG_EXTENSIONS = new Set(['json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'env', 'xml', 'conf']);

/** Folders whose files an agent reads as instructions. */
const STEERING_DIRS = ['agents/', 'skills/', 'memory/', 'prompts/'];
/** Folders whose files run. */
const RUNNING_DIRS = ['workflows/', 'tools/', 'extensions/', 'scripts/'];

const RUNNING_NAMES = new Set(['dockerfile', 'makefile', 'procfile', 'package.json', 'justfile']);

export interface RiskFileChange {
  path: string;
  /** `A`, `D`, `M` or `T`. */
  status: string;
  oldMode: string;
  newMode: string;
}

export interface RiskInput {
  /** Manifest permissions the merge needs (`classifyMerge.required`). */
  required: readonly string[];
  grantsBefore: ReadonlyMap<string, AgentGrant>;
  grantsAfter: ReadonlyMap<string, AgentGrant>;
  secretFindings: number;
  secretsUnscanned: boolean;
  /** The project's manifest file name, `kortix.yaml` by default. */
  manifestPath: string;
  files: readonly RiskFileChange[];
  linesChanged: number;
}

/** File names every agent reads as instructions, wherever they sit. */
const STEERING_NAMES = new Set(['agents.md', 'claude.md']);

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
}

function grantsDiffer(before: ReadonlyMap<string, AgentGrant>, after: ReadonlyMap<string, AgentGrant>): boolean {
  if (before.size !== after.size) return true;
  for (const [name, grant] of after) {
    const prior = before.get(name);
    if (!prior || JSON.stringify(prior) !== JSON.stringify(grant)) return true;
  }
  return false;
}

/** The one reason a single file carries, or null when it is plain content. */
export function fileRiskReason(change: RiskFileChange, manifestPath: string): ChangeRiskReasonCode | null {
  const path = change.path;
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  const manifest = manifestPath.toLowerCase();
  if (lower === manifest || name === manifest.slice(manifest.lastIndexOf('/') + 1)) return 'config';
  // A link, a submodule or a runnable file is never plain content, on either side.
  const special = (mode: string) => mode !== '100644' && mode !== '000000';
  if (special(change.oldMode) || special(change.newMode)) return 'special_file';
  if (STEERING_DIRS.some((dir) => lower.startsWith(dir) || lower.includes(`/${dir}`))) return 'steers_agent';
  // The workspace's agent instructions (AGENTS.md, CLAUDE.md) steer every session that reads them.
  if (STEERING_NAMES.has(name)) return 'steers_agent';
  if (RUNNING_DIRS.some((dir) => lower.startsWith(dir) || lower.includes(`/${dir}`))) return 'runs_code';
  if (lower.split('/').some((segment) => segment.startsWith('.'))) return 'runs_code';
  if (RUNNING_NAMES.has(name)) return 'runs_code';
  const ext = extensionOf(lower);
  if (CODE_EXTENSIONS.has(ext)) return 'runs_code';
  if (CONFIG_EXTENSIONS.has(ext)) return 'config';
  if (CONTENT_EXTENSIONS.has(ext)) return change.status === 'D' ? 'deletes_files' : null;
  return 'unknown_type';
}

/** Rate a change. Pure: the same input always gives the same answer. */
export function rateChangeRisk(input: RiskInput): { level: ChangeRiskLevel; reasons: ChangeRiskReason[] } {
  const byCode = new Map<ChangeRiskReasonCode, ChangeRiskReason>();
  const add = (code: ChangeRiskReasonCode, path?: string) => {
    const reason = byCode.get(code) ?? { code, count: 0, paths: [] };
    if (path !== undefined) {
      reason.count += 1;
      if (reason.paths.length < 3) reason.paths.push(path);
    }
    byCode.set(code, reason);
  };

  if (input.required.length > 0) add('governed_manifest');
  if (grantsDiffer(input.grantsBefore, input.grantsAfter)) add('grant_change');
  if (input.secretFindings > 0) add('secret_found');
  if (input.secretsUnscanned) add('scan_incomplete');

  for (const change of input.files) {
    const code = fileRiskReason(change, input.manifestPath);
    if (code) add(code, change.path);
    // A deleted file of any type is a deletion too.
    if (change.status === 'D' && code !== 'deletes_files') add('deletes_files', change.path);
  }
  if (input.linesChanged > RISK_MAX_LINES || input.files.length > RISK_MAX_FILES) add('large');

  const reasons = [...byCode.values()].sort(
    (a, b) => Number(HIGH_CODES.has(b.code)) - Number(HIGH_CODES.has(a.code)),
  );
  const level: ChangeRiskLevel = reasons.some((r) => HIGH_CODES.has(r.code))
    ? 'high'
    : reasons.length > 0
      ? 'medium'
      : 'low';
  return { level, reasons };
}

/** The stored value when it still describes this head under the current rules; null when it must be computed again. */
export function storedRiskOf(metadata: unknown, headSha: string | null): StoredChangeRisk | null {
  const risk = (metadata as { risk?: StoredChangeRisk } | null)?.risk;
  if (!risk || typeof risk !== 'object' || typeof risk.level !== 'string') return null;
  if (risk.rules_version !== RISK_RULES_VERSION) return null;
  if (headSha && risk.head_sha !== headSha) return null;
  return risk;
}
