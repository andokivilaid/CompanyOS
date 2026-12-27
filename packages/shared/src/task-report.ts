/**
 * What a finished Bot task reported back: the files its report names and the
 * line a notification shows. One parser for the API, which stores a task's
 * outputs when its turn settles (`agent_chat_runs.outputs`), and for the web,
 * which draws the files of a report in the Bot chat. Pure.
 */

/** A file a task's report names: its `/drives/…` path and its kind (the lower-case extension). */
export interface TaskReportOutput {
  path: string;
  kind: string;
}

/** File kinds a person opens first: a page or a document before its screenshots. */
const FILE_RANK: Readonly<Record<string, number>> = { html: 0, htm: 0, pdf: 1, md: 2, docx: 2, csv: 3, xlsx: 3, pptx: 3 };

const kindOf = (path: string): string => path.split('.').pop()!.toLowerCase();

/** A run of characters a path may hold: everything but whitespace, quotes, brackets, `,` and `;`. */
const PATH_RUN = /[^\s`'"()<>\]\[,;]+/g;
const EXT_CHAR = /^[A-Za-z0-9]$/;

/**
 * The `/drives/…` file path in one run: from its first `/drives/` to the last
 * `.` followed by 1 to 5 letters or digits and then no word character. The
 * same answer as `/\/drives\/[^…]+\.[A-Za-z0-9]{1,5}\b/` on the run, in linear
 * time: that regex backtracks once per `/drives/` on a run with no extension
 * (CodeQL js/polynomial-redos), and a report is text an agent writes.
 */
function drivePathIn(run: string): string | null {
  const start = run.indexOf('/drives/');
  if (start < 0) return null;
  for (let dot = run.lastIndexOf('.'); dot > start + '/drives/'.length; dot = run.lastIndexOf('.', dot - 1)) {
    let end = dot + 1;
    while (end < run.length && end - dot <= 6 && EXT_CHAR.test(run[end]!)) end += 1;
    const extLength = end - dot - 1;
    // The scan stops at 6, so a 1–5 long extension ends at a non-alphanumeric character or the run's end; `_` is the one word character left.
    if (extLength >= 1 && extLength <= 5 && run[end] !== '_') return run.slice(start, end);
  }
  return null;
}

/** `/drives/…` file paths in a report, each once, a page or document first. */
export function reportFiles(text: string): string[] {
  const found = new Set<string>();
  for (const [run] of text.matchAll(PATH_RUN)) {
    const path = drivePathIn(run);
    if (path) found.add(path);
  }
  const rank = (path: string) => FILE_RANK[kindOf(path)] ?? 9;
  return [...found].sort((a, b) => rank(a) - rank(b));
}

/** The most outputs one report keeps. */
export const TASK_REPORT_OUTPUTS_MAX = 20;

/** The files of a report with their kinds, in {@link reportFiles} order, at most {@link TASK_REPORT_OUTPUTS_MAX}. */
export function reportOutputs(text: string): TaskReportOutput[] {
  return reportFiles(text)
    .slice(0, TASK_REPORT_OUTPUTS_MAX)
    .map((path) => ({ path, kind: kindOf(path) }));
}

/** The longest notification line. */
export const REPORT_HEADLINE_MAX = 140;

/**
 * The first line of a report a person reads in a notification: the first
 * line with words, without Markdown heading, list, quote or emphasis marks,
 * whitespace collapsed, at most `max` characters. `''` for an empty report.
 */
export function reportHeadline(text: string | null | undefined, max = REPORT_HEADLINE_MAX): string {
  for (const raw of (text ?? '').split('\n')) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
      .replace(/(\*\*|__|`)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
  }
  return '';
}
