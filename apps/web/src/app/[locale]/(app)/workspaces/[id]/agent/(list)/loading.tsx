import { BotsHomeSkeleton } from '@kortix/ui/workspace/bots/bots-home-skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/agent, the Agents page. It
 * paints the page's own frame (title, toolbar row, card grid) on click, and
 * gives Next.js a cacheable prefetch target under the dynamic `[id]` layout.
 * It sits in the `(list)` group: an Agent's chat (`bot/[botId]`) keeps its own
 * loading shell (`BotLoadingShell`) and never paints the card grid.
 */
export default function ProjectBotsLoading() {
  return (
    <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
      <BotsHomeSkeleton />
    </div>
  );
}
