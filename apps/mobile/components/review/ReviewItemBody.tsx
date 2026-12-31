/**
 * The per-kind body of the review detail sheet, moved out of
 * `ReviewDetailSheet` (KRTX-1292) so the sheet keeps the verdict machinery and
 * this file keeps the content. `ReviewBody` renders approval, decision,
 * output, batch and change bodies; the change's Files rows push their diff in
 * the sheet itself (`ReviewFileDiff`). A change's What changed lists its
 * outputs as file rows (`change-outputs.ts`, web parity); a row previews the
 * file full screen through `onPreviewOutput`.
 */
import * as React from 'react';
import { View } from 'react-native';
import type { ReviewItem, ReviewVerdict } from '@kortix/sdk';
import { useTranslation } from 'react-i18next';

import { fileStatusMeta } from '@/components/diff/PatchDiffView';
import { FileGlyph } from '@/components/files/file-icons';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { SelectableMarkdownText } from '@/components/kortix/selectable-markdown';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { Skeleton } from '@/components/ui/skeleton';
import { Icon } from '@/components/ui/icon';
import { ClockIcon, LinkIcon } from '@/lib/icons';
import { Text } from '@/components/ui/text';
import type { ChangeRequestDiff } from '@/lib/projects/projects-client';
import { changeRequestWebUrl, splitFilePath } from '@/lib/review/review-detail';
import { changeOutputs, type ChangeOutputRow } from '@/lib/review/change-outputs';
import { formatApprovalExpiresIn } from '@/lib/review/review-meta';
import { askedAnchorLine } from '@/lib/review/review-v2';
import mobileType from '@/lib/ui/type-scale.json';
import { MONO_FONT_FAMILY } from '@/lib/utils/mono-font';
import { openExternalLink, openLink } from '@/lib/utils/open-link';
import { THEME } from '@/lib/utils/theme';
import { isSafeExternalLink } from '@/lib/markdown/safe-link';

/** Files listed before "N more files": the rest are one tap away on the web. */
const MAX_FILE_ROWS = 50;
const BODY_STYLE = { fontFamily: 'Roobert-Regular', ...mobileType.body } as const;
const MUTED_STYLE = { fontFamily: 'Roobert-Regular', fontSize: 14, lineHeight: 20 } as const;
const CODE_STYLE = { fontFamily: MONO_FONT_FAMILY, fontSize: 14, lineHeight: 20 } as const;

function SelectableCode({ children, isDark }: { children: string; isDark: boolean }) {
  const theme = THEME[isDark ? 'dark' : 'light'];
  return (
    <View className="rounded-sm bg-muted px-1.5 py-1">
      <MarkdownText selectable style={[CODE_STYLE, { color: theme.foreground }]}>
        {children}
      </MarkdownText>
    </View>
  );
}

function Section({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <View className="gap-2 px-2">
      {title ? <Text variant="muted">{title}</Text> : null}
      {children}
    </View>
  );
}

function Lines({ lines, isDark }: { lines: string[]; isDark: boolean }) {
  const theme = THEME[isDark ? 'dark' : 'light'];
  return (
    <View className="gap-1">
      {lines.map((line, index) => (
        <MarkdownText key={`${index}-${line}`} selectable style={[BODY_STYLE, { color: theme.foreground }]}>
          {line}
        </MarkdownText>
      ))}
    </View>
  );
}

/** "Expires in 3h" while the call waits; under one hour a clock glyph in the
 *  warning accent leads it (an accent paints a glyph, never text). The reason
 *  once it expired. Nothing for a call with no expiry. */
function ApprovalExpiry({ item }: { item: ReviewItem }) {
  if (item.status === 'expired') {
    return (
      <Section>
        <Text variant="muted">This approval expired. Ask the agent to request it again.</Text>
      </Section>
    );
  }
  const left =
    item.status === 'needs_you' || item.status === 'waiting'
      ? formatApprovalExpiresIn(item.expiresAt)
      : null;
  if (!left) return null;
  return (
    <Section>
      <View className="flex-row items-center gap-1.5">
        {left.soon ? <Icon as={ClockIcon} size={14} className="text-kortix-orange" /> : null}
        <Text variant="muted">Expires in {left.time}</Text>
      </View>
    </Section>
  );
}

