'use client';

import { appendDriveRefs, keptDriveRefs } from '../../internal/lib/project-preamble';
import { triggerHref } from '../../internal/lib/capability-tab-routes';
import { useTriggersPageOpen } from '../../internal/layout/project-settings-nav';
import { MessageSenderAbove } from '../participants/session-participants';
import { MessageAuthorLabel } from './message-author-label';
import { MESSAGE_TEXT_CLASS } from './message-row';
import { TranscriptRowsContext } from '../thread/transcript-rows';
import {
  isSessionAttachmentRef,
  type SessionLogBlock,
  type SessionLogMessage,
  type SessionMessageAuthor,
} from '@kortix/sdk';

/** Moved from session-chat.tsx (`UserMessageRow`) so the turn module owns the
 *  user-message card. Full-width card, no reference chips. */

import { useTranslations } from '../../i18n';
import {
  channelPromptTail,
  isChannelFileLabel,
  expandPastedContent,
  neutralizePastedTags,
  sanitizePromptUploadFilename,
  serializePromptWithPastes,
  splitPastedContent,
  utf8Bytes,
  type PastedContent,
} from '@kortix/shared';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import {
  AlarmIcon,
  LightningIcon,
  PhoneIcon,
} from '@phosphor-icons/react';

import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { detectCommandFromText } from '../thread/detect-command';
import { cn } from '../../lib/utils';
import { getFilename } from '../../internal/lib/utils/file-utils';
import { stripKortixSystemTags } from '../../internal/lib/utils/kortix-system-tags';
import { useFilePreview } from '../../internal/stores/file-preview-store';
import { openTabAndNavigate } from '../../internal/stores/tab-store';
import { useUiShallowNavigate } from '../../providers/ui-provider';
import type { Command } from '../../internal/session-types';
import {
  AttachmentRemoveButton,
  AttachmentTile,
  isPreviewableImage,
  pastedTextName,
} from '../composer/attachment-tile';
import { MentionChip } from '../thread/mention-chip';
import {
  type SentAttachment,
} from '../composer/sent-attachment-previews';
import type { AttachedFile } from '../composer/types';
import { uploadedFileRefXml } from '../composer/uploaded-file-refs';
import {
  buildMentionSegments,
  type MentionSourceRef,
} from '../thread/mention-segments';
import { parseChannelMessage, slackConversationName, type ChannelMessageInfo } from './channel-message';
import { SourceCard, SourcePill } from './source-pill';
import { parseVoiceTurn, type VoiceTurnInfo } from './voice-turn';
import { ApprovalNoticeRow } from './approval-notice-row';
import { PeerMessageRow } from './peer-message-row';
import { NoticeBatchGroup } from './notice-batch-group';
import { parseNoticeBatch } from './subagent-notice';
import { parseApprovalNotice, parsePeerMessagePrompt } from '@kortix/shared';
import { useChannelBindings } from '../../internal/hooks/use-channel-bindings';
import { useSessionIds } from '../../providers/session-ids';
import { CHANNEL_BRAND_COLOR, ChannelBrandMark, channelPlatformLabel } from './channel-brand';
import {
  parseAgentMentionReferences,
  parseFileMentionReferences,
  parseFileReferences,
  parseProjectReferences,
  parseReplyContexts,
  parseSessionReferences,
  parseSystemNotifications,
  parseReminderPrompt,
  type ReminderPromptInfo,
  parseTriggerEvent,
  type TriggerEventInfo,
  QUOTE_MARKER_RE,
  quoteMarker,
  splitAtQuoteMarkers,
  stripReplyContexts,
  stripSystemPtyText,
  SystemNotificationCard,
} from '../thread/message-parsing';

import { useProjectSessionHref } from '../../internal/lib/navigation/session-href';
import { TranscriptPlanContext } from '../thread/plan-surface';
import { PlanCard, useHasPlan } from './plan-card';

import {
  AttachmentImage,
  BUBBLE_SURFACE,
  BUBBLE_TEXT,
  isImageAttachment,
  useAttachmentMedia,
  keyMentionSegments,
  MessageAttachments,
  pastedAttachment,
  QuotedMessageBody,
  UserMessageActions,
  type AttachmentUploadStatus,
  type NormalizedAttachment,
  type QuotedBodyPiece,
} from './user-message-bubble';

export {
  ATTACHMENT_TILE_CAP,
  planAttachmentGrid,
  type AttachmentGridPlan,
  type AttachmentUploadStatus,
  type NormalizedAttachment,
  type QuotedBodyPiece,
  BUBBLE_SURFACE,
  BUBBLE_TEXT,
  MessageAttachments,
  pastedAttachment,
  QuotedMessageBody,
  UserMessageActions,
} from './user-message-bubble';


// Channel brand colors + marks live in ./channel-brand.tsx, shared with the
// outgoing reply card the bash tool renders for `teams send` & co.

/**
 * Stable content-derived React keys for immutable parsed lists whose items
 * carry no id. Duplicate content gets an occurrence suffix so keys stay
 * unique; the lists never reorder (they are pure derivations of one message
 * text), so occurrence order is part of an item's identity.
 */
function withContentKeys<T>(
  items: readonly T[],
  contentOf: (item: T) => string,
): { key: string; item: T }[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const content = contentOf(item);
    const n = seen.get(content) ?? 0;
    seen.set(content, n + 1);
    return { key: n === 0 ? content : `${content}~${n}`, item };
  });
}


/**
 * Where a channel message came from, in the pill's hover card: the platform,
 * the channel or chat it was posted in (an email's subject, labelled Subject),
 * and who posted it. A Slack prompt written before channel names were recorded
 * carries a bare id (`C0DEV`); the project's Slack bindings name it, read only
 * while this card is open. A Teams conversation id names nothing a person
 * reads, so Teams shows no channel row.
 */
export function ChannelOrigin({ info, platform }: { info: ChannelMessageInfo; platform: string }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const projectId = useSessionIds().projectId ?? null;
  const bareSlackId = info.platform === 'Slack' && /^[CDG][A-Z0-9]+$/.test(info.context);
  const { data } = useChannelBindings(bareSlackId ? projectId : null);
  const binding = bareSlackId
    ? data?.bindings.find((b) => b.platform === 'slack' && b.channelId === info.context)
    : undefined;
  const channel = info.platform === 'Teams' ? '' : (binding && slackConversationName(binding)) || info.context;
  const place = info.platform === 'Email' ? tI18nComplete('text68971283841a') : tI18nComplete('textce4683e7013a');
  return (
    <SourceCard
      mark={<ChannelBrandMark platform={info.platform} className="size-3.5 shrink-0" />}
      title={platform}
      rows={[
        { label: place, value: channel },
        { label: tI18nComplete('text218197693424'), value: info.userName },
      ]}
    />
  );
}

/**
 * A message that arrived from a chat channel (Slack / Microsoft Teams /
 * Telegram): a source pill — mark, platform, sender — over the files the
 * sender sent (the strip a composer upload gets) and the same bubble a typed
 * message gets. Every `@name` in the text (`@Kortix`, `@KortixDev`, `@here`)
 * is a `MentionChip`, the chip the composer draws, static because a channel
 * mention opens nothing here. Exported for `channel-message-card.test.tsx`.
 */
