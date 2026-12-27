/**
 * Text someone else chose, shown in the terminal: a server path, a version
 * message, a patch, a workspace name, git's own output. Each escape sequence
 * becomes one '?', so a reader sees that the text held one; an OSC sequence
 * ends at a line break, so it takes no line with it. Every other control
 * character but tab and newline, and the bidi overrides, become '?' too.
 * Nothing in the text can recolor the terminal, move the cursor, set the
 * window title, hide a line or reorder what the reader sees.
 * `token-denial.ts` `terminalSafe` is the one-line form (newlines too).
 */
export function terminalText(text: string): string {
  return text
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\n]*(?:\x07|\x1b\\))/g, '?')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '?');
}

/**
 * A name someone else chose, printed inside a line of the CLI's own output:
 * a file path, a branch. {@link terminalText}, and a tab or line break is '?'
 * too, so a name can start no line that reads like the command's own.
 */
export function terminalName(text: string): string {
  return terminalText(text).replace(/[\t\n]/g, '?');
}
