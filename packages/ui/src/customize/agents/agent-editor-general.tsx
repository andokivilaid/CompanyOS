'use client';

/**
 * The one agent editor's General row: the agent's name, description and
 * one line of fact, then its switches (Properties). Everything else has its
 * own row in the nav: Instructions, People, Channels, Files, Identity. With
 * `kortix_v2_ux` on (`simple`) Properties also holds the sandbox environment
 * (`environment`).
 *
 *   ┌ ▣  Scout                                   [Edit] ┐
 *   │    Finds leads and drafts the first email.        │
 *   │    Team agent · In sidebar                        │
 *   └ Properties (Enabled, In sidebar, Space) · Source  ┘
 *
 * `simple` has no Source group: where the agent is saved is not a setting. Its
 * Message color row opens the color picker; the color paints the person's own messages
 * in the agent's chat (`agentBubbleStyle`).
 *
 * Edit turns the name,
 * description and color into fields in place; they write the editor's draft,
 * so the Save bar saves them with everything else.
 */

import type { AgentConfigBlock, BotAvatar, ProjectConfigSummary } from '@kortix/sdk';
import { isMyKortixAgentName } from '@kortix/shared';
import { PencilSimpleIcon } from '@phosphor-icons/react';
import { type KeyboardEvent, type ReactNode, useState } from 'react';

import { useTranslations } from '../../i18n';
import { DitherFade } from '../../internal/components/dither-fade';
import { cn } from '../../internal/lib/utils';
import { Input } from '../../primitives/input';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { PixelBotPicker } from '../../internal/components/pixel-bot';
import { EditorSectionStyleProvider, SettingRow } from '../sections/view/agent-editor-primitives';
import type { AgentDraft } from '../sections/view/agent-editor';
import { type AgentLook, agentMessageColor, withAvatar, withMessageColor } from '../../internal/lib/agent-bubble';
import { AgentColorPicker } from './agent-color-picker';
import { AgentColorField, OverviewSettings } from './agent-overview';
import { AgentFileScopeSection } from './agent-file-scope-section';
import { MyKortixGeneralInfo } from './my-kortix-general-info';

type Agent = ProjectConfigSummary['agents'][number];

/** `BOT_LIMITS` / `AGENT_TITLE_MAX_LENGTH` in `@kortix/api-contract`. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;

/** The agent's name as the editor shows it: the draft's `title`, else the served title, else the slug's display name. */
export function draftTitle(block: AgentConfigBlock): string | undefined {
  const title = (block as { title?: unknown }).title;
  return typeof title === 'string' ? title : undefined;
}

