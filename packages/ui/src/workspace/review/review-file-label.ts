import type { ApiReviewFile } from '@kortix/sdk';

/**
 * What a reviewed file is called on screen: the artifact's title, else its own
 * name. A page's entry (`index.html`) says nothing, so its folder names it.
 */
export function reviewFileLabel(file: Pick<ApiReviewFile, 'path' | 'title'>): string {
  if (file.title) return file.title;
  const parts = file.path.split('/');
  const name = parts.at(-1)!;
  return (/^index\.html?$/i.test(name) && parts.at(-2)) || name;
}
