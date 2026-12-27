import { cn } from '../../internal/lib/utils';
import { Skeleton } from '../../primitives/skeleton';

/** The chat column of `bot-conversation.tsx` (`COLUMN`), kept here so a loading boundary imports no chat code. */
const COLUMN = 'mx-auto w-full max-w-3xl min-w-0 px-4 @xl/botchat:px-7';
const BAR = 'py-0 motion-reduce:animate-none';

/** The person's bubble, at the end edge. */
function Mine({ width, tall = false }: { width: string; tall?: boolean }) {
  return <Skeleton className={cn(BAR, 'max-w-[80%] self-end rounded-2xl', tall ? 'h-16' : 'h-9', width)} />; // audit:allow the chat bubble's own radius
}

/** The Agent's answer, at the start edge: its lines, an outcome card when it made one, then its actions. */
function Theirs({ lines, card = false }: { lines: string[]; card?: boolean }) {
  return (
    <div className="flex w-full max-w-[80%] flex-col gap-3 self-start py-1">
      <div className="flex flex-col gap-2">
        {lines.map((line) => (
          <Skeleton key={line} className={cn(BAR, 'h-3.5 max-w-full rounded-md', line)} />
        ))}
      </div>
      {card ? (
        <div className="flex w-72 max-w-full flex-col gap-2">
          <Skeleton className={cn(BAR, 'aspect-[16/9] w-full rounded-xl')} />
          <Skeleton className={cn(BAR, 'h-3 w-40 rounded-md')} />
        </div>
      ) : null}
      <div className="flex gap-2">
        <Skeleton className={cn(BAR, 'size-4 rounded-md')} />
        <Skeleton className={cn(BAR, 'size-4 rounded-md')} />
      </div>
    </div>
  );
}

/**
 * The Agent chat while it loads, in the loaded chat's frame: the day line and
 * the messages from the top of the chat column and the composer's pill at the
 * bottom. The model control sits inside that pill, so it has no bar of its own. Messages past the fold are cut, as a long
 * chat is.
 */
export function BotChatSkeleton() {
  return (
    <div aria-busy className="@container/botchat relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div aria-hidden className={cn(COLUMN, 'flex min-h-0 flex-1 flex-col gap-4 overflow-hidden pt-14 *:shrink-0')}>
        <Skeleton className={cn(BAR, 'h-3 w-24 self-center rounded-md')} />
        <Mine width="w-64" />
        <Theirs lines={['w-full', 'w-11/12', 'w-3/5']} />
        <Mine width="w-80" tall />
        <Theirs lines={['w-10/12', 'w-full', 'w-9/12', 'w-2/5']} card />
        <Mine width="w-44" />
        <Theirs lines={['w-8/12', 'w-1/2']} />
      </div>
      <div aria-hidden className={cn(COLUMN, 'shrink-0 pt-4 pb-4')}>
        <Skeleton className={cn(BAR, 'h-11 w-full rounded-full')} />
      </div>
    </div>
  );
}

/** The Bot header's row: the session bar's height and rule, on the desktop title bar's row. */
export const BOT_BAR = 'kx-titlebar-row kx-capability-titlebar flex h-11 shrink-0 items-center border-b border-border';

/**
 * A Bot page before its Bot loads: an empty bar of the header's height, then
 * the chat's skeleton, on the lines every later loading stage draws it.
 */
export function BotLoadingShell() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={cn(BOT_BAR, 'px-2')} />
      <BotChatSkeleton />
    </div>
  );
}
