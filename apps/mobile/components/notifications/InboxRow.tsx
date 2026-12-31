/**
 * InboxRow — one line of the Inbox: whose workspace, what happened, and on the
 * right the work it produced. One piece of work is its picture and opens the
 * viewer. Several are a stack with their number: a tap opens the row and lays
 * them out under it. Unread is the title's weight and ink, no dot.
 * Look: apps/mobile/design.md §15.
 */
import * as React from 'react';
import { Pressable, View } from 'react-native';
import type { Artifact, InboxNotification } from '@kortix/sdk';
import { useArtifacts } from '@kortix/sdk/react';
import type { InboxItem } from '@kortix/shared/notification-inbox';

import { artifactIcon } from '@/components/artifacts/kind-icons';
import { ArtifactThumbnail, type LibraryThumbnailVariant } from '@/components/artifacts/library-thumbnail';
import { Avatar } from '@/components/kortix/avatar';
import { CountBadge } from '@/components/kortix/count-badge';
import { Reveal } from '@/components/kortix/reveal';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import {
  ChatCircleSlashIcon,
  CheckCircleIcon,
  GitPullRequestIcon,
  QuestionIcon,
  ShareNetworkIcon,
  ShieldWarningIcon,
  WarningIcon,
  XCircleIcon,
  type AppIcon,
} from '@/lib/icons';
import { inboxRowLabel, inboxRowTitle } from '@/lib/notifications/inbox';
import type { PreviewSlots } from '@/lib/projects/app-preview';
import { shortRelative } from '@/lib/session/session-list';
import { cn } from '@/lib/utils/index';

const DONE = { icon: CheckCircleIcon, className: 'text-kortix-green' };
const ALERT = { icon: WarningIcon, className: 'text-kortix-red' };
const SHARED = { icon: ShareNetworkIcon, className: 'text-muted-foreground' };

/** The glyph names the kind by shape; the hue reports the state (web's `KIND_MARK`). */
const KIND_MARK: Partial<Record<InboxNotification['kind'], { icon: AppIcon; className: string }>> = {
  turn_done: DONE,
  turn_error: { icon: XCircleIcon, className: 'text-kortix-red' },
  question: { icon: QuestionIcon, className: 'text-kortix-yellow' },
  permission: { icon: ShieldWarningIcon, className: 'text-kortix-yellow' },
  review_waiting: { icon: GitPullRequestIcon, className: 'text-kortix-yellow' },
  shared: SHARED,
  automation_failed: ALERT,
  automation_recovered: DONE,
  capture_device_down: ALERT,
  capture_device_recovered: DONE,
  channel_failed: { icon: ChatCircleSlashIcon, className: 'text-kortix-red' },
  channel_recovered: DONE,
};

/** What a thumbnail needs from the page: which are on screen, and whose turn it is to load. */
export interface InboxPreviews {
  failed: ReadonlySet<string>;
  slots: PreviewSlots;
  onFail: (key: string) => void;
}

export interface InboxRowProps {
  item: InboxItem<InboxNotification>;
  now: number;
  /** The row is on screen and the page in front: it reads its work and may load previews. */
  live: boolean;
  open: boolean;
  previews: InboxPreviews;
  onOpen: (item: InboxItem<InboxNotification>) => void;
  onToggle: (key: string) => void;
  onOpenOutcome: (item: InboxItem<InboxNotification>, outcome: Artifact) => void;
}

/** The picture's box in the row: 16:9. */
const SLOT = { width: 80, height: 45 };
/** Tiles an opened row draws at first: each loads a page. */
const FIRST_TILES = 6;
const SLOT_HIT = { top: 10, bottom: 10, left: 6, right: 6 };
const SHEET = 'absolute rounded-lg border border-border bg-background';

