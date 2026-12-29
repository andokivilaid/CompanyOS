import type { FileOverPageItem } from '../internal/stores/file-over-page-store';

/** What the person has open, for the agent only (the chat hides the block), so "make this shorter" needs no file name. */
export function openFileContext(target: FileOverPageItem['target']): string {
  // `<` is escaped: a name cannot end the block early.
  const fields = JSON.stringify(target.kind === 'file' ? { file: target.path } : { artifact: target.url }).replace(/</g, '\\u003c');
  return [
    '<kortix_system type="session-context" source="kortix-open-file">',
    'The person wrote this message while looking at this file or artifact from this chat.',
    fields,
    '</kortix_system>',
  ].join('\n');
}
