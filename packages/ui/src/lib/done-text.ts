/**
 * Finished rows in a list of steps: the check and a line through the words say
 * that they are done, so what is left stands out. A pointer on the row takes
 * the line away and gives the words full ink, to read them.
 */
export const DONE_ROW = 'group/done-row';

/** The words of a finished row inside `DONE_ROW`. The line fades: `transparent` keeps it in place. */
export const DONE_TEXT =
  'text-muted-foreground line-through decoration-current duration-fast transition-[color,text-decoration-color] ease-out motion-reduce:transition-none group-hover/done-row:text-foreground group-hover/done-row:decoration-transparent group-focus-within/done-row:text-foreground group-focus-within/done-row:decoration-transparent';