interface ChangeFilesProps {
  diff: ChangeRequestDiff | undefined;
  diffLoading: boolean;
  diffFailed: boolean;
  onRetryDiff: () => void;
  onOpenFile: (path: string) => void;
  /**
   * Opens an output full screen at the change's head
   * (`ChangeOutputPreviewSheet`). Omit where there is no preview: a "What
   * changed" row then opens the file's diff.
   */
  onPreviewOutput?: (path: string) => void;
  isDark: boolean;
}

export function ReviewBody({
  projectId,
  item,
  onAnswer,
  actionable,
  ...files
}: {
  projectId: string;
  item: ReviewItem;
  onAnswer: (item: ReviewItem, verdict: ReviewVerdict, text?: string) => void;
  actionable: boolean;
} & ChangeFilesProps) {
  const theme = THEME[files.isDark ? 'dark' : 'light'];
  switch (item.kind) {
    case 'change':
      return <ChangeBody projectId={projectId} item={item} {...files} />;
    case 'approval':
      return (
        <>
          <ApprovalExpiry item={item} />
          {item.detail.actions.map((action) => (
            // One action: the sheet title already names it.
            <Section key={action.id} title={action.title === item.title ? undefined : action.title}>
              <MarkdownText selectable style={[MUTED_STYLE, { color: theme.mutedForeground }]}>
                {action.consequence}
              </MarkdownText>
              {action.previewAuthorized !== false && action.approvalContext ? (
                <MarkdownText selectable style={[BODY_STYLE, { color: theme.foreground }]}>
                  {action.approvalContext}
                </MarkdownText>
              ) : null}
              {action.previewAuthorized !== false && action.resolvedPreview ? (
                <SelectableCode isDark={files.isDark}>
                  {JSON.stringify(action.resolvedPreview, null, 2)}
                </SelectableCode>
              ) : null}
              {action.previewAuthorized !== false && action.resolvedError ? (
                <Text variant="muted">
                  Couldn't load the draft. Review the agent's description carefully.
                </Text>
              ) : null}
              {action.previewAuthorized === false ? (
                <Text variant="muted">You do not have access to this call's arguments.</Text>
              ) : action.argsPreview.length === 0 ? (
                <Text variant="muted">
                  {action.reviewComplete === false && !action.resolvedPreview
                    ? 'No reviewable preview was recorded. You can deny this request.'
                    : 'No arguments.'}
                </Text>
              ) : (
                <View className="gap-2">
                  {action.argsPreview.map((arg) => (
                    <View key={arg.key} className="gap-0.5">
                      <Text variant="small">{arg.key}</Text>
                      <SelectableCode isDark={files.isDark}>{arg.value}</SelectableCode>
                    </View>
                  ))}
                </View>
              )}
            </Section>
          ))}
        </>
      );
    case 'decision':
      return (
        <>
          {/* The sheet title is the question when the agent sent no separate one. */}
          {item.detail.question !== item.title || item.detail.context ? (
            <Section>
              {item.detail.question !== item.title ? (
                <MarkdownText selectable style={[BODY_STYLE, { color: theme.foreground }]}>
                  {item.detail.question}
                </MarkdownText>
              ) : null}
              {item.detail.context ? (
                <MarkdownText selectable style={[MUTED_STYLE, { color: theme.mutedForeground }]}>
                  {item.detail.context}
                </MarkdownText>
              ) : null}
            </Section>
          ) : null}
          <SettingsGroup>
            {item.detail.options.map((option) => (
              <SettingsRow
                key={option.id}
                label={option.recommended ? `${option.label} (recommended)` : option.label}
                multiline
                right={null}
                onPress={
                  actionable ? () => onAnswer(item, 'answer', option.label) : undefined
                }
              />
            ))}
          </SettingsGroup>
        </>
      );
    case 'output':
      return (
        <>
          <Section title={item.detail.artifactLabel}>
            <MarkdownText selectable style={[BODY_STYLE, { color: theme.foreground }]}>
              {item.detail.note}
            </MarkdownText>
            {item.detail.preview ? (
              <SelectableCode isDark={files.isDark}>{item.detail.preview}</SelectableCode>
            ) : null}
          </Section>
          {/* An agent-supplied link: only a safe external URL becomes a row. */}
          {isSafeExternalLink(item.detail.previewUrl) ? (
            <SettingsGroup>
              <SettingsRow
                label="Open preview"
                external
                onPress={() => openExternalLink(item.detail.previewUrl)}
              />
            </SettingsGroup>
          ) : null}
        </>
      );
    case 'batch':
      return (
        <>
          <Section title="Summary">
            <MarkdownText selectable style={[BODY_STYLE, { color: theme.foreground }]}>
              {item.detail.note}
            </MarkdownText>
          </Section>
          <SettingsGroup>
            {item.detail.children.map((child) => (
              <SettingsRow
                key={child.id}
                label={child.title}
                multiline
                value={child.status === 'done' ? 'Done' : 'Needs review'}
              />
            ))}
          </SettingsGroup>
        </>
      );
  }
}