export function AgentGeneral({
  projectId,
  agent,
  config,
  block,
  name,
  editor,
  canEditIdentity,
  canEditSettings,
  builtin,
  onAvatarSave,
  onDelete,
  deleteBlocked,
  showSpace,
  sourcePath,
  simple = false,
  environment,
  review,
}: {
  projectId: string;
  agent: Agent;
  config: ProjectConfigSummary;
  /** The draft (an editor) or the served block (a reader). */
  block: AgentConfigBlock;
  /** The agent's display name, from the draft. */
  name: string;
  editor: AgentDraft;
  /** Name, description and color write the draft (config and Bot saves alike). */
  canEditIdentity: boolean;
  /** Enabled, In sidebar and Space write the draft: only the kortix.yaml save carries them. */
  canEditSettings: boolean;
  builtin: boolean;
  /** Save an avatar pick at once, without the Save bar. */
  onAvatarSave?: (avatar: BotAvatar | undefined, color: string | undefined) => void;
  /** Ask for the agent to be deleted (a kortix.yaml writer, never a built-in agent). */
  onDelete?: () => void;
  /** Why the agent cannot be deleted now. */
  deleteBlocked?: string;
  /** Kept for callers; the General page no longer shows it. */
  meta?: string;
  showSpace: boolean;
  sourcePath: string;
  /** The editor with `kortix_v2_ux` on. */
  simple?: boolean;
  /** The environment rows (`EnvironmentRows`), in Properties. Only a kortix.yaml writer gets them. */
  environment?: ReactNode;
  review?: ReactNode;
}) {
  const t = useTranslations('agentSettings.general');
  const tSimple = useTranslations('sessionSimple');
  const tMyKortix = useTranslations('botPage.myKortix');
  const tTabs = useTranslations('agentEditor.tabs');
  // My Kortix's page says what My Kortix is, in plain words, as its one description.
  const explainMyKortix = builtin && isMyKortixAgentName(agent.name);
  const showMyKortixInfo = explainMyKortix && simple;
  const description = editor.oc.description ?? block.behavior?.description ?? agent.description ?? '';
  const color = editor.oc.color ?? undefined;
  const avatar = editor.oc.avatar ?? undefined;

  const look = { color, avatar };
  const setLook = (next: AgentLook) => {
    editor.setOc('avatar', next.avatar);
    editor.setOc('color', next.color);
    onAvatarSave?.(next.avatar, next.color);
  };
  const handleAvatarChange = (next: BotAvatar) => setLook(withAvatar(agent.name, look, next));
  const handleAvatarReset = () => setLook(withAvatar(agent.name, look, undefined));

  const handleColorChange = (nextColor: string | undefined) => {
    editor.setOc('color', nextColor);
    if (avatar) {
      const updated: BotAvatar = { ...avatar };
      if (nextColor) updated.color = nextColor;
      else delete updated.color;
      editor.setOc('avatar', updated);
    }
  };

  const sections = (
    <>
      {review}
      <AgentFileScopeSection projectId={projectId} agentName={agent.name} agentLabel={name} />
    </>
  );

  return (
    <EditorSectionStyleProvider value={simple ? 'flush' : 'panel'}>
      <div className={cn('mx-auto flex w-full max-w-3xl flex-col', simple ? 'gap-4' : 'gap-10')}>
        <IdentityHero
          slug={agent.name}
          name={name}
          nameValue={draftTitle(block) ?? name}
          color={color}
          avatar={avatar}
          builtin={builtin}
          editable={canEditIdentity}
          compact={simple}
          onName={(next) => editor.set('title' as keyof AgentConfigBlock, next as never)}
          onAvatar={handleAvatarChange}
          onResetAvatar={handleAvatarReset}
        />

        {showMyKortixInfo ? (
          <MyKortixGeneralInfo projectId={projectId} />
        ) : explainMyKortix ? (
          <p className="text-muted-foreground text-sm text-pretty">{tSimple('myKortixExplained')}</p>
        ) : builtin ? (
          <p className="text-muted-foreground text-sm text-pretty">{t('builtinNote', { name })}</p>
        ) : (
          // A link to the old Workspace row (`?tab=workspace`) scrolls to the environment row.
          <OverviewSettings
            agent={agent}
            config={config}
            block={block}
            editor={canEditSettings ? editor : undefined}
            showSpace={showSpace}
            sourcePath={sourcePath}
            projectId={projectId}
            identityElsewhere
            simple={simple}
            environment={environment}
            sections={sections}
            onDelete={onDelete}
            deleteBlocked={deleteBlocked}
            identityRows={
              <>
                <SettingRow label={t('description')}>
                  {canEditIdentity ? (
                    <Input
                      autoComplete="off"
                      aria-label={t('description')}
                      placeholder={t('descriptionPlaceholder')}
                      value={description}
                      maxLength={DESCRIPTION_MAX}
                      onChange={(event) => editor.setOc('description', event.target.value.replace(/\n/g, ' ') || undefined)}
                    />
                  ) : (
                    <p className={cn('text-sm text-pretty sm:text-right', description ? 'text-foreground' : 'text-muted-foreground')}>
                      {description || t('noDescription')}
                    </p>
                  )}
                </SettingRow>
                {canEditIdentity && simple ? (
                  <SettingRow inline label={tTabs('messageColor')}>
                    {/* Saves at once, as an avatar pick does. */}
                    <AgentColorPicker
                      value={agentMessageColor(agent.name, look)}
                      avatarColor={agentMessageColor(agent.name, { avatar: withMessageColor(agent.name, look, undefined).avatar })}
                      onChange={(next) => setLook(withMessageColor(agent.name, look, next))}
                    />
                  </SettingRow>
                ) : canEditIdentity ? (
                  <SettingRow label={tTabs('color')} help={tTabs('colorHelp')}>
                    <AgentColorField value={color} onChange={handleColorChange} />
                  </SettingRow>
                ) : null}
              </>
            }
          />
        )}
        {/* With the simple editor, an agent's own page puts them before its danger zone. */}
        {simple && !builtin ? null : sections}
      </div>
    </EditorSectionStyleProvider>
  );
}