export function ChannelMessage({
  info,
  attachments = [],
  actions,
}: {
  info: ChannelMessageInfo;
  attachments?: NormalizedAttachment[];
  actions?: React.ReactNode;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const platform = channelPlatformLabel(info.platform, tI18nComplete);
  return (
    <div className="flex flex-col items-end gap-1.5">
      <SourcePill
        mark={<ChannelBrandMark platform={info.platform} className="size-3 shrink-0" />}
        source={platform}
        sourceColor={CHANNEL_BRAND_COLOR[info.platform]}
        sender={info.userName}
        card={<ChannelOrigin info={info} platform={platform} />}
      />
      <MessageAttachments attachments={attachments} />
      {info.messageText && !(attachments.length > 0 && isChannelFileLabel(info.messageText)) && (
        <div className={cn(BUBBLE_SURFACE, 'max-w-[80%]')}>
          <div className={BUBBLE_TEXT}>
            {buildMentionSegments({ text: info.messageText }).map((segment, i) =>
              segment.type ? (
                <MentionChip key={i} kind="user" label={segment.text.slice(1)} />
              ) : (
                <span key={i}>{segment.text}</span>
              ),
            )}
          </div>
        </div>
      )}
      {actions}
    </div>
  );
}

/**
 * A prompt the platform wrote — a reminder fire or a trigger fire — drawn the
 * way a channel message is: a source pill over the plain bubble, so every
 * prompt a person did not type carries the same mark. One layout for both.
 */
function PlatformPromptMessage({
  pill,
  text,
  actions,
  ...data
}: {
  pill: React.ReactNode;
  text: string;
  actions?: React.ReactNode;
} & Record<`data-${string}`, string>) {
  return (
    <div className="flex flex-col items-end gap-1.5" {...data}>
      {pill}
      {text && (
        <div className={cn(BUBBLE_SURFACE, 'max-w-[80%]')}>
          <div className={BUBBLE_TEXT}>{text}</div>
        </div>
      )}
      {actions}
    </div>
  );
}

/**
 * A loop fire (`[REMINDER reminder.<id> …]`, the wire name). The pill says
 * Loop and whether it repeats; its card carries the id and a Manage link to
 * the loop's own row on the Triggers page (`?id=<reminder id>`).
 */
/**
 * A voice call's turn the voice answered itself (voice-turn.ts): the caller's words as their own bubble under a Call
 * pill, and the voice's answer below it, as the agent's line, not the note the session keeps for the agent.
 */
function VoiceTurnMessage({ info, actions }: { info: VoiceTurnInfo; actions?: React.ReactNode }) {
  const t = useTranslations('voiceCall');
  return (
    <div className="flex w-full flex-col gap-1.5" data-testid="voice-turn">
      {info.user ? (
        <PlatformPromptMessage
          text={info.user}
          actions={actions}
          pill={
            <SourcePill
              mark={<PhoneIcon weight="fill" className="size-3 shrink-0" aria-hidden />}
              source={t('call')}
              sender={t('you')}
              card={<SourceCard mark={<PhoneIcon weight="fill" className="size-3.5 shrink-0" aria-hidden />} title={t('title')} footer={<span className="text-muted-foreground">{t('turnNote')}</span>} />}
            />
          }
        />
      ) : null}
      {info.said ? (
        <p className="text-foreground max-w-[80%] self-start text-sm leading-relaxed text-pretty">
          {info.user ? null : <PhoneIcon weight="fill" className="text-muted-foreground mr-1.5 inline size-3 align-[-1px]" aria-label={t('call')} />}
          {info.said}
        </p>
      ) : null}
    </div>
  );
}

function ReminderMessage({ info, actions }: { info: ReminderPromptInfo; actions?: React.ReactNode }) {
  const t = useTranslations('reminders');
  const ids = useSessionIds();
  // The loop's own row on the Triggers page, shown only to a caller that page lets in.
  const canOpenTriggers = useTriggersPageOpen(ids.projectId ?? undefined);
  const manageHref = ids.projectId && canOpenTriggers ? triggerHref(ids.projectId, info.id) : null;
  return (
    <PlatformPromptMessage
      data-testid="reminder-turn"
      data-reminder-id={info.id}
      text={info.prompt}
      actions={actions}
      pill={
        <SourcePill
          mark={<AlarmIcon className="size-3 shrink-0" aria-hidden />}
          source={t('cardLabel')}
          sender={info.recurring ? t('cardRecurring') : t('cardOneTime')}
          card={
            <SourceCard
              mark={<AlarmIcon className="size-3.5 shrink-0" aria-hidden />}
              title={t('cardLabel')}
              footer={
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground truncate font-mono">{info.id}</span>
                  {manageHref && (
                    <HoverPrefetchLink
                      href={manageHref}
                      className="text-foreground shrink-0 font-medium underline-offset-2 hover:underline"
                    >
                      {t('cardManage')}
                    </HoverPrefetchLink>
                  )}
                </div>
              }
            />
          }
        />
      }
    />
  );
}

/** A trigger fire (`<trigger_event>{…}</trigger_event>`): the trigger's name in the pill, the prompt in the bubble. */
function TriggerMessage({ info, actions }: { info: TriggerEventInfo; actions?: React.ReactNode }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const name = info.data?.trigger || tI18nComplete.raw('text512618790549');
  const manual = Boolean(info.data?.data?.manual);
  const source = tI18nComplete.raw('text8b9c643731c9');
  return (
    <PlatformPromptMessage
      data-testid="trigger-turn"
      text={info.prompt}
      actions={actions}
      pill={
        <SourcePill
          mark={<LightningIcon className="size-3 shrink-0" aria-hidden />}
          source={source}
          sender={name}
          card={
            <SourceCard
              mark={<LightningIcon className="size-3.5 shrink-0" aria-hidden />}
              title={source}
              footer={
                <div className="flex items-center justify-between gap-3">
                  <span className="text-foreground truncate font-mono">{name}</span>
                  {manual && (
                    <span className="text-muted-foreground shrink-0">{tI18nComplete.raw('textb0b9fe24ffa9')}</span>
                  )}
                </div>
              }
            />
          }
        />
      }
    />
  );
}


interface OrderedUploadReference {
  path: string;
  mime: string;
  filename: string;
  attachment?: string;
  sourcePartIndex: number;
}

interface ParsedAttachmentContent {
  rawText: string;
  textAfterFiles: string;
  /** Every `<reply_context>` quote across all text parts, in order. The
   *  quote markers left in `textAfterFiles` index into this array. */
  quotes: string[];
  uploads: OrderedUploadReference[];
  /** Every `<pasted_content>` block across all text parts, in order. */
  pastes: PastedContent[];
}

/**
 * Shift every quote marker in `text` by `offset`. Text parsed on its own has
 * markers counting from 0; appended after `offset` earlier quotes, its markers
 * must index the combined list.
 */
function offsetQuoteMarkers(text: string, offset: number): string {
  if (offset === 0) return text;
  return text.replace(new RegExp(QUOTE_MARKER_RE), (_marker, index: string) =>
    quoteMarker(offset + Number(index)),
  );
}

/**
 * Where the `/command` chip sits in a quoted command body — see
 * `quotedPieces` in `UserMessage`. A private-use character, like the quote
 * markers: never typed, not whitespace, untouched by every parser.
 */
const COMMAND_SLOT = '\uE002';

/** A prompt block's visible text: a text block the harness did not write. Ignored text is a harness block. */
function visibleText(block: SessionLogBlock): string | undefined {
  return block.type === 'text' && !block.synthetic ? block.text : undefined;
}

/** The v1 file part a harness `file` block carries: a text/plain or directory mention. */
interface MentionFileData {
  mime?: string;
  filename?: string;
  url?: string;
}

/** The v1 agent part a harness `agent` block carries. */
interface AgentMentionData {
  source?: { start?: number; end?: number };
}

/**
 * Parse visible text blocks once while retaining each upload reference's source
 * block. The source index lets the attachment normalizer merge references and
 * native file blocks without changing their persisted order.
 */
function parseAttachmentContent(blocks: readonly SessionLogBlock[]): ParsedAttachmentContent {
  const rawTexts: string[] = [];
  const cleanTexts: string[] = [];
  const uploads: OrderedUploadReference[] = [];
  const quotes: string[] = [];
  const pastes: PastedContent[] = [];

  blocks.forEach((block, sourcePartIndex) => {
    const blockText = visibleText(block);
    if (!blockText?.trim()) return;

    // Pastes come out FIRST: a paste is the user's text, so a `<file>` or
    // `<reply_context>` inside one is paste content, not a ref. They also come
    // out before `stripSystemPtyText`, which collapses blank-line runs: a
    // shorter body no longer matches its `chars` and the tile shows as raw XML.
    const pasted = splitPastedContent(blockText);
    const rawPartText = stripSystemPtyText(pasted.text);
    pastes.push(...pasted.pastes);
    rawTexts.push(rawPartText);

    // Each part is parsed on its own, so its markers count from 0. Shift them
    // by the quotes already collected, or part 2's first marker would name
    // part 1's first quote.
    const parsedReply = parseReplyContexts(rawPartText);
    const partText = offsetQuoteMarkers(parsedReply.cleanText, quotes.length);
    quotes.push(...parsedReply.quotes);

    const parsedFiles = parseFileReferences(partText);
    cleanTexts.push(parsedFiles.cleanText);
    uploads.push(
      ...parsedFiles.files.map((file) => ({
        ...file,
        sourcePartIndex,
      })),
    );
  });

  return {
    rawText: rawTexts.join('\n'),
    textAfterFiles: cleanTexts.join('\n'),
    quotes,
    uploads,
    pastes,
  };
}

/**
 * The attachment strip's input, merged in original message-block order. A file
 * is an attachment block or a text/plain or directory mention (a harness `file` block).
 *
 * A sent ref is keyed by its attachment identity. Any other upload is keyed by
 * POSITION first, then its path: three screenshots pasted in one message are
 * all named `image.png`, and path-only keys made React collapse them.
 *
 * A user attachment is never pending. A ref with no path is a file the runtime
 * does not hold yet; it draws its sent picture or its name, never a spinner.
 */
export function normalizeAttachments(
  blocks: readonly SessionLogBlock[],
  uploads: ReadonlyArray<{
    path: string;
    mime: string;
    filename: string;
    attachment?: string;
    sourcePartIndex?: number;
  }>,
): NormalizedAttachment[] {
  const normalized: NormalizedAttachment[] = [];
  const uploadsByPart = new Map<number, Array<{ file: (typeof uploads)[number]; index: number }>>();
  const unpositionedUploads: Array<{ file: (typeof uploads)[number]; index: number }> = [];

  uploads.forEach((file, index) => {
    if (file.sourcePartIndex === undefined) {
      unpositionedUploads.push({ file, index });
      return;
    }
    const references = uploadsByPart.get(file.sourcePartIndex) ?? [];
    references.push({ file, index });
    uploadsByPart.set(file.sourcePartIndex, references);
  });

  const addUpload = (file: (typeof uploads)[number], index: number) => {
    normalized.push({
      key: file.attachment ? `attachment:${file.attachment}` : `upload:${index}:${file.path}`,
      ...(file.attachment && !isSessionAttachmentRef(file.attachment) ? { id: file.attachment } : {}),
      filename: file.filename || getFilename(file.path),
      mime: file.mime,
      src: isSessionAttachmentRef(file.attachment) ? file.attachment : file.path || undefined,
      path: file.path || undefined,
    });
  };

  // An image a `<file>` tag names (`source_path`, pi) draws once, through its tag.
  const tagPaths = new Set(uploads.map((file) => file.path));
  blocks.forEach((block, sourcePartIndex) => {
    const file: MentionFileData | undefined =
      block.type === 'attachment' && block.source_path && tagPaths.has(block.source_path)
        ? undefined
        : block.type === 'attachment'
        ? { mime: block.mime, filename: block.name, url: block.url }
        : block.type === 'harness' && block.kind === 'file'
          ? (block.data as MentionFileData)
          : undefined;
    if (file) {
      const path = block.type === 'attachment' ? block.source_path : undefined;
      normalized.push({
        key: block.id,
        filename: file.filename || 'File',
        mime: file.mime,
        src: file.url || path,
        ...(path ? { path } : {}),
      });
    }
    for (const { file, index } of uploadsByPart.get(sourcePartIndex) ?? []) {
      addUpload(file, index);
    }
  });

  for (const { file, index } of unpositionedUploads) addUpload(file, index);
  return normalized;
}

/**
 * The strip of a message this tab sent: its submitted list in send order, each
 * entry keyed by its attachment identity.
 *
 * An entry draws the delivered tile that matches it (same identity, else the
 * next unclaimed tile with the same filename), or its own tile until that part
 * renders. The runtime streams the text part before the file parts, so the
 * strip never shrinks and no tile remounts. Unclaimed delivered tiles follow.
 * A reload has no submitted list and draws what arrived.
 */
export function mergeSentAttachments(
  arrived: NormalizedAttachment[],
  sent: ReadonlyArray<SentAttachment> | undefined,
): NormalizedAttachment[] {
  if (!sent?.length) return arrived;
  const unclaimed = [...arrived];
  const claim = (entry: SentAttachment) => {
    let index = entry.id ? unclaimed.findIndex((tile) => tile.id === entry.id) : -1;
    if (index < 0) {
      // The API stores a sanitized name for an attachment and a trimmed name for an inline part.
      const names = new Set([
        entry.filename,
        entry.filename.trim(),
        sanitizePromptUploadFilename(entry.filename),
      ]);
      index = unclaimed.findIndex((tile) => !tile.id && names.has(tile.filename));
    }
    return index < 0 ? undefined : unclaimed.splice(index, 1)[0];
  };
  const drawn = sent.map((entry, index): NormalizedAttachment => {
    const tile = claim(entry);
    const identity = entry.id
      ? { key: `attachment:${entry.id}`, id: entry.id }
      : { key: `sent:${index}:${entry.filename}` };
    return tile
      ? { ...tile, ...identity }
      : { ...identity, filename: entry.filename, mime: entry.mime };
  });
  return [...drawn, ...unclaimed];
}


/**
 * The text the inline edit-from-here editor starts from. That editor is a
 * plain `<textarea>` (`UserMessageEditor`), not the composer, so it has no
 * quote list to hold a `<reply_context>` block — it would show raw XML.
 * Quotes are dropped; the reply text stays, in order.
 */
export function editablePromptText(
  copyText: string,
  command?: { name: string; args?: string } | null,
): string {
  if (command) {
    // A command's args carry its quotes and pastes too (the composer writes
    // them ahead of the args). The pastes stay as the editor's tiles.
    const args = command.args ? stripReplyContexts(splitPastedContent(command.args).text) : '';
    return `/${command.name}${args ? ` ${args}` : ''}`;
  }
  const withoutReply = stripReplyContexts(splitPastedContent(copyText).text);
  const withoutUploads = parseFileReferences(withoutReply).cleanText;
  const withoutProjects = parseProjectReferences(withoutUploads).cleanText;
  const withoutFiles = parseFileMentionReferences(withoutProjects).cleanText;
  const withoutAgents = parseAgentMentionReferences(withoutFiles).cleanText;
  const withoutSessions = parseSessionReferences(withoutAgents).cleanText;
  return stripKortixSystemTags(withoutSessions).trim();
}

/**
 * What an edited prompt sends again for the attachments the editor kept.
 *
 * A saved copy (`kortix-attachment://`) or a native file part rides as a URL
 * part; the API writes a saved copy into the sandbox again. An upload whose
 * saved copy is missing is still in the sandbox, so its `<file>` ref is resent
 * as text, joined under the trimmed `text` (refs alone when the text is blank).
 * A tile with neither source has nothing to resend. A kept paste is written
 * back as its `<pasted_content>` block, ahead of the text, as the composer does.
 */
export function editResendAttachments(
  kept: readonly NormalizedAttachment[],
  text: string,
): {
  files: AttachedFile[];
  text: string;
} {
  const files: AttachedFile[] = [];
  const refs: string[] = [];
  const pastes: PastedContent[] = [];
  for (const { src, path, filename, mime: kind, pasted } of kept) {
    if (pasted) {
      pastes.push(pasted);
      continue;
    }
    const mime = kind || 'application/octet-stream';
    if (src && (isSessionAttachmentRef(src) || !path)) {
      const isImage = isPreviewableImage(filename, mime);
      files.push({ kind: 'remote', url: src, filename, mime, isImage });
    } else if (path) {
      refs.push(uploadedFileRefXml({ path, mime, filename }));
    }
  }
  const joined = refs.join('\n');
  const body = text.trim();
  const withRefs = joined ? (body ? `${body}\n\n${joined}` : joined) : text;
  return { files, text: serializePromptWithPastes(withRefs, pastes) };
}

// ============================================================================
// The bubble
// ============================================================================

/**
 * The message bubble, including the clamp and its expand affordance.
 *
 * The expand control is the "Show more" button, not the bubble. The bubble used to carry
 * `role="button"` + `tabIndex={0}` whenever the text was clamped, and it
 * contains `MentionChip` buttons — a file or session chip that opens what it
 * names. Interactive content inside a `role="button"` is invalid for a reason
 * that bites in practice: assistive technology flattens a button's subtree into
 * its accessible name, so the chips stopped existing as controls, while still
 * being tab stops in the browser — a bubble that a keyboard user could enter,
 * tab through, and never operate.
 *
 * A real `<button>` carries a name (its visible "Show more" text), state
 * (`aria-expanded`) and a target (`aria-controls` → the clamped region). It is
 * the ONLY toggle. The bubble itself used to toggle on click, and selecting
 * text to copy from a long prompt opened or closed it at random: a drag that
 * ends inside the bubble is a click.
 *
 * Exported, and taking `canExpand` as a PROP rather than measuring it, because
 * the measurement is a `ResizeObserver` in `UserMessage` that only exists in a
 * browser. Under `renderToStaticMarkup` — the only render this app can test —
 * effects never commit, so `canExpand` is permanently `false` and every
 * assertion about the clamped bubble would pass no matter what the clamped
 * branch renders. The seam is what makes the expanded/collapsed markup able to
 * fail at all.
 */
export function UserMessageBubble({
  canExpand,
  expanded,
  onToggle,
  fullWidth,
  textId,
  textRef,
  quoted,
  tail = false,
  children,
}: {
  /** The sender's avatar sits above: the top-right corner, under it, is 4px. */
  tail?: boolean;
  /** The text overflows its clamp, so there is something to expand. */
  canExpand: boolean;
  expanded: boolean;
  onToggle: () => void;
  /** A plan-owning turn takes the full column instead of hugging its text. */
  fullWidth?: boolean;
  /** Ties the toggle's `aria-controls` to the region it expands. */
  textId: string;
  textRef?: React.RefObject<HTMLDivElement | null>;
  /**
   * `children` is a {@link QuotedMessageBody}: it styles its own text runs,
   * so the clamped region must not apply `BUBBLE_TEXT` over its quotes.
   */
  quoted?: boolean;
  children?: React.ReactNode;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <div
      className={cn(
        BUBBLE_SURFACE,
        'relative overflow-hidden',
        // 4px: `--radius` (10) minus 6, the corner under the sender's avatar.
        tail && 'rounded-tr-sm',
        fullWidth ? 'w-full' : 'w-fit',
      )}
    >
      {/* Text content. Quoted context, when the message has any, is part of
          it — see `QuotedMessageBody`. */}
      {children && (
        <div className="relative">
          <div
            ref={textRef}
            id={textId}
            // What the person wrote: a session replay hides it even where it matches our labels.
            data-replay-content=""
            className={cn(
              'max-w-full min-w-0',
              !quoted && BUBBLE_TEXT,
              !expanded && 'max-h-[200px] overflow-hidden',
            )}
          >
            {children}
          </div>

          {/* Gradient fade for collapsed long messages. Keyed to `muted`
              so it dissolves into the bubble it sits on, not the old card. */}
          {canExpand && !expanded && (
            <div className="from-muted pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t to-transparent" />
          )}
        </div>
      )}
      {/* "Show more" / "Show less", under the text at the bottom left, where a
          reader's eye ends the clamped run. Text, not a corner chevron: the
          chevron read as decoration and sat on top of the last line. Visible
          text is its accessible name. `hit-area-x-2 hit-area-y-2` grows the
          target past the 16px line without moving it; the bubble padding
          holds the extension, so its `overflow-hidden` clips none of it.
          `print:hidden`: a printed page has nothing to expand. */}
      {children && canExpand && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={textId}
          onClick={onToggle}
          className="text-muted-foreground hover:text-foreground hit-area-x-2  hit-area-r-20 hit-area-y-2 focus-visible:ring-ring mt-1.5 self-start rounded-md text-xs font-medium transition-colors duration-(--duration-normal) focus-visible:ring-2 focus-visible:outline-none print:hidden"
        >
          {expanded ? tI18nComplete.raw('text94ea9b1d33a0') : tI18nComplete.raw('textf5c9bd131486')}
        </button>
      )}
    </div>
  );
}