function ChangeBody({
  projectId,
  item,
  diff,
  diffLoading,
  diffFailed,
  onRetryDiff,
  onOpenFile,
  onPreviewOutput,
  isDark,
}: {
  projectId: string;
  item: Extract<ReviewItem, { kind: 'change' }>;
} & ChangeFilesProps) {
  const { t } = useTranslation();
  const theme = THEME[isDark ? 'dark' : 'light'];
  const { detail } = item;
  const files = diff?.files ?? [];
  const shown = files.slice(0, MAX_FILE_ROWS);
  // The outputs: what the agent reported, else the files the change adds.
  const outputs = changeOutputs(detail, diff?.files ?? detail.advanced.files);
  const previewUrl = isSafeExternalLink(detail.previewUrl) ? detail.previewUrl : undefined;
  const checked = [...(detail.checked ?? []), ...detail.verification.map((check) => check.label)];
  return (
    <>
      {outputs.notes.length > 0 || outputs.rows.length > 0 || previewUrl ? (
        <Section title={t('review.outputs.whatChanged')}>
          {outputs.notes.length > 0 ? (
            // The agent's report as markdown: selectable, no GenUI.
            <SelectableMarkdownText isDark={isDark} allowGenui={false}>
              {outputs.notes.join('\n')}
            </SelectableMarkdownText>
          ) : null}
          {outputs.rows.length > 0 || previewUrl ? (
            <SettingsGroup>
              {outputs.rows.map((row) => (
                <OutputRow key={row.path} row={row} onPreview={onPreviewOutput} onShowDiff={onOpenFile} />
              ))}
              {previewUrl ? (
                <SettingsRow
                  icon={LinkIcon}
                  label={t('review.outputs.openPreview')}
                  value={hostOf(previewUrl)}
                  external
                  dense
                  onPress={() => openExternalLink(previewUrl)}
                />
              ) : null}
            </SettingsGroup>
          ) : null}
          {outputs.more > 0 ? (
            <Text variant="muted">{t('review.outputs.moreFiles', { count: outputs.more })}</Text>
          ) : null}
        </Section>
      ) : null}
      {detail.impact ? (
        <Section title="Impact">
          <MarkdownText selectable style={[BODY_STYLE, { color: theme.foreground }]}>
            {detail.impact}
          </MarkdownText>
        </Section>
      ) : null}
      {detail.conflicts && detail.conflicts.length > 0 ? (
        <Section title="Conflicts">
          <Lines lines={detail.conflicts} isDark={isDark} />
        </Section>
      ) : null}
      {checked.length > 0 ? (
        <Section title={t('review.outputs.checked')}>
          <Lines lines={checked} isDark={isDark} />
        </Section>
      ) : null}
      {detail.requestedChanges && detail.requestedChanges.length > 0 ? (
        <Section title="Requested changes">
          <View className="gap-2">
            {detail.requestedChanges.map((change, index) => (
              <View key={`${index}-${change.at ?? change.text}`} className="gap-1">
                <MarkdownText selectable style={[BODY_STYLE, { color: theme.foreground }]}>
                  {change.text}
                </MarkdownText>
                {(change.anchors ?? []).map((anchor, at) => (
                  <View key={at} className="pl-3">
                    <Text className="text-sm">{askedAnchorLine(anchor, t)}</Text>
                    <MarkdownText selectable style={[MUTED_STYLE, { color: theme.mutedForeground }]}>
                      {anchor.note}
                    </MarkdownText>
                  </View>
                ))}
              </View>
            ))}
          </View>
        </Section>
      ) : null}
      {detail.crId ? (
        // The changed files, no diff drawn: a row pushes that file's diff.
        diffLoading ? (
          <View className="gap-2">
            <Skeleton className="h-12 w-full rounded-xl" />
            <Skeleton className="h-12 w-full rounded-xl" />
          </View>
        ) : diffFailed ? (
          <SettingsGroup title="Files">
            <SettingsRow label="The changes did not load" value="Retry" right={null} onPress={onRetryDiff} />
          </SettingsGroup>
        ) : files.length > 0 ? (
          <SettingsGroup title="Files">
            {shown.map((file) => {
              const { name, dir } = splitFilePath(file.path);
              const meta = fileStatusMeta(file.status, isDark);
              return (
                <SettingsRow
                  key={file.path}
                  leading={<Icon as={meta.icon} size={18} color={meta.color} />}
                  label={name}
                  description={dir || undefined}
                  value={`+${file.additions} −${file.deletions}`}
                  dense
                  accessibilityLabel={`${file.path}, ${file.additions} added, ${file.deletions} removed`}
                  onPress={() => onOpenFile(file.path)}
                />
              );
            })}
            {files.length > shown.length ? (
              <SettingsRow
                label={`${files.length - shown.length} more files on the web`}
                external
                dense
                onPress={() => void openLink(changeRequestWebUrl(projectId, item)).catch(() => {})}
              />
            ) : null}
          </SettingsGroup>
        ) : null
      ) : null}
    </>
  );
}