/**
 * The agent's face: its avatar large in a card, its name in a pill under it.
 * A click on the avatar opens the avatar picker. A click on the name turns
 * the pill into a field in place; Enter, Escape or a click away closes it.
 * The field writes the draft at once, so nothing here saves on its own.
 * Description and color are rows of Properties below.
 */
export function IdentityHero({
  slug,
  name,
  nameValue,
  color,
  avatar,
  builtin,
  editable,
  compact = false,
  onName,
  onAvatar,
  onResetAvatar,
}: {
  slug: string;
  /** The name to show: trimmed, never blank. */
  name: string;
  /** The name field's value: the draft as typed, so a space or an empty field stays. */
  nameValue: string;
  color: string | undefined;
  avatar?: BotAvatar | undefined;
  builtin: boolean;
  editable: boolean;
  /** The dialog's page: a smaller mark, close to its name. */
  compact?: boolean;
  onName: (next: string) => void;
  onAvatar?: (next: BotAvatar) => void;
  onResetAvatar?: () => void;
}) {
  const t = useTranslations('agentSettings.general');
  const [editing, setEditing] = useState(false);
  const heroMark = (
    <BotMarkTile
      bot={{ bot_id: slug, color: color ?? null, avatar: avatar ?? null, builtin }}
      size={compact ? 28 : 42}
      tile={compact ? 72 : 112}
      interactive={!builtin}
    />
  );
  const canPickAvatar = editable && !builtin && Boolean(onAvatar);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault();
      setEditing(false);
    }
  };

  return (
    <div className={cn('bg-secondary relative isolate flex flex-col items-center overflow-hidden rounded-xl px-6 sm:-mx-4', compact ? 'gap-1 py-10 sm:py-20' : 'gap-4 pt-10 pb-8')} data-testid="agent-identity">
      <DitherFade />
      {canPickAvatar && onAvatar ? (
        <PixelBotPicker slug={slug} color={color} avatar={avatar} onChange={onAvatar} onReset={onResetAvatar} align="center">
          <button
            type="button"
            aria-label={t('changeAvatar')}
            title={t('changeAvatar')}
            className="focus-visible:ring-ring flex cursor-pointer rounded-xl transition-transform duration-fast ease-out focus-visible:outline-none focus-visible:ring-2 active:scale-[0.96]"
          >
            {heroMark}
          </button>
        </PixelBotPicker>
      ) : (
        heroMark
      )}
      {editing ? (
        <input
          autoFocus
          autoComplete="off"
          aria-label={t('name')}
          placeholder={t('namePlaceholder')}
          value={nameValue}
          maxLength={NAME_MAX}
          size={Math.max(8, nameValue.length + 1)}
          onChange={(event) => onName(event.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => setEditing(false)}
          className="bg-background text-foreground placeholder:text-muted-foreground focus-visible:ring-ring h-9 max-w-full rounded-lg px-3 text-center text-base font-medium outline-none focus-visible:ring-2"
        />
      ) : editable ? (
        <button
          type="button"
          onClick={() => setEditing(true)}
          aria-label={t('edit')}
          className="group/name hover:bg-background/60 focus-visible:ring-ring flex h-9 max-w-full cursor-pointer items-center gap-1.5 rounded-lg px-3 transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2"
        >
          <span className="text-foreground truncate text-base font-medium">{name}</span>
          <PencilSimpleIcon className="text-muted-foreground group-hover/name:text-foreground size-3.5 shrink-0 transition-colors duration-fast" />
        </button>
      ) : (
        <h2 className="text-foreground truncate px-3 text-base font-medium">{name}</h2>
      )}
    </div>
  );
}
