/**
 * The `@` menu's categories: what a bare `@` lists, and what `@files:`
 * narrows to.
 *
 * Two ways to mention, one menu:
 *  - Bare `@` lists the categories. Picking one types `@files:` into the
 *    editor, and the menu then lists only that category, filtered by what
 *    follows the colon.
 *  - `@` plus a word (`@billing`) searches every category at once.
 *
 * A category answers to its id, one of it (`@skill`), its name in the reader's
 * language and a few other words for it. `:` and `;` both narrow to it.
 *
 * The `+` button in the composer offers the same categories, so both entry
 * points land in the same scoped list.
 */

export type MentionCategoryId =
  | 'files'
  | 'drive'
  | 'skills'
  | 'sessions'
  | 'agents'
  | 'people'
  | 'artifacts'
  | 'apps'
  | 'goals'
  | 'review';

/** Render order for the category list and the `+` menu. */
export const MENTION_CATEGORY_ORDER: readonly MentionCategoryId[] = [
  'files',
  'drive',
  'skills',
  'artifacts',
  'apps',
  'goals',
  'review',
  'sessions',
  'agents',
  'people',
];

export interface MentionCategoryContext {
  /** Inside a space: People and Agents only. */
  space: boolean;
  /** The project's Drive is a source. */
  drive: boolean;
  /** A project to read Artifacts, Apps and People from. */
  project: boolean;
  /** The workspace has goals on. */
  goals?: boolean;
}

/** Which categories this composer can list. */
export function availableMentionCategories(ctx: MentionCategoryContext): MentionCategoryId[] {
  if (ctx.space) return ['agents', 'people'];
  return MENTION_CATEGORY_ORDER.filter((id) => {
    if (id === 'drive') return ctx.drive;
    if (id === 'goals') return ctx.project && !!ctx.goals;
    if (id === 'artifacts' || id === 'apps' || id === 'review' || id === 'people') return ctx.project;
    return true;
  });
}

/** Each category's own name: one of it, and its other spelling. Typed alone, it opens the category. */
const NAMES: Record<MentionCategoryId, readonly string[]> = {
  files: ['file'],
  drive: ['drives'],
  skills: ['skill'],
  sessions: ['session'],
  agents: ['agent'],
  people: ['person'],
  artifacts: ['artifact', 'artefact', 'artefacts'],
  apps: ['app'],
  goals: ['goal'],
  review: ['reviews'],
};

/** Other words for a category. They need the colon: `@chat` alone may be the start of a name. */
const OTHER_WORDS: Partial<Record<MentionCategoryId, readonly string[]>> = {
  sessions: ['chat', 'chats'],
  people: ['persons', 'member', 'members', 'user', 'users'],
  review: ['pr', 'prs', 'cr', 'crs', 'change', 'changes'],
};

type CategoryLabel = (id: MentionCategoryId) => string;

/** What a category is called: its id, its other spellings and its name in the reader's language. */
export function categoryNames(id: MentionCategoryId, label?: CategoryLabel): string[] {
  const shown = label?.(id).toLowerCase();
  return [id, ...NAMES[id], ...(shown ? [shown] : [])];
}

export interface MentionQuery {
  category: MentionCategoryId | null;
  /** What is searched for inside the category, or everywhere. */
  rest: string;
  /** The category's name was typed with no colon: an agent or a skill may have that name too. */
  word?: string;
}

/**
 * `files:read`, `file:read` and `file;read` -> `{ category: 'files', rest: 'read' }` when `files` is one of
 * `available`. `skills` alone opens that category. Anything else is a plain search (`category: null`).
 */
export function parseMentionQuery(query: string, available: readonly MentionCategoryId[], label?: CategoryLabel): MentionQuery {
  const cut = query.search(/[:;：；]/);
  const typed = (cut < 0 ? query : query.slice(0, cut)).trim().toLowerCase();
  if (!typed) return { category: null, rest: query };
  // A name wins over another category's other word for itself.
  const category =
    available.find((id) => categoryNames(id, label).includes(typed)) ??
    (cut < 0 ? undefined : available.find((id) => OTHER_WORDS[id]?.includes(typed)));
  if (!category) return { category: null, rest: query };
  return cut < 0 ? { category, rest: '', word: typed } : { category, rest: query.slice(cut + 1) };
}

/** The text a category pick types into the editor: `@files:`. */
export function categoryTrigger(id: MentionCategoryId): string {
  return `@${id}:`;
}
