'use client';

/**
 * Layout primitives for the agent editor. Three shapes and nothing else: a
 * titled section, a row (label left, control right), and a block (label above
 * a full-width control).
 *
 * One grid for every row: an optional icon, the label, its help under the
 * label, the control at the right edge. A setting has no icon: a glyph beside
 * "Model" says nothing the word does not. A row that names an app, an account
 * or a folder leads with its mark (`icon`), one width for all of them, centred
 * on the label's line. Type carries the hierarchy: section
 * titles at `text-sm font-medium`, help at `text-xs text-muted-foreground`.
 * Those two sizes are the whole scale; nothing in the editor is smaller.
 */

import type * as React from 'react';
import { createContext, useContext, type ReactNode } from 'react';

import { SETTINGS_ROW_GROUP_CLASS, SettingsRowGroup } from '../../../primitives/settings-row';
import { SettingsSectionHeader } from '../../../primitives/settings-section-header';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { cn } from '../../../internal/lib/utils';
import { UiLink as Link } from '../../../providers/ui-provider';

/**
 * How a section draws itself. `flat` is the original: a heading over
 * hairline-divided rows, for a section sitting on a `bg-popover` pane where a
 * second tinted panel would add a border and no contrast. `panel` is the
 * agent page's configuration pane (Marko, 2026-09-03: "visually show the
 * member list separate from Access"): each section is its own
 * `bg-popover rounded-lg border` card with a divided header, so two sections
 * on one tab read as two things, not one list with two headings.
 *
 * A context, not a prop, because the sections are composed by a shell that
 * does not own their props — the shell sets the style once for everything
 * under it.
 */
export type EditorSectionStyle = 'flat' | 'panel' | 'tab' | 'flush';

const EditorSectionStyleContext = createContext<EditorSectionStyle>('flat');
export function EditorSectionStyleProvider({
  value,
  children,
}: {
  value: EditorSectionStyle;
  children: ReactNode;
}) {
  return (
    <EditorSectionStyleContext.Provider value={value}>{children}</EditorSectionStyleContext.Provider>
  );
}

/** The style the nearest `EditorSectionStyleProvider` set: a list that draws its own surface reads it. */
export function useEditorSectionStyle(): EditorSectionStyle {
  return useContext(EditorSectionStyleContext);
}

/**
 * One titled group of settings, in the Settings page's dialect
 * (`settings/tabs/general-tab.tsx`): the heading sits on the page, never
 * inside a box, and only the rows below it share one bordered group.
 *
 * `lead` marks the first section of a pane. It takes the pane title
 * (`SettingsSectionHeader`, `text-base lg:text-xl`). Every later section
 * takes the quieter `SettingsSubsectionHeader`. Neither shows `description`
 * on the agent page; it renders only in the legacy `flat` style.
 *
 * `bare` hands the body to the caller unwrapped: a list (`GrantList`), a
 * markdown preview, or a textarea draws its own surface.
 */
export function EditorSection({
  title,
  description,
  trailing,
  lead = false,
  bare = false,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** The section's action at the header's right edge: one `secondary`
   *  button (New, Manage) or a small control such as the Edit / Preview tabs. */
  trailing?: ReactNode;
  lead?: boolean;
  bare?: boolean;
  children: ReactNode;
}) {
  const style = useContext(EditorSectionStyleContext);
  if (style === 'panel' || style === 'tab' || style === 'flush') {
    return (
      <section className={lead ? (style === 'tab' ? 'space-y-5' : 'space-y-6') : 'space-y-3'}>
        {lead ? (
          // Headings stand alone (Jay, 2026-10-20): a sentence under every
          // title made the page read as prose.
          <SettingsSectionHeader title={title} action={trailing} className="pb-1" />
        ) : (
          <SettingsSubsectionHeader title={title} action={trailing} />
        )}
        {bare ? (
          children
        ) : (
          <SettingsRowGroup>{children}</SettingsRowGroup>
        )}
      </section>
    );
  }
  return (
    <section className="space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 className="text-foreground text-sm font-medium">{title}</h3>
          {description ? (
            <p className="text-muted-foreground text-xs leading-relaxed text-pretty">
              {description}
            </p>
          ) : null}
        </div>
        {trailing ? <div className="shrink-0">{trailing}</div> : null}
      </div>
      <div className="divide-border divide-y">{children}</div>
    </section>
  );
}

