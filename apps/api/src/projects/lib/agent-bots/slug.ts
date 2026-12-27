/**
 * The agent slug of a new Bot, from the name a person typed. Pure.
 *
 * The slug is the agent's key in kortix.yaml (`agents.<slug>`) and the Bot's
 * id, so it must satisfy the manifest's `SLUG_RE`. Bots use the narrower
 * `[a-z0-9-]`: lowercase letters, digits and single dashes. A slug already in
 * the roster gets `-2`, `-3`, … (the first free one).
 */
import { SLUG_RE, slugifySlug } from '@kortix/manifest-schema';
import { LEGACY_MY_KORTIX_AGENT_NAME, MY_KORTIX_AGENT_NAME } from '@kortix/shared';

/** The longest slug `SLUG_RE` accepts. */
const SLUG_MAX = 128;
/** The slug of a name with no letter or digit. */
const FALLBACK_SLUG = 'bot';
/** Names no Bot may take: the platform's own agents and the "project default" sentinel. */
const RESERVED = new Set<string>([MY_KORTIX_AGENT_NAME, LEGACY_MY_KORTIX_AGENT_NAME, 'default']);

/** `name` as `[a-z0-9-]`, at most `max` characters, no leading, trailing or double dash. */
function baseSlug(name: string, max: number): string {
  const slug = slugifySlug(name, FALLBACK_SLUG)
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .slice(0, max)
    .replace(/^-+|-+$/g, '');
  return slug || FALLBACK_SLUG;
}

/**
 * The first free slug for `name`: the base slug, else the base slug with
 * `-2`, `-3`, … `taken` holds every agent key of the roster (lowercase).
 */
export function botSlugFor(name: string, taken: ReadonlySet<string>): string {
  const isFree = (slug: string) => SLUG_RE.test(slug) && !taken.has(slug) && !RESERVED.has(slug);
  const plain = baseSlug(name, SLUG_MAX);
  if (isFree(plain)) return plain;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${baseSlug(name, SLUG_MAX - suffix.length)}${suffix}`;
    if (isFree(candidate)) return candidate;
  }
}
