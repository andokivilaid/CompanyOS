'use client';

import { PROJECT_GLYPH_COLORS, PROJECT_GLYPH_GROUPS, type BotAvatar, type PixelBotShapeId } from '@kortix/shared';
import { CheckIcon, MagnifyingGlassIcon, ShuffleIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { Button } from '../../../../primitives/button';
import { Input } from '../../../../primitives/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../../../primitives/popover';
import { Tabs, TabsList, TabsTrigger } from '../../../../primitives/tabs';
import { glyphFace, loadGlyphPaths } from '../../../../primitives/glyph-face';
import {
  COLOR_DOT,
  COLOR_DOT_RAINBOW,
  CustomColor,
  DOT_SELECTED,
  PRESET_HEX,
  SWATCH,
  matchesSearch,
} from '../../../../primitives/glyph-picker';
import { useTranslations } from '../../../../i18n';
import { cn } from '../../../lib/utils';
import {
  PIXEL_BOT_ICON_FRAME_SHELLS,
  PIXEL_BOT_SHELLS,
  resolvePixelBotConfig,
  type ResolvedPixelBotConfig,
} from '../core';
import { PixelBotAvatar } from './PixelBotAvatar';

type PickerTab = 'characters' | 'icons';

const TILE_CLASS =
  'flex cursor-pointer items-center justify-center rounded-lg transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The avatar picker: two tabs and one color row.
 *
 * - `Characters`: all 40 pixel shells, each drawn in the current color.
 * - `Icons`: a searchable icon grid shown on one of 6 frame shells.
 * - The color row under both tabs, with a custom color well at its end.
 *
 * Shuffle picks a random shell and color. Every pick writes `onChange` at once.
 */
export function PixelBotCustomizer({
  slug,
  color,
  avatar,
  onChange,
  onClose,
  className,
}: {
  slug: string;
  color?: string | null;
  avatar?: BotAvatar | null;
  /** Emits the updated `BotAvatar` (its `color` included). */
  onChange: (next: BotAvatar) => void;
  /** Kept for callers; the picker has no reset control. */
  onReset?: () => void;
  /** Shows a close button in the header. */
  onClose?: () => void;
  className?: string;
}) {
  const t = useTranslations('pixelBot');
  const resolved: ResolvedPixelBotConfig = useMemo(
    () => resolvePixelBotConfig(slug, color, avatar),
    [slug, color, avatar],
  );

  const [tab, setTab] = useState<PickerTab>(resolved.displayMode === 'icon' ? 'icons' : 'characters');
  const [iconQuery, setIconQuery] = useState('');
  const [phosphorPaths, setPhosphorPaths] = useState<Readonly<Record<string, string>> | null>(null);

  // Load the Phosphor paths only when the Icons tab opens.
  useEffect(() => {
    if (tab !== 'icons' || phosphorPaths) return;
    let alive = true;
    void loadGlyphPaths().then((loaded) => {
      if (alive) setPhosphorPaths(loaded);
    });
    return () => {
      alive = false;
    };
  }, [tab, phosphorPaths]);

  const patch = (updates: Partial<BotAvatar>) => {
    onChange({
      kind: 'pixel-bot',
      shape: resolved.shape,
      color: resolved.color,
      finish: resolved.finish,
      grid_size: resolved.gridSize,
      led_color: resolved.ledColor,
      display_mode: resolved.displayMode,
      eye_style: resolved.eyeStyle,
      work_style: resolved.workStyle,
      icon_name: resolved.iconName,
      ...avatar,
      ...updates,
    });
  };

  const normalizedQuery = iconQuery.trim().toLowerCase();

  // The workspace icon catalogue (`PROJECT_GLYPH_GROUPS`), in its groups: every
  // glyph the screen can draw on the LED grid (one with a loaded path).
  const iconGroups = useMemo(() => {
    if (!phosphorPaths) return [];
    return PROJECT_GLYPH_GROUPS.map((group) => ({
      label: group.label,
      names: (group.names as readonly string[]).filter(
        (name) => Object.hasOwn(phosphorPaths, name) && matchesSearch(name, normalizedQuery),
      ),
    })).filter((group) => group.names.length > 0);
  }, [phosphorPaths, normalizedQuery]);

  const [customColorOpen, setCustomColorOpen] = useState(false);
  const presetMatch = PROJECT_GLYPH_COLORS.find((preset) => PRESET_HEX[preset] === resolved.color.toLowerCase());

  const handleShuffle = () => {
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
    const color = PRESET_HEX[pick(PROJECT_GLYPH_COLORS)];
    if (tab === 'icons') {
      patch({ shape: pick(PIXEL_BOT_ICON_FRAME_SHELLS).id, color, display_mode: 'icon' });
    } else {
      patch({ shape: pick(PIXEL_BOT_SHELLS).id, color, display_mode: 'eyes' });
    }
  };

  const shellAvatar = (shape: PixelBotShapeId, mode: 'eyes' | 'icon'): BotAvatar => ({
    ...avatar,
    kind: 'pixel-bot',
    shape,
    color: resolved.color,
    finish: resolved.finish,
    grid_size: 24,
    led_color: resolved.ledColor,
    display_mode: mode,
    eye_style: resolved.eyeStyle,
    icon_name: resolved.iconName,
  });

  const pickIcon = (name: string) => {
    const keepFrame = PIXEL_BOT_ICON_FRAME_SHELLS.some((frame) => frame.id === resolved.shape);
    patch({
      display_mode: 'icon',
      icon_name: name,
      ...(keepFrame ? {} : { shape: PIXEL_BOT_ICON_FRAME_SHELLS[0]!.id }),
    });
  };

  const iconButton = (key: string, label: string, glyph: ReactNode) => {
    const active = resolved.displayMode === 'icon' && resolved.iconName === key;
    return (
      <button
        key={key}
        type="button"
        aria-pressed={active}
        aria-label={label}
        title={label}
        onClick={() => pickIcon(key)}
        className={cn(
          TILE_CLASS,
          'size-8',
          active ? 'bg-active text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
        )}
      >
        {glyph}
      </button>
    );
  };

  return (
    <div className={cn('flex w-full flex-col', className)} data-testid="pixel-bot-customizer">
      <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-2">
        <Tabs value={tab} onValueChange={(v) => setTab(v as PickerTab)}>
          <TabsList type="secondary" size="sm">
            <TabsTrigger value="characters">{t('characters')}</TabsTrigger>
            <TabsTrigger value="icons">{t('icons')}</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex items-center gap-0.5">
          <Button type="button" size="icon-sm" variant="ghost" aria-label={t('shuffle')} title={t('shuffle')} onClick={handleShuffle}>
            <ShuffleIcon className="size-4" />
          </Button>
          {onClose ? (
            <Button type="button" size="icon-sm" variant="ghost" aria-label={t('close')} title={t('close')} onClick={onClose}>
              <XIcon className="size-4" />
            </Button>
          ) : null}
        </div>
      </div>

      {tab === 'characters' ? (
        <div
          className="grid max-h-[232px] grid-cols-6 gap-1 overflow-y-auto px-3 pb-2"
          role="radiogroup"
          aria-label={t('characterShape')}
        >
          {PIXEL_BOT_SHELLS.map((sh) => {
            const selected = resolved.displayMode !== 'icon' && resolved.shape === sh.id;
            return (
              <button
                key={sh.id}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={sh.name}
                title={sh.name}
                onClick={() => patch({ shape: sh.id, display_mode: 'eyes' })}
                className={cn(TILE_CLASS, 'aspect-square', selected ? 'bg-active' : 'hover:bg-hover')}
              >
                <PixelBotAvatar slug={slug} color={resolved.color} avatar={shellAvatar(sh.id, 'eyes')} size={40} animated={false} />
              </button>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-col gap-2 px-3 pb-2">
          <div className="relative flex items-center">
            <MagnifyingGlassIcon className="text-muted-foreground pointer-events-none absolute left-2.5 size-3.5" />
            <Input
              value={iconQuery}
              onChange={(e) => setIconQuery(e.target.value)}
              placeholder={t('searchIcons')}
              aria-label={t('searchIcons')}
              className="pl-8"
            />
          </div>
          <div className="relative h-[220px] overflow-y-auto select-none">
            {!phosphorPaths ? (
              <p className="text-muted-foreground py-2 text-center text-xs">{t('loadingIcons')}</p>
            ) : iconGroups.length === 0 ? (
              <p className="text-muted-foreground py-2 text-center text-xs">{t('noIcons', { query: iconQuery })}</p>
            ) : (
              iconGroups.map((group) => (
                <section key={group.label} aria-label={group.label}>
                  <h3 className="text-muted-foreground px-1 pt-2 pb-1 text-xs font-medium">{group.label}</h3>
                  <div className="grid grid-cols-9">
                    {group.names.map((name) => {
                      const Glyph = glyphFace(name);
                      if (!Glyph) return null;
                      return iconButton(name, name, <Glyph weight="fill" className="size-[18px]" />);
                    })}
                  </div>
                </section>
              ))
            )}
          </div>
          <div className="flex items-center justify-between gap-1" role="radiogroup" aria-label={t('iconFrame')}>
            {PIXEL_BOT_ICON_FRAME_SHELLS.map((frame) => {
              const active = resolved.displayMode === 'icon' && resolved.shape === frame.id;
              return (
                <button
                  key={frame.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={frame.name}
                  title={frame.name}
                  onClick={() => patch({ shape: frame.id as PixelBotShapeId, display_mode: 'icon' })}
                  className={cn(TILE_CLASS, 'size-10', active ? 'bg-active' : 'hover:bg-hover')}
                >
                  <PixelBotAvatar slug={slug} color={resolved.color} avatar={shellAvatar(frame.id, 'icon')} size={30} animated={false} />
                </button>
              );
            })}
          </div>
        </div>
      )}

      {customColorOpen ? (
        <div className="border-border border-t">
          <CustomColor
            color={resolved.color}
            onChange={(hex) => patch({ color: hex.toLowerCase() })}
            onClose={() => setCustomColorOpen(false)}
          />
        </div>
      ) : (
        <div className="border-border flex h-12 items-center justify-between border-t px-3" role="radiogroup" aria-label={t('color')}>
          {PROJECT_GLYPH_COLORS.map((preset) => {
            const selected = preset === presetMatch;
            return (
              <button
                key={preset}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={`Colour: ${preset}`}
                onClick={() => patch({ color: PRESET_HEX[preset] })}
                style={selected ? ({ '--glyph': PRESET_HEX[preset] } as never) : undefined}
                className={cn(COLOR_DOT, SWATCH[preset], selected && DOT_SELECTED)}
              >
                {selected ? <CheckIcon weight="bold" className="size-3 text-white" /> : null}
              </button>
            );
          })}
          <span aria-hidden className="bg-border h-5 w-px" />
          <button
            type="button"
            aria-pressed={!presetMatch}
            aria-label={t('customColor')}
            onClick={() => setCustomColorOpen(true)}
            className={cn(COLOR_DOT, COLOR_DOT_RAINBOW, !presetMatch && 'ring-foreground ring-offset-popover ring-[1.5px] ring-offset-2')}
          />
        </div>
      )}
    </div>
  );
}

/** A popover around `PixelBotCustomizer`, opened by its child (the avatar). */
export function PixelBotPicker({
  slug,
  color,
  avatar,
  onChange,
  onReset,
  children,
  align = 'center',
  side = 'bottom',
}: {
  slug: string;
  color?: string | null;
  avatar?: BotAvatar | null;
  onChange: (next: BotAvatar) => void;
  onReset?: () => void;
  children: ReactNode;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'right' | 'bottom' | 'left';
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align={align} side={side} className="w-[340px] overflow-hidden p-0">
        <PixelBotCustomizer
          slug={slug}
          color={color}
          avatar={avatar}
          onChange={onChange}
          onReset={onReset}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}