// ============================================================================
// Inline edit-from-here editor
// ============================================================================

/**
 * The full-width editor that REPLACES the bubble while an edit-from-here is
 * being composed — the ChatGPT pattern. It replaced a `ConfirmDialog`: the
 * dialog made the user confirm an abstract "rewind" before they had typed
 * anything, when the real decision point is Send. Cancel restores the bubble
 * untouched; nothing has happened yet, so there is nothing to confirm.
 *
 * Send is the commit: the parent stages the session rewind and delivers the
 * edited text as the replacement prompt, which is what truncates every turn
 * below this message.
 *
 * The surface is `BUBBLE_SURFACE` stretched to the full column width, so the
 * bubble reads as "opening up" into its editable form rather than being
 * swapped for foreign chrome. `select-text` overrides the surface's
 * `select-none` — this is now an input, not a transcript artifact.
 */
export function UserMessageEditor({
  initialText,
  attachments = [],
  pending,
  onCancel,
  onSend,
}: {
  initialText: string;
  /** The message's attachments. The user keeps or removes each; Send carries the kept ones. */
  attachments?: NormalizedAttachment[];
  /** The staged rewind is on the wire — hold both buttons. */
  pending?: boolean;
  onCancel: () => void;
  onSend: (text: string, kept: NormalizedAttachment[]) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [draft, setDraft] = useState(initialText);
  const [kept, setKept] = useState(attachments);
  const { openMedia, viewer } = useAttachmentMedia(kept);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  // Text is required, attachments or not: a text-less replacement prompt does
  // not commit the staged rewind, so the original turn would stay (KRTX-962).
  const canSend = Boolean(draft.trim()) && !pending;

  // Focus with the caret at the END on mount — autofocus alone puts it at the
  // start, and an edit almost always continues the sentence.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  // Grow with the content. `height = auto` first so the textarea can also
  // SHRINK when lines are deleted — scrollHeight never reports smaller than
  // the current box. The class caps it at 50vh and scrolls from there.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);

  return (
    <div className={cn(BUBBLE_SURFACE, 'w-full gap-2 py-3 select-text')}>
      {viewer}
      {kept.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {kept.map((file) => (
            <li key={file.key} className="contents">
              <div className="group relative">
                {file.pasted ? (
                  <AttachmentTile
                    filename={file.filename}
                    pastedName={pastedTextName(file.pasted.id)}
                    bytes={utf8Bytes(file.pasted.text)}
                  />
                ) : isImageAttachment(file) ? (
                  <AttachmentImage file={file} onOpenMedia={openMedia} />
                ) : (
                  <AttachmentTile filename={file.filename} mime={file.mime} />
                )}
                {!pending && (
                  <AttachmentRemoveButton
                    filename={file.pasted ? 'pasted text' : file.filename}
                    onRemove={() => setKept((all) => all.filter((f) => f.key !== file.key))}
                  />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <textarea
        ref={editorRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !pending) {
            e.preventDefault();
            onCancel();
            return;
          }
          // Same contract as the composer: Enter sends, Shift+Enter breaks the
          // line. The IME guard keeps a Japanese/Chinese conversion commit
          // from firing the send.
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (canSend) onSend(draft, kept);
          }
        }}
        aria-label={tI18nComplete.raw('text9757ccd5ef12')}
        className={cn(
          BUBBLE_TEXT,
          'max-h-[50vh] w-full resize-none overflow-y-auto bg-transparent outline-none',
        )}
      />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="secondary" disabled={pending} onClick={onCancel}>
          {tI18nComplete.raw('text19766ed6ccb2')}
        </Button>
        <Button
          type="button"
          disabled={!canSend}
          onClick={() => canSend && onSend(draft, kept)}
        >
          {pending && <Loading variant="spokes" className="size-3.5 shrink-0" />}
          {tI18nComplete.raw('textf6f4688ff23d')}
        </Button>
      </div>
    </div>
  );
}

// ============================================================================
// User Message
// ============================================================================

/** The message's own text blocks, joined: what the edit-from-here editor starts from. */
function messagePromptText(blocks: readonly SessionLogBlock[]): string {
  const lines: string[] = [];
  for (const block of blocks) {
    const blockText = visibleText(block);
    if (blockText === undefined) continue;
    const stripped = stripSystemPtyText(blockText);
    if (stripped.trim()) lines.push(stripped);
  }
  return lines.join('\n').trim();
}

/** What "Copy message" copies: the prompt with each paste as its text, not its XML. */
export function userMessageCopyText(blocks: readonly SessionLogBlock[]): string {
  return expandPastedContent(messagePromptText(blocks));
}

/** Memoized: the turn around it renders on every streamed frame of its reply, the prompt never changes. */
export const UserMessage = memo(function UserMessage({
  message,
  author,
  showAuthor,
  agentNames,
  commandInfo,
  commands,
  sessionId,
  ownsPlan,
  onRewind,
  rewindDisabled = false,
  editingText,
  editPending,
  onEditCancel,
  onEditSend,
  deliveryStatus,
  pendingAttachments,
  uploadStatus,
  pendingText,
  onOpenPastedContent,
  rowActions,
}: {
  /** A channel thread's extra toolbar actions for this message, given its text (`TranscriptRows.messageActions`). */
  rowActions?: (text: string) => { lead?: React.ReactNode; trail?: React.ReactNode } | undefined;
  /** The user message, as a session-log record. */
  message: SessionLogMessage;
  /** Who wrote this message, from the server's prompt record. */
  author?: SessionMessageAuthor;
  /** Draw the author's name above the bubble (group chat). */
  showAuthor?: boolean;
  agentNames?: string[];
  commandInfo?: {
    name: string;
    args?: string;
    /**
     * Where the `/` chip sat in `args`. Absent for a message whose command was
     * inferred from its template (`detectCommandFromText`) rather than typed in
     * this tab — that path has no position to recover, so the chip leads.
     */
    split?: { before: string; after: string };
  };
  commands?: Command[];
  sessionId: string;
  ownsPlan: boolean;
  onRewind?: (messageId: string, text: string) => void;
  rewindDisabled?: boolean;
  /**
   * Non-null while THIS message is being edited from here: the bubble is
   * replaced by `UserMessageEditor` prefilled with this text. The value is the
   * cleaned prompt text the pencil captured (`rewindPromptText`), not the raw
   * message — same text the old flow prefilled into the composer.
   */
  editingText?: string | null;
  /** See `UserMessageEditor.pending`. */
  editPending?: boolean;
  onEditCancel?: () => void;
  /** Send the edit: stage the rewind at this message and deliver `text`. */
  onEditSend?: (messageId: string, text: string, kept: NormalizedAttachment[]) => void;
  /** See `UserMessageActions.deliveryStatus`. */
  deliveryStatus?: React.ReactNode;
  /**
   * The files this message's Send carried, in send order. The runtime streams
   * a message's parts text-first and the file parts seconds later; these keep
   * every tile on screen, keyed by identity, until its delivered part renders
   * (`mergeSentAttachments`).
   */
  pendingAttachments?: ReadonlyArray<SentAttachment>;
  /** A failed accepted send remains visible until retry. */
  uploadStatus?: AttachmentUploadStatus;
  /**
   * The prompt's text as the sender knew it, for the frames where this
   * message has no text part of its own — the store swaps the optimistic copy
   * for the runtime's echo and the parts stream back in over ~176 ms. Without
   * it the bubble blanked for that window (2026-09-06).
   */
  pendingText?: string;
  /** See `MessageAttachments.onOpenPastedContent`. */
  onOpenPastedContent?: (id: string, text: string) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const { openPreview } = useFilePreview();

  // Extract visible text and file references in original block order. This must
  // keep the source block index because a later native file cannot move ahead
  // of workspace references that appeared in earlier text blocks.
  const {
    rawText,
    textAfterFiles,
    quotes,
    uploads: uploadedFiles,
    pastes: partPastes,
  } = useMemo(() => parseAttachmentContent(message.blocks), [message.blocks]);
  const { cleanText: textAfterProjects } = useMemo(
    () => parseProjectReferences(textAfterFiles),
    [textAfterFiles],
  );
  const { cleanText: textAfterFileMentions, files: fileMentionRefs, drives: driveMentionRefs } = useMemo(
    () => parseFileMentionReferences(textAfterProjects),
    [textAfterProjects],
  );
  const { cleanText: textAfterAgentMentions, agents: agentMentionRefs } = useMemo(
    () => parseAgentMentionReferences(textAfterFileMentions),
    [textAfterFileMentions],
  );
  const { cleanText: textAfterSessions, sessions: sessionRefs } = useMemo(
    () => parseSessionReferences(textAfterAgentMentions),
    [textAfterAgentMentions],
  );
  // System notification XML — parsed LAST so all other XML subsystems
  // (file refs, session refs, reply context, etc.) consume their tags first.
  // Whatever XML blocks remain are system notifications.
  const { cleanText: text, notifications: systemNotifications } = useMemo(
    () => parseSystemNotifications(textAfterSessions),
    [textAfterSessions],
  );
  // Silence unused-variable warnings — these parsed refs are currently only
  // consumed as stripping side-effects.
  void fileMentionRefs;
  void agentMentionRefs;

  // Both attachment routes, drawn as one strip. `uploadedFiles` used to be
  // parsed and then discarded — see `normalizeAttachments`.
  const fileAttachments = useMemo(
    () =>
      mergeSentAttachments(normalizeAttachments(message.blocks, uploadedFiles), pendingAttachments),
    [message.blocks, uploadedFiles, pendingAttachments],
  );

  /**
   * Whether THIS turn draws the plan.
   *
   * `ownsPlan` alone is not the answer: `planAnchorMessageId` falls back to the
   * last turn when no turn ever wrote todos, so a session with zero todos still
   * nominates an owner. (It is also already false on every turn while the Easy
   * panel is drawing the plan — see `chatPlanAnchorId`.) `useHasPlan` is the
   * second half — it asks the runtime
   * whether a plan exists at all, on the same query key the `todo.updated` SSE
   * event writes, so the card appears the moment the agent writes its first
   * todo and never appears for a session that has none.
   *
   * The bubble itself hugs its text either way; only the column cap moves.
   */
  // Called UNCONDITIONALLY. `ownsPlan && useHasPlan(...)` short-circuits, so
  // the hook would go uncalled whenever `ownsPlan` is false — and the anchor
  // moves between turns as the agent re-plans, so React would see the hook
  // count change on a live component. Read first, combine second.
  const hasPlan = useHasPlan(sessionId);
  // A host that draws the plan itself puts it at the end of the response (`SessionTurnImpl`).
  const hosted = useContext(TranscriptPlanContext) !== null;
  const showPlan = ownsPlan && hasPlan && !hosted;

  // Resolve effective command info: use runtime-tracked info or fall back to template matching
  const effectiveCommandInfo = useMemo(
    // `rawText` has the typed tags restored for display. The args are split for
    // pastes again below, so they go back to the wire form first: a typed
    // `<pasted_content>` must never parse as a tile.
    () => commandInfo ?? detectCommandFromText(neutralizePastedTags(rawText), commands),
    [commandInfo, rawText, commands],
  );

  /**
   * What the bubble actually says.
   *
   * For a command message that is the command's ARGUMENTS, not `text` — a
   * command's `text` is the fully expanded template the runtime sent (often
   * the whole `.md` file), which is exactly why `detectCommandFromText`
   * extracts args in the first place. The command itself is drawn as a chip
   * ahead of this, matching the composer, where the chip contributes no text
   * of its own and the rest of the line IS the args (`editor/serialize.ts`).
   *
   * Declared here, above the overflow-measuring effect that lists it as a
   * dependency — a `const` read from a dependency array before its own
   * initializer runs is a TDZ throw, not a stale value.
   */
  // The composer writes a command's pastes into its args and `split.before`
  // (`planDraftSubmission`), so both halves lose their blocks here.
  const commandSplit = commandInfo?.split;
  const commandBefore = useMemo(
    () => splitPastedContent(commandSplit?.before ?? ''),
    [commandSplit?.before],
  );
  const commandArgs = useMemo(
    () => splitPastedContent(effectiveCommandInfo?.args ?? ''),
    [effectiveCommandInfo?.args],
  );
  const bodyText = effectiveCommandInfo
    ? commandSplit
      ? commandSplit.after
      : commandArgs.text
    : // While this message has no text part of its own (the store is swapping
    // in the runtime's echo), the sender's copy keeps the bubble on screen.
    text || (pendingText ?? '');

  // Pastes lead the strip, as in the composer. A command carries each one up to
  // three times (template, args, `split.before`): one tile per paste id.
  const allAttachments = useMemo(() => {
    const seen = new Set<string>();
    const pastes = [...partPastes, ...commandBefore.pastes, ...commandArgs.pastes].filter((paste) => {
      if (seen.has(paste.id)) return false;
      seen.add(paste.id);
      return true;
    });
    return pastes.length > 0 ? [...pastes.map(pastedAttachment), ...fileAttachments] : fileAttachments;
  }, [partPastes, commandBefore.pastes, commandArgs.pastes, fileAttachments]);

  const promptText = useMemo(() => messagePromptText(message.blocks), [message.blocks]);
  const copyText = useMemo(() => expandPastedContent(promptText), [promptText]);

  const rewindPromptText = useMemo(() => {
    return editablePromptText(promptText, effectiveCommandInfo);
  }, [promptText, effectiveCommandInfo]);

  // Detect a channel message (Slack / Microsoft Teams / Telegram): the API
  // scaffolds these prompts with ids and turn instructions the person never
  // typed, so the card shows only the platform, the sender, and their words.
  const channelMessageInfo = useMemo(() => parseChannelMessage(rawText), [rawText]);
  // Its files: the `<file>` tags Kortix wrote after the sender's text, and nothing else. A tag the sender
  // typed is text; the image block pi records for a tag repeats it, and names no path when the sender typed one.
  const channelAttachments = useMemo(
    () =>
      channelMessageInfo
        ? normalizeAttachments([], parseFileReferences(channelPromptTail(rawText, channelMessageInfo.platform)).files)
        : [],
    [channelMessageInfo, rawText],
  );

  // Detect trigger_event in user message
  const triggerEventInfo = useMemo(() => parseTriggerEvent(rawText), [rawText]);

  // A reminder fire: platform-written `[REMINDER …]` header + the reminder text.
  const reminderInfo = useMemo(() => parseReminderPrompt(rawText), [rawText]);
  // How a person decided a held connector call, or what the approved call did.
  const approvalInfo = useMemo(() => parseApprovalNotice(rawText), [rawText]);

  // A voice call's turn the voice answered itself (its note in the session: voice-turn.ts).
  const voiceTurnInfo = useMemo(() => (message.origin === 'automation' || message.origin === 'steer' || message.origin === 'prompt' || !message.origin ? parseVoiceTurn(rawText) : null), [message.origin, rawText]);
  // A message from another Kortix session (`send_message`): `[message from reviewer · session 3f2a1b9c · #m_1]`.
  const peerInfo = useMemo(() => parsePeerMessagePrompt(rawText), [rawText]);
  // Several notices in one prompt (`session-notice-batch.ts`), whatever the first one is: a peer
  // idle notice first must not read as one peer message with the rest of the batch inside it.
  const noticeBatch = useMemo(() => {
    const batch = parseNoticeBatch(rawText);
    return batch && batch.length > 1 ? batch : null;
  }, [rawText]);

  // `messageCreatedAt`'s rule on the record's ISO time: a missing or non-positive time is no time.
  const createdAt = Date.parse(message.created_at);

  // Built once and rendered by every branch below — channel card, trigger card,
  // command card, bubble — so all four carry the same meta line.
  //
  // `copyText` is gated on `onRewind` to keep the buttons exactly as they were:
  // a read-only turn shows no controls. The row itself still renders, because
  // the timestamp is meta, not a control, and should not vanish with them.
  const rows = useContext(TranscriptRowsContext) !== null;
  const extra = rows ? rowActions?.(copyText) : undefined;
  const actions = (
    <UserMessageActions
      toolbar={rows}
      lead={extra?.lead}
      trail={extra?.trail}
      timestamp={Number.isFinite(createdAt) && createdAt > 0 ? createdAt : null}
      copyText={copyText && onRewind ? copyText : undefined}
      messageId={message.message_id}
      rewindPromptText={rewindPromptText}
      onRewind={onRewind}
      rewindDisabled={rewindDisabled}
      deliveryStatus={deliveryStatus}
    />
  );


  const [expanded, setExpanded] = useState(false);
  const [canExpand, setCanExpand] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);

  // Detect overflow from the ResizeObserver alone: its first callback comes right after the
  // layout that placed the text (and again on font loads and container resizes), so the read
  // finds layout done. A read from a frame callback forced it instead, and for a turn outside
  // the viewport (`content-visibility: auto`) laid out a turn the reader cannot see: one forced
  // layout per message when a kept session view is shown again (KRTX-5860).
  useEffect(() => {
    const el = textRef.current;
    if (!el || expanded) return;
    const ro = new ResizeObserver(() => setCanExpand(el.scrollHeight > el.clientHeight + 2));
    ro.observe(el);
    return () => ro.disconnect();
  }, [bodyText, expanded]);

  /**
   * Server-located mention spans. Deliberately dropped for a command message:
   * these offsets index the full template text, and `bodyText` is a slice of
   * it, so they would point at the wrong characters. The regex fill in
   * `buildMentionSegments` covers the args either way.
   */
  // Agent mention spans only. A file mention's span is not read: the v1 render
  // never reached one (every file part went to the attachment strip), so the
  // regex fill in `buildMentionSegments` draws file chips.
  const sourceRefs = useMemo<MentionSourceRef[]>(() => {
    if (effectiveCommandInfo) return [];
    return message.blocks.flatMap((block) => {
      if (block.type !== 'harness' || block.kind !== 'agent') return [];
      const source = (block.data as AgentMentionData).source;
      return source?.start !== undefined && source?.end !== undefined
        ? [{ start: source.start, end: source.end, type: 'agent' as const }]
        : [];
    });
  }, [effectiveCommandInfo, message.blocks]);

  const sessionTitles = useMemo(() => sessionRefs.map((s) => s.title), [sessionRefs]);
  const driveNames = useMemo(() => driveMentionRefs.map((d) => d.name), [driveMentionRefs]);

  // Build highlighted text segments — see `../thread/mention-segments.ts`. The walk
  // used to live inline here and in `optimistic-turn.tsx`, and the two copies
  // had already diverged.
  const segments = useMemo(
    () =>
      keyMentionSegments(
        buildMentionSegments({
          text: bodyText,
          sourceRefs,
          sessionTitles,
          driveNames,
          agentNames,
        }),
      ),
    [bodyText, sourceRefs, sessionTitles, driveNames, agentNames],
  );

  /**
   * The body split at its reply quotes, or `null` for a message without any —
   * that message keeps the single-run render below, unchanged.
   *
   * A quoted message drops `sourceRefs`, for the reason a command message
   * does: the server's offsets index the raw part text, and every stripped
   * block (a quote most of all) moved the characters under them. Each text
   * run gets the regex fill in `buildMentionSegments`, which finds the same
   * `@` mentions from the run's own text.
   *
   * A command message is parsed from its own halves, not from the part text:
   * the composer writes its quotes into the args and into `split.before`, as
   * raw `<reply_context>` blocks ahead of the chip (older messages can hold
   * them on either side). The part text is
   * the expanded template, which repeats the args — so the part's `quotes`
   * are ignored here, or every quote would draw twice. `COMMAND_SLOT` marks
   * where the chip goes between the two halves.
   */
  const quotedPieces = useMemo<QuotedBodyPiece[] | null>(() => {
    if (effectiveCommandInfo) {
      const before = parseReplyContexts(commandBefore.text);
      const after = parseReplyContexts(bodyText);
      if (before.quotes.length === 0 && after.quotes.length === 0) return null;
      return splitAtQuoteMarkers(
        before.cleanText + COMMAND_SLOT + offsetQuoteMarkers(after.cleanText, before.quotes.length),
        [...before.quotes, ...after.quotes],
      );
    }
    if (quotes.length === 0) return null;
    return splitAtQuoteMarkers(bodyText, quotes);
  }, [quotes, effectiveCommandInfo, commandBefore.text, bodyText]);

  const sessionHref = useProjectSessionHref();
  const shallowNavigate = useUiShallowNavigate();

  const openSessionMention = (raw: string) => {
    // `/workspaces/<id>/sessions/<id>`, not `/sessions/<id>`. The latter is not a
    // route — the tab stays mounted so the click looks fine, but the URL it
    // writes into history 404s on reload or Back. See `session-href.ts`.
    // Direct session ID (ses_...) — navigate without title lookup
    if (raw.startsWith('ses_')) {
      const href = sessionHref(raw);
      if (!href) return;
      openTabAndNavigate({
        id: raw,
        title: tI18nComplete.raw('text6959b4159575'),
        type: 'session',
        href,
      }, undefined, shallowNavigate);
      return;
    }
    const ref = sessionRefs.find((s) => s.title === raw);
    if (!ref) return;
    const href = sessionHref(ref.id);
    if (!href) return;
    openTabAndNavigate({
      id: ref.id,
      title: ref.title || 'Session',
      type: 'session',
      href,
    }, undefined, shallowNavigate);
  };

  /* The `/command` chip sits exactly where it was typed — leading the line,
     between two words, or trailing — because that is where the composer drew
     it. `split.before` is the prose that preceded the chip; without it every
     command message rebuilt as `/name` + args and a chip typed mid-sentence
     silently jumped to the front. */
  const commandLead = effectiveCommandInfo ? (
    <>
      {commandBefore.text ? <span>{commandBefore.text} </span> : null}
      <MentionChip kind="command" label={effectiveCommandInfo.name} />
      {bodyText ? ' ' : null}
    </>
  ) : null;

  const renderSegments = (segs: ReturnType<typeof keyMentionSegments>) =>
    segs.map((seg) =>
      seg.type === 'file' ? (
        <MentionChip
          key={seg.key}
          kind="file"
          label={seg.text.replace(/^@/, '')}
          onClick={() => {
            const path = seg.text.replace(/^@/, '');
            openPreview(path);
          }}
        />
      ) : seg.type === 'session' ? (
        <MentionChip
          key={seg.key}
          kind="session"
          label={seg.text.replace(/^@/, '')}
          onClick={() => openSessionMention(seg.text.replace(/^@/, ''))}
        />
      ) : seg.type === 'agent' ? (
        // Static: an agent is named, not navigable. Same surface,
        // no press affordance it cannot honour.
        <MentionChip key={seg.key} kind="agent" label={seg.text.replace(/^@/, '')} />
      ) : seg.type === 'drive' ? (
        // Static: the file itself is in the attachment strip.
        <MentionChip key={seg.key} kind="drive" label={seg.text.replace(/^@/, '')} />
      ) : (
        <span key={seg.key}>{seg.text}</span>
      ),
    );

  const renderRunSegments = (runText: string) =>
    renderSegments(
      keyMentionSegments(buildMentionSegments({ text: runText, sessionTitles, driveNames, agentNames })),
    );

  /** One text run of a quoted body. The run holding `COMMAND_SLOT` draws the
   *  chip there, with the same spacing `commandLead` uses. */
  const renderQuotedRun = (runText: string) => {
    const slot = runText.indexOf(COMMAND_SLOT);
    if (slot === -1 || !effectiveCommandInfo) return renderRunSegments(runText);
    const lead = runText.slice(0, slot);
    const rest = runText.slice(slot + COMMAND_SLOT.length);
    return (
      <>
        {lead ? <span>{lead} </span> : null}
        <MentionChip kind="command" label={effectiveCommandInfo.name} />
        {rest ? ' ' : null}
        {renderRunSegments(rest)}
      </>
    );
  };

  // Editing replaces the WHOLE message column — bubble, attachments, meta row —
  // with the full-width editor, ChatGPT-style. Placed after every hook above so
  // the hook count never changes when editing starts or ends.
  if (editingText != null && onEditSend && onEditCancel) {
    return (
      <UserMessageEditor
        initialText={editingText}
        attachments={allAttachments}
        pending={editPending}
        onCancel={onEditCancel}
        onSend={(text, kept) =>
          onEditSend(
            message.message_id,
            // The inline editor holds plain text: the Drive refs of the chips and files it kept go again.
            appendDriveRefs(text, keptDriveRefs(text, driveMentionRefs, kept.map((file) => file.filename))),
            kept,
          )
        }
      />
    );
  }

  // Channel messages (Slack / Microsoft Teams / Telegram): a branded card with the sender
  if (channelMessageInfo) {
    return <ChannelMessage info={channelMessageInfo} attachments={channelAttachments} actions={actions} />;
  }

  if (voiceTurnInfo) {
    return <VoiceTurnMessage info={voiceTurnInfo} actions={actions} />;
  }

  if (reminderInfo) {
    return <ReminderMessage info={reminderInfo} actions={actions} />;
  }

  if (approvalInfo) {
    return <ApprovalNoticeRow notice={approvalInfo} />;
  }

  if (noticeBatch) {
    return <NoticeBatchGroup items={noticeBatch} actions={actions} />;
  }

  if (peerInfo) {
    return <PeerMessageRow info={peerInfo} actions={actions} />;
  }

  if (triggerEventInfo) {
    return <TriggerMessage info={triggerEventInfo} actions={actions} />;
  }

  // A `/command` message used to return early here as a bordered card with a
  // terminal icon and its args in muted 12px underneath. That card was the
  // whole complaint: the composer draws the command as an inline chip leading
  // the sentence (`composer/editor/mention-node.ts`), and sending the message
  // swapped it for different chrome, a different type scale, and — because the
  // branch returned before the main path — silently dropped the message's
  // attachments. A command is now just a message whose first token is a chip,
  // so it falls through to the one bubble below.

  // A message row: the row draws the author and the time, so the message is
  // its text, left-aligned and unboxed, with its files under it.
  if (rows) {
    return (
      <div className="flex w-full min-w-0 flex-col items-start gap-1.5">
        {(bodyText || quotedPieces || effectiveCommandInfo) && (
          <div className={cn(MESSAGE_TEXT_CLASS, 'w-full min-w-0 whitespace-pre-wrap wrap-anywhere select-text')}>
            {quotedPieces ? (
              <QuotedMessageBody pieces={quotedPieces} renderText={renderQuotedRun} />
            ) : (
              <>
                {commandLead}
                {renderSegments(segments)}
              </>
            )}
          </div>
        )}
        {(allAttachments.length > 0 || uploadStatus?.state === 'failed') && (
          <MessageAttachments
            attachments={allAttachments}
            status={uploadStatus}
            onOpenPastedContent={onOpenPastedContent}
          />
        )}
        {systemNotifications.length > 0 && !effectiveCommandInfo && (
          <div className="flex w-full flex-col gap-1.5">
            {withContentKeys(systemNotifications, (n) => `mixed-${n.tag}`).map(({ key, item }) => (
              <SystemNotificationCard key={key} notification={item} />
            ))}
          </div>
        )}
        {actions}
      </div>
    );
  }

  return (
    // The whole message is ONE right-aligned column capped at 80%, so the
    // bubble, its attachments and its actions all hang off the same rail and
    // wrap against the same edge. The old root was a full-width stretching
    // column, which is why attachments spanned the transcript on the far left
    // while the bubble sat right.
    // A plan is the one thing that overrides the cap: a checklist reads as a
    // panel, not as something trailing off the end of a sentence.
    <div
      className={cn(
        'ml-auto flex w-full flex-col items-end gap-2 self-end',
        // The bubble hugs its own text (`w-fit`), so lifting the cap widens
        // ONLY the plan card — the message itself does not stretch.
        showPlan ? 'max-w-full' : 'max-w-[80%]',
      )}
    >
      {/* A member author is the avatar above the bubble; another session's
          agent has no face, so it keeps the named label. */}
      {showAuthor && author?.kind === 'session' && <MessageAuthorLabel author={author} />}
      {/* A kept failed send with no files still states its failure, with Retry. */}
      {(allAttachments.length > 0 || uploadStatus?.state === 'failed') && (
        <MessageAttachments
          attachments={allAttachments}
          status={uploadStatus}
          onOpenPastedContent={onOpenPastedContent}
        />
      )}

      {/* Never for a command: its text is the expanded template, and a skill
          body split into `<overview>`, `<when-to-load>`, … sections drew one
          card per section above the chip. */}
      {systemNotifications.length > 0 && !effectiveCommandInfo && (
        <div className="mt-1 flex w-full flex-col gap-1.5">
          {withContentKeys(systemNotifications, (n) => `mixed-${n.tag}`).map(({ key, item }) => (
            <SystemNotificationCard key={key} notification={item} />
          ))}
        </div>
      )}

      {/* No text means no bubble. Attach a file and send with nothing typed and
          the bubble used to render anyway — a padded surface with nothing in
          it, hanging under the attachments. The attachments ARE the message. */}
      {(bodyText || quotedPieces || effectiveCommandInfo) && (
        <MessageSenderAbove
          sender={showAuthor && author?.kind === 'member' ? author : null}
          reserve={showAuthor && !author}
        >
          <UserMessageBubble
            tail={showAuthor && author?.kind !== 'session'}
            canExpand={canExpand}
            expanded={expanded}
            onToggle={() => setExpanded(!expanded)}
            textId={`${message.message_id}-text`}
            textRef={textRef}
            quoted={Boolean(quotedPieces)}
          >
            {quotedPieces ? (
              <QuotedMessageBody pieces={quotedPieces} renderText={renderQuotedRun} />
            ) : (
              (bodyText || effectiveCommandInfo) && (
                <>
                  {commandLead}
                  {renderSegments(segments)}
                </>
              )
            )}
          </UserMessageBubble>
        </MessageSenderAbove>
      )}
      {/* Sent-at and the hover actions are ONE row, sitting directly
          under the bubble they describe — notification cards below are separate
          objects and must not come between a message and its own meta. */}
      {actions}

      {/* The plan, last — closest to the assistant work it governs.
          MOBILE only (a host with `TranscriptPlanContext` draws it after the response): `session-chat` nulls the anchor on every desktop width
          (`usePlanInChat` -> `chatPlanAnchorId`), where the Easy panel's Plan
          card draws it instead. Under 768px there is no panel column, so this
          is the only surface session todos have — `session-chat` drops every
          `todowrite` part before segmentation, so without it the plan renders
          nowhere and reads as "no plan was made".
          `w-full` because the column is `items-end`: a checklist is a panel
          across the column, not something trailing off a sentence. */}
      {showPlan && (
        <div className="w-full">
          <PlanCard sessionId={sessionId} />
        </div>
      )}
    </div>
  );
});
