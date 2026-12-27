'use client';

import { ApiError, type Bot, type DriveEntry } from '@kortix/sdk';
import { DotsThreeIcon, FileTextIcon, FolderSimpleIcon, GlobeSimpleIcon, TerminalIcon } from '@phosphor-icons/react';

import { useDriveFolder, useProjectDrive } from '../../files/drives/use-drives';
import { driveFolderHref } from '../../files/drives/drive-path-param';
import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { UiLink as Link } from '../../providers/ui-provider';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';

/** Most entries the Files tab lists; the rest are one click away in Files. */
const FILES_MAX = 20;

/** The folder an entry sits in, as a Drive path. Pure. */
function parentPath(path: string): string {
  const at = path.replace(/\/+$/, '').lastIndexOf('/');
  return at > 0 ? path.slice(0, at) : '/';
}

/** The panel's one header row: the bar's height without a rule, on the desktop title bar's row. */
const PANEL_BAR = 'kx-titlebar-row relative flex h-11 shrink-0 items-center gap-1 px-2';

/**
 * The Bot's panel, on the right of its DM, under one header row. With a
 * `folder` (the workspace has Drive and the Bot keeps one, `BotLayout`): the
 * Bot's own Drive folder ("Folder"), and its ⋯ opens the chat's Browser,
 * Files and Terminal here. Without one ("Details"): those three tools, listed.
 * The chat shows the panel when it has either. The Bot's configuration lives
 * in the agent editor dialog the header's gear opens, not here.
 */
export function BotPanel({ projectId, bot, folder, onClose }: { projectId: string; bot: Bot; folder: boolean; onClose: () => void }) {
  const t = useTranslations('botPage.panel');
  const tChat = useTranslations('botPage.chatHeader');
  const tPage = useTranslations('bots.page');
  // The chat's computer, as on a session page: its browser, its files (the Bot's folder is
  // /drives/agent), its terminal. Each opens in this panel's place.
  const computer = useOptionalSessionPanel();
  const tools = computer
    ? [
        { key: 'browser', label: t('browser'), icon: <GlobeSimpleIcon />, open: () => computer.openBrowser() },
        { key: 'files', label: t('files'), icon: <FolderSimpleIcon />, open: () => computer.openFiles() },
        { key: 'terminal', label: t('terminal'), icon: <TerminalIcon />, open: () => computer.openTerminal() },
      ]
    : [];

  return (
    <aside data-bot-panel aria-label={t('label', { name: bot.name })} className="bg-background relative flex min-h-0 w-full flex-1 flex-col">
      <div className={PANEL_BAR}>
        {/* The bar's `px-2` plus `px-1`: the title starts on the edge of the list below it. */}
        <h2 className="min-w-0 flex-1 truncate px-1 text-sm font-medium">{folder ? tPage('files.tab') : tChat('details')}</h2>
        {folder && tools.length > 0 ? (
          <DropdownMenu>
            <Hint label={t('more')} side="bottom">
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label={t('more')}>
                  <DotsThreeIcon weight="bold" />
                </Button>
              </DropdownMenuTrigger>
            </Hint>
            <DropdownMenuContent align="end">
              {tools.map((item) => (
                <DropdownMenuItem key={item.key} onSelect={item.open}>
                  {item.icon}
                  {item.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <Hint label={t('close')} side="bottom">
          <Button variant="ghost" size="icon" aria-label={t('close')} onClick={onClose}>
            <Close />
          </Button>
        </Hint>
      </div>
      {folder && bot.drive_path ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <BotFiles projectId={projectId} bot={bot} path={bot.drive_path} />
        </div>
      ) : (
        <ul className="px-2.5 py-2">
          {tools.map((item) => (
            <li key={item.key}>
              <button
                type="button"
                onClick={item.open}
                className="hover:bg-hover focus-visible:ring-ring duration-fast text-foreground flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-sm transition-colors outline-none focus-visible:ring-2 [&_svg]:text-muted-foreground [&_svg]:size-4 [&_svg]:shrink-0"
              >
                {item.icon}
                {item.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

/**
 * "Files": the Bot's own Drive folder (`drive_path`, mounted at
 * `/drives/agent` in its sessions), folders first, then the newest files, at
 * most `FILES_MAX` rows. A row opens Files at that folder (a file: at the
 * folder that holds it). A folder the Bot has not written yet reads as empty.
 * When the folder is switched off, one line says so.
 */
export function BotFiles({ projectId, bot, path }: { projectId: string; bot: Bot; path: string }) {
  const t = useTranslations('bots.page.files');
  const tPage = useTranslations('botPage');
  const drive = useProjectDrive(projectId);
  const driveId = drive.data?.driveId ?? null;
  const folder = useDriveFolder(bot.drive_enabled === false ? null : driveId, path);
  const openHref = driveFolderHref(projectId, path);

  if (bot.drive_enabled === false) {
    return <p className="text-muted-foreground px-5 py-4 text-sm">{t('off', { name: bot.name })}</p>;
  }
  if (drive.isLoading || (driveId && folder.isLoading)) {
    return (
      <div aria-busy className="flex justify-center py-10">
        <Loading className="size-5" />
      </div>
    );
  }
  // No folder yet: the Bot creates it on its first write.
  const missing = folder.error instanceof ApiError && folder.error.status === 404;
  if ((drive.isError && !drive.data) || (folder.isError && !folder.data && !missing)) {
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('loadFailed')}
        action={
          <Button variant="outline" onClick={() => void (drive.isError ? drive.refetch() : folder.refetch())}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  }
  const entries = [...(folder.data?.entries ?? [])].sort(
    (a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || b.mtime - a.mtime,
  );
  const shown = entries.slice(0, FILES_MAX);
  return (
    <div className="space-y-3 px-2.5 py-2">
      {shown.length === 0 ? (
        <p className="text-muted-foreground px-2.5 py-4 text-sm">{t('empty', { name: bot.name })}</p>
      ) : (
        <ul aria-label={t('label')}>
          {shown.map((entry) => (
            <FileRow key={entry.path} projectId={projectId} entry={entry} />
          ))}
        </ul>
      )}
      {openHref ? (
        <div className="px-2.5">
          <Button asChild variant="outline">
            <Link href={openHref}>
              {entries.length > FILES_MAX ? t('openAll', { count: entries.length }) : t('open')}
            </Link>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** One entry on one `h-8` line: a folder or file glyph and the name. */
function FileRow({ projectId, entry }: { projectId: string; entry: DriveEntry }) {
  const isDir = entry.type === 'dir';
  const href = driveFolderHref(projectId, isDir ? entry.path : parentPath(entry.path));
  const Glyph = isDir ? FolderSimpleIcon : FileTextIcon;
  const name = <span className="text-foreground min-w-0 flex-1 truncate text-sm">{entry.name}</span>;
  return (
    <li className="hover:bg-hover duration-fast relative flex h-8 items-center gap-2 rounded-lg px-2.5 transition-colors">
      <Glyph aria-hidden className="text-muted-foreground size-4 shrink-0" />
      {href ? (
        <Link
          href={href}
          className="focus-visible:after:ring-ring flex min-w-0 flex-1 outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2"
        >
          {name}
        </Link>
      ) : (
        name
      )}
    </li>
  );
}