/**
 * The bordered list a section hands its rows to: one `bg-popover` group,
 * hairlines between rows, no per-row box. A stack of individually bordered
 * cards read as ten announcements; one group reads as one list. In `flush`
 * it is the page's row group: the card hangs, its rows start on the heading's
 * text edge.
 */
export function EditorList({ className, ...props }: React.ComponentProps<'ul'>) {
  const flush = useContext(EditorSectionStyleContext) === 'flush';
  return (
    <ul
      className={cn(
        flush ? SETTINGS_ROW_GROUP_CLASS : 'bg-popover divide-border divide-y overflow-hidden rounded-lg border',
        className,
      )}
      {...props}
    />
  );
}

/**
 * Label and help on the left, control on the right — for anything that fits a
 * switch, a select, a slider, or a short input. Stacks under `sm` so a narrow
 * pane never squeezes the control down to nothing. The control is `w-52`
 * (208px): the row lives in the agent page's 28rem column, and at the old
 * `w-60` the label beside it was 100px wide and wrapped every help line
 * three deep.
 */
export function SettingRow({
  label,
  help,
  icon,
  inline = false,
  testId,
  focus,
  children,
}: {
  label: ReactNode;
  help?: ReactNode;
  /** The mark of the app, account or folder the row names. */
  icon?: ReactNode;
  /** The control is one icon button or switch: it stays beside the label at every width. */
  inline?: boolean;
  testId?: string;
  /** The word a deep link's `focus` names (`data-editor-focus`): the editor scrolls this row into view. */
  focus?: string;
  children?: ReactNode;
}) {
  const style = useContext(EditorSectionStyleContext);
  return (
    <div
      data-editor-focus={focus}
      data-testid={testId}
      className={cn(
        inline
          ? 'flex items-center justify-between gap-6'
          : 'flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6',
        style === 'flat' ? 'py-3.5' : 'px-4 py-3',
        focus && 'scroll-mt-6',
      )}
    >
      <SettingLabel label={label} help={help} icon={icon} />
      {/* The control sits at the row's right edge. */}
      {inline ? (
        <div className="flex shrink-0 items-center justify-end gap-3">{children}</div>
      ) : (
        <div className="flex w-full shrink-0 sm:w-52 sm:justify-end">{children}</div>
      )}
    </div>
  );
}

/**
 * Label and help above a full-width control — for anything a row cannot hold:
 * a textarea, a grant checklist, the permission tree.
 */
export function SettingBlock({
  label,
  help,
  children,
}: {
  label: string;
  help?: ReactNode;
  children: ReactNode;
}) {
  const style = useContext(EditorSectionStyleContext);
  return (
    <div className={cn('space-y-2.5', style === 'flat' ? 'py-3.5' : 'px-4 py-3')}>
      <SettingLabel label={label} help={help} />
      {children}
    </div>
  );
}

/**
 * The label pair. A plain `<span>`, not `<Label>`: none of these controls take
 * an id we could point `htmlFor` at, and a `<label>` that references nothing
 * is a dangling a11y reference plus a cursor that lies. Each control carries
 * its own `aria-label` instead.
 *
 * `icon` fills one slot as tall as the label and its help line together (`size-9`),
 * centred on the pair, so every label beside an icon starts on one x.
 * `help` is a `div`: a caller may pass a link or a loading bar.
 */
export function SettingLabel({ label, help, icon }: { label: ReactNode; help?: ReactNode; icon?: ReactNode }) {
  const text = (
    <div className={cn('min-w-0', icon && 'flex-1')}>
      <div className="text-foreground text-sm font-medium">{label}</div>
      {help ? (
        <div className="text-muted-foreground text-xs leading-normal text-pretty">{help}</div>
      ) : null}
    </div>
  );
  if (!icon) return text;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <span className="flex size-9 shrink-0 items-center justify-center">{icon}</span>
      {text}
    </div>
  );
}

/**
 * A text button that lives inside a help line — "Reset", "Clear". Text, not an
 * icon: at this size an icon is a guess, and the word is three characters
 * longer.
 */
const INLINE_ACTION_CLASS = 'text-foreground underline decoration-dotted underline-offset-2 transition-opacity hover:opacity-70';

export function InlineAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className={INLINE_ACTION_CLASS}>
      {children}
    </button>
  );
}

/** `InlineAction` as a link: "Open folder" in a row's help line, never a button beside its switch. */
export function InlineLink({ href, children, ...props }: { href: string; children: ReactNode; 'data-testid'?: string }) {
  return (
    <Link href={href} className={INLINE_ACTION_CLASS} {...props}>
      {children}
    </Link>
  );
}
