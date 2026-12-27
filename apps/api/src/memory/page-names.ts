import { MY_KORTIX_MEMORY_LIMITS, MY_KORTIX_MEMORY_NAME_RE } from '@kortix/api-contract';
import { slugOf, type ParsedPage } from './files';
import { MemoryError } from './layers';

/** 400 for a name that is not a slug: never a path, never an option. */
export function assertMemoryName(name: string): void {
  if (name.length > MY_KORTIX_MEMORY_LIMITS.name_chars || !MY_KORTIX_MEMORY_NAME_RE.test(name)) {
    throw new MemoryError(400, 'invalid_input', 'name: a lower-case slug of letters, digits and single dashes, at most 64 characters.');
  }
}

export const pageString = (page: ParsedPage, key: string) => {
  const value = page.split.data[key];
  return typeof value === 'string' ? value.trim() : '';
};

/** The page's name: front-matter `name` when it is a slug, else its file name as a slug. */
export function nameOf(page: ParsedPage, rel: string): string {
  const declared = pageString(page, 'name');
  if (MY_KORTIX_MEMORY_NAME_RE.test(declared) && declared.length <= MY_KORTIX_MEMORY_LIMITS.name_chars) return declared;
  return slugOf(rel.slice(rel.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '')).slice(0, MY_KORTIX_MEMORY_LIMITS.name_chars).replace(/-+$/, '');
}

/** A name as a title: dashes as spaces, the first letter upper-case. */
export const titleOfName = (name: string) => {
  const words = name.replace(/-+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};