export const InboxRow = React.memo(function InboxRow({ item, now, live, open, previews, onOpen, onToggle, onOpenOutcome }: InboxRowProps) {
  const row = item.lead;
  const mark = KIND_MARK[row.kind] ?? SHARED;
  // Read once the row has been on screen; no poll, and leaving the screen keeps the answer.
  const [seen, setSeen] = React.useState(live);
  if (live && !seen) setSeen(true);
  const made = useArtifacts(seen && row.session_id ? row.project_id : null, { session_id: row.session_id ?? '' }, { live: false });
  const outcomes = made.data ?? [];
  const [first] = outcomes;
  const several = outcomes.length > 1;
  const spread = open && several;
  const [all, setAll] = React.useState(false);
  const shown = all ? outcomes : outcomes.slice(0, FIRST_TILES);

  const picture = (outcome: Artifact, variant: LibraryThumbnailVariant) => (
    <ArtifactThumbnail artifact={outcome} icon={artifactIcon(outcome)} live={live} variant={variant} {...previews} />
  );

  return (
    <View className="px-4">
      <View className="flex-row items-center gap-3">
        <Pressable
          testID="inbox-row"
          onPress={() => onOpen(item)}
          accessibilityRole="button"
          accessibilityLabel={inboxRowLabel(row, now, item.unread)}
          accessibilityHint={row.session_id ? 'Opens the session' : 'Opens the workspace'}
          className="min-w-0 flex-1 flex-row gap-3 py-3 active:opacity-70">
          <Avatar chalk size={36} fallbackText={row.project_name ?? row.title} />
          <View className="min-w-0 flex-1">
            <Text
              numberOfLines={2}
              className={cn('text-[17px] leading-[22px]', item.unread ? 'font-roobert-medium text-foreground' : 'text-muted-foreground')}>
              {inboxRowTitle(row)}
            </Text>
            {row.body ? (
              <Text variant="muted" numberOfLines={1} className="mt-0.5">
                {row.body}
              </Text>
            ) : null}
            <View className="mt-1 flex-row items-center gap-1.5">
              {row.project_name ? (
                <Text numberOfLines={1} className="shrink text-[13px] leading-[18px] text-foreground">
                  {row.project_name}
                </Text>
              ) : null}
              <Icon as={mark.icon} weight="fill" size={14} className={mark.className} />
              <Text className="text-[13px] leading-[18px] text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                {shortRelative(Date.parse(row.created_at), now)}
              </Text>
            </View>
          </View>
        </Pressable>
        {first && !several ? (
          <Pressable
            testID="inbox-outcome"
            onPress={() => onOpenOutcome(item, first)}
            accessibilityRole="button"
            accessibilityLabel={first.title}
            accessibilityHint="Opens the file"
            hitSlop={SLOT_HIT}
            style={SLOT}
            className="active:opacity-70">
            {picture(first, 'inbox')}
          </Pressable>
        ) : null}
        {first && several ? (
          <Pressable
            testID="inbox-outcomes"
            onPress={() => onToggle(item.key)}
            accessibilityRole="button"
            accessibilityLabel={`${outcomes.length} files`}
            accessibilityState={{ expanded: open }}
            hitSlop={SLOT_HIT}
            style={SLOT}
            className="justify-center active:opacity-70">
            {open ? (
              <Text variant="muted" className="text-right" numberOfLines={1} maxFontSizeMultiplier={1.2}>
                Show less
              </Text>
            ) : (
              <>
                <View className={SHEET} style={{ left: 10, right: 10, top: -7, height: SLOT.height }} />
                <View className={SHEET} style={{ left: 5, right: 5, top: -3.5, height: SLOT.height }} />
                {picture(first, 'inbox')}
                <View className="absolute bottom-1 right-1 rounded-[5px] bg-background" pointerEvents="none">
                  <CountBadge count={outcomes.length} />
                </View>
              </>
            )}
          </Pressable>
        ) : null}
      </View>
      <Reveal open={spread}>
        <View testID="inbox-spread" className="flex-row flex-wrap pb-3 pt-1" style={{ marginHorizontal: -6 }}>
          {shown.map((outcome) => (
            <Pressable
              key={outcome.artifact_id}
              testID="inbox-tile"
              onPress={() => onOpenOutcome(item, outcome)}
              accessibilityRole="button"
              accessibilityLabel={outcome.title}
              accessibilityHint="Opens the file"
              style={{ width: '50%', paddingHorizontal: 6, paddingBottom: 12 }}
              className="active:opacity-70">
              {picture(outcome, 'inbox-tile')}
              <View className="mt-1.5 flex-row items-center gap-1.5">
                <Icon as={artifactIcon(outcome)} size={14} className="text-muted-foreground" />
                <Text numberOfLines={1} className="shrink text-[13px] leading-[18px] text-muted-foreground">
                  {outcome.title}
                </Text>
              </View>
            </Pressable>
          ))}
          {shown.length < outcomes.length ? (
            <Button variant="ghost" className="w-full" onPress={() => setAll(true)}>
              <Text>{`Show all ${outcomes.length}`}</Text>
            </Button>
          ) : null}
        </View>
      </Reveal>
    </View>
  );
});
