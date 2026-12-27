/**
 * The line that tells a resumed agent which of its calls an approval message is
 * about. A held call can come from a program the session ran (a script that
 * runs the kortix CLI), and its decision can come hours later: without the time
 * and the arguments, the agent cannot match the message to anything it did.
 * The arguments are the redacted preview reviewers saw, never the held input.
 */
const MAX_ARGS = 1_000;

/** The request's time and its redacted arguments, as one line; '' when the row has neither. */
export function approvalRequestLine(call: { createdAt?: Date | null; resultSummary?: unknown }): string {
  const at = call.createdAt instanceof Date && !Number.isNaN(call.createdAt.getTime())
    ? ` at ${call.createdAt.toISOString().slice(0, 19).replace('T', ' ')} UTC`
    : '';
  const summary = typeof call.resultSummary === 'object' && call.resultSummary !== null
    ? (call.resultSummary as Record<string, unknown>)
    : {};
  const preview = summary.args_preview === undefined ? null : JSON.stringify(summary.args_preview);
  const shortened = summary.args_preview_complete === false || (preview !== null && preview.length > MAX_ARGS);
  const args = preview === null
    ? ''
    : ` Arguments${shortened ? ' (shortened)' : ''}: ${preview.length > MAX_ARGS ? `${preview.slice(0, MAX_ARGS)}…` : preview}`;
  if (!at && !args) return '';
  return `This session asked for it${at}, in a tool call or from a program it ran (such as a script that runs the kortix CLI).${args}`;
}
