'use client';

import type React from 'react';

import { useTranslations } from '../i18n';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../primitives/hover-card';
import type { AppLink } from './app-links';

/** The `markdownAppLinks` key that names each kind in the card header. */
const KIND_KEY = {
  pullRequest: 'cardPullRequest',
  issue: 'cardIssue',
  commit: 'cardCommit',
  linearIssue: 'cardLinearIssue',
  githubUser: 'cardGithubUser',
  githubRepo: 'cardGithubRepo',
  slackMessage: 'slackMessage',
  slackConversation: 'slackConversation',
  figmaDesign: 'figmaDesign',
  figjamBoard: 'figjamBoard',
  figmaSlides: 'figmaSlides',
  notionPage: 'notionPage',
  googleDoc: 'googleDoc',
  googleSheet: 'googleSheet',
  googleSlides: 'googleSlides',
} as const satisfies Record<AppLink['kind'], string>;


/**
 * Hover or focus an app link in agent prose, see what it points at: the kind
 * and identifier, the GitHub repository and the full URL. Information only: the
 * link itself opens the page, and a card that closes on Tab cannot hold controls.
 *
 * Structure only, read from the URL (`appLink`). No live status: no host API
 * returns a pull request's state to the client.
 *
 * `children` is the link's own `<a>`. The trigger merges into it, so its
 * href, target, rel and click handler stay as they are. The card mounts only
 * while open, so server markup holds the anchor alone.
 */
export function AppLinkHoverCard({
  href,
  link,
  Mark,
  children,
}: {
  href: string;
  link: AppLink;
  Mark: React.ComponentType<{ className?: string }>;
  children: React.ReactElement;
}) {
  const t = useTranslations('markdownAppLinks');
  const identifier = link.number ? `#${link.number}` : link.name;
  const repo = link.owner && link.repo ? `${link.owner}/${link.repo}` : null;
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent side="bottom" align="start" sideOffset={6} animated={false} className="w-72 p-3 text-sm">
        <div className="flex min-w-0 items-center gap-1.5">
          <Mark className="text-muted-foreground size-4 shrink-0" />
          <span className="text-muted-foreground shrink-0">{t(KIND_KEY[link.kind])}</span>
          {identifier ? <span className="text-foreground min-w-0 truncate font-medium">{identifier}</span> : null}
        </div>
        {repo ? <p className="text-foreground mt-1 truncate">{repo}</p> : null}
        <p className="text-muted-foreground mt-1 truncate font-mono text-xs">{href}</p>
      </HoverCardContent>
    </HoverCard>
  );
}