/** The folder beside an output's name stays this narrow; the name keeps the rest. */
const FOLDER_MAX_WIDTH = 140;

/** "https://preview.example.com/x" → "preview.example.com". */
function hostOf(url: string): string {
  const match = /^https?:\/\/([^/?#]+)/i.exec(url);
  return match ? match[1] : url;
}

/**
 * One output: the type glyph, the name, its folder muted beside it, and what
 * the agent says about it under them. A tap previews the file at the change's
 * head; with no preview it opens the file's diff. A deleted file, or one the
 * diff does not hold, opens the diff or nothing.
 */
function OutputRow({
  row,
  onPreview,
  onShowDiff,
}: {
  row: ChangeOutputRow;
  onPreview?: (path: string) => void;
  onShowDiff: (path: string) => void;
}) {
  const { t } = useTranslation();
  const { name, dir } = splitFilePath(row.path);
  const target = row.target;
  const onPress = target
    ? !row.deleted && onPreview
      ? () => onPreview(target)
      : () => onShowDiff(target)
    : undefined;
  return (
    <SettingsRow
      leading={<FileGlyph name={name} size={20} />}
      label={name}
      labelAccessory={
        dir ? (
          // The folder's end is the part that tells two folders apart.
          <Text variant="muted" numberOfLines={1} ellipsizeMode="head" style={{ maxWidth: FOLDER_MAX_WIDTH }}>
            {dir}
          </Text>
        ) : undefined
      }
      description={row.description}
      dense
      right={onPress ? undefined : null}
      accessibilityLabel={
        onPress && !row.deleted && onPreview ? t('review.outputs.previewFile', { name: row.path }) : row.path
      }
      onPress={onPress}
    />
  );
}
