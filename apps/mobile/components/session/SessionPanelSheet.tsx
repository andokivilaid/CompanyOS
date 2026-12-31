/**
 * SessionPanelSheet — "Previews and files": web's right side panel on a phone
 * (KRTX-6249). The thread header's panel button opens it
 * (`ProjectHeaderActions onOpenPanel`), so a session's work is one tap away
 * and never only at the row that made it, somewhere up in the transcript.
 *
 * Groups, each hidden while it is empty (`SettingsGroup`):
 *   - Live: the Agent browser (flag `platinum_browser`, while it runs) and the
 *     Agent desktop (a computer that has one), web's `BrowserLiveRow`.
 *   - Previews: the pages the agent showed (`deriveShownPages`) and the
 *     artifacts this session published.
 *   - Files, then Other files: Recent files' rows (`SessionFileGroups`).
 * Nothing in any of them: one line says so. A read that failed says that
 * instead, with Try again.
 *
 * Every row opens a viewer the app already has. The preview sheet and the file
 * preview open over this sheet: closing one returns to this list. The artifact
 * viewer draws in the root portal, under every sheet, so this sheet closes when
 * it opens. The thread stays mounted under all of them, so the reader keeps
 * their place.
 *
 * Both live rows only watch: a phone never takes the agent's mouse, and the
 * desktop is a screenshot, as on web's card, because the desktop resizes
 * itself to a live viewer's window.
 *
 * The body mounts only while the sheet is open: it follows the session's
 * messages and polls the browser and the artifacts.
 */
import * as React from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PROJECT_ACTIONS, parseArtifactUrl, parseLocalhostUrl, type Artifact } from '@kortix/sdk';
import {
  useArtifacts,
  useCans,
  useFeatureFlag,
  useHasSessionDesktop,
  useSessionBrowser,
  useSessionBrowserLiveLink,
} from '@kortix/sdk/react';

import { FilePreviewSheet } from '@/components/files/FilePreviewSheet';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal, useSheetHandle, type SheetRef } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { SheetSettledContext } from '@/components/kortix/sheet-settled';
import { useAndroidBack } from '@/components/kortix/use-android-back';
import { useToast } from '@/components/kortix/toast-provider';
import type { MediaItem } from '@/lib/files/media-items';
import { SessionFileGroups, type PreviewSessionFile } from '@/components/session/SessionFilesSheet';
import { useRuntimeThread } from '@/components/session/SessionRuntime';
import { useProxyUrl } from '@/components/session/tool/shared/navigation';
import { useShowOpenInTab } from '@/components/session/tool/shared/show-helpers';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useSandboxContext } from '@/contexts/SandboxContext';
import { haptics } from '@/lib/haptics';
import { AppWindowIcon, BrowserIcon, GlobeIcon, MonitorIcon } from '@/lib/icons';
import { getSandboxPortUrl } from '@/lib/platform/client';
import { artifactsRowVisible } from '@/lib/session/nav-access';
import { deriveSessionFiles, deriveShownPages, type SessionFile, type ShownPage } from '@/lib/session/session-files';
import { createRowStore, type RowStore } from '@/lib/session/turn-row-store';
import { showRowModel } from '@/lib/session/tools/web-show';
import { useArtifactViewerStore } from '@/stores/artifact-viewer-store';
import { useToolFilePreviewStore } from '@/stores/tool-file-preview-store';
import { useToolPreviewStore } from '@/stores/tool-preview-store';

/** The browser states a live link shows something in (web's `BrowserLiveRow`). */
const BROWSER_LIVE_STATES = new Set(['running', 'unresponsive', 'resuming']);
/** A live link lives 15 minutes; the open preview takes a new one before that. */
const BROWSER_LINK_REFRESH_MS = 12 * 60_000;
/** The desktop's own server (voxl) in the session's computer. */
const DESKTOP_PORT = '6901';
const ARTIFACT_ACTIONS = [PROJECT_ACTIONS.PROJECT_ARTIFACT_READ];

interface SessionPanelSheetProps {
  /** The runtime thread on screen: whose pages and files are listed. */
  sessionId: string;
  projectId: string;
  projectSessionId: string;
}

export const SessionPanelSheet = React.memo(
  React.forwardRef<SheetRef, SessionPanelSheetProps>(function SessionPanelSheet(props, ref) {
    const insets = useSafeAreaInsets();
    const { sandboxUrl } = useSandboxContext();
    const [open, setOpen] = React.useState(false);
    // The portal can still render the previous props when an answer arrives. Read
    // the transition synchronously and subscribe so it can also resume on return.
    const [leaving] = React.useState(() => createRowStore(false));
    const modalRef = useSheetHandle(ref, () => {
      leaving.set(false);
      setOpen(true);
    });
    const previewSheetRef = React.useRef<SheetRef>(null);
    const [previewFile, setPreviewFile] = React.useState<SessionFile | null>(null);
    const [gallery, setGallery] = React.useState<readonly MediaItem[]>([]);
    const addToChat = useToolFilePreviewStore((s) => s.addToChat);
    // A row or a shown link opened the artifact viewer: it draws under this sheet.
    React.useEffect(() => {
      if (!open) return undefined;
      return useArtifactViewerStore.subscribe((now, before) => {
        if (now.target && now.target !== before.target) modalRef.current?.dismiss();
      });
    }, [open, modalRef]);
    useAndroidBack(open, () => modalRef.current?.dismiss());
    useAndroidBack(!!previewFile, () => previewSheetRef.current?.close());

    return (
      <>
        <KortixBottomSheetModal
          ref={modalRef}
          title="Previews and files"
          topInset={insets.top}
          enablePanDownToClose
          onAnimate={(_from, to) => leaving.set(to === -1)}
          onDismiss={() => {
            setOpen(false);
            leaving.set(true);
          }}>
          {open ? (
            <SessionPanelBody
              // Another session is another list: nothing the last one waited for opens over it.
              key={`${props.projectId}/${props.projectSessionId}/${props.sessionId}`}
              {...props}
              leaving={leaving}
              onPreviewFile={(file, around) => {
                setPreviewFile(file);
                setGallery(around);
                previewSheetRef.current?.open();
              }}
            />
          ) : null}
        </KortixBottomSheetModal>

        {/* Pushed over the list, as in Recent files: "Add to chat" closes both. */}
        <FilePreviewSheet
          ref={previewSheetRef}
          file={previewFile}
          gallery={gallery}
          sandboxUrl={sandboxUrl}
          pushed
          onAdd={
            addToChat
              ? (file) => {
                  modalRef.current?.dismiss();
                  addToChat(file.path);
                }
              : undefined
          }
          onDismiss={() => setPreviewFile(null)}
        />
      </>
    );
  })
);

function SessionPanelBody({
  sessionId,
  projectId,
  projectSessionId,
  leaving,
  onPreviewFile,
}: SessionPanelSheetProps & { leaving: RowStore<boolean>; onPreviewFile: PreviewSessionFile }) {
  const insets = useSafeAreaInsets();
  const thread = useRuntimeThread(sessionId);
  // Counts the rows picked: a browser link opens only while its own tap is the newest.
  const picks = React.useRef(0);
  const pick = () => {
    haptics.tap();
    picks.current += 1;
    // Android may not report a canceled close at the same detent.
    leaving.set(false);
  };
  const settled = React.useContext(SheetSettledContext);
  const browser = useAgentBrowser(projectId, projectSessionId, picks, settled, leaving);
  const desktopUrl = useAgentDesktopUrl();

  const files = React.useMemo(() => deriveSessionFiles(thread?.messages), [thread]);
  const shown = React.useMemo(() => deriveShownPages(thread?.messages), [thread]);
  const artifactsOn = useFeatureFlag(projectId, 'artifacts').enabled;
  const canReadArtifacts = artifactsRowVisible(useCans({ projectId }, ARTIFACT_ACTIONS), artifactsOn);
  const published = useArtifacts(canReadArtifacts ? projectId : null, { session_id: projectSessionId });
  const artifacts = published.data ?? [];
  // A shown link to an artifact in the list is that artifact: one row.
  const listed = new Set(artifacts.map((artifact) => artifact.artifact_id));
  const pages = shown.filter((page) => !listed.has(parseArtifactUrl(page.url)?.artifactId ?? ''));

  const failed = browser.failed || (published.isError && !published.data);
  const isEmpty = !browser.live && !desktopUrl && !artifacts.length && !pages.length && !files.length;

  return (
    <SheetScrollView
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        paddingHorizontal: 16,
        paddingTop: 4,
        paddingBottom: Math.max(insets.bottom, 16) + 8,
        gap: 16,
      }}>
      <SettingsGroup title="Live">
        {browser.live ? (
          <SettingsRow
            icon={GlobeIcon}
            label="Agent browser"
            description={browser.site}
            onPress={() => {
              pick();
              browser.open();
            }}
            accessibilityHint="Shows the agent's browser"
          />
        ) : null}
        {desktopUrl ? (
          <SettingsRow
            icon={MonitorIcon}
            label="Agent desktop"
            onPress={() => {
              pick();
              useToolPreviewStore.getState().openPreview(desktopUrl, 'Agent desktop', 'screenshot');
            }}
            accessibilityHint="Shows the screen of the agent's computer"
          />
        ) : null}
      </SettingsGroup>

      <SettingsGroup title="Previews">
        {artifacts.map((artifact) => (
          <ArtifactRow key={artifact.artifact_id} artifact={artifact} onPick={pick} />
        ))}
        {pages.map((page) => (
          <PageRow key={page.url} page={page} onPick={pick} />
        ))}
      </SettingsGroup>

      <SessionFileGroups
        files={files}
        title="Files"
        onPreview={(file, around) => {
          pick();
          onPreviewFile(file, around);
        }}
      />

      {failed ? (
        <View className="items-center gap-3 py-2">
          <Text variant="muted">Some items did not load.</Text>
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full"
            onPress={() => {
              haptics.tap();
              void published.refetch();
              browser.retry();
            }}>
            <Text>Try again</Text>
          </Button>
        </View>
      ) : isEmpty ? (
        <View className="items-center py-6">
          {published.isLoading || browser.loading ? (
            <KortixLoader size="small" />
          ) : (
            <Text variant="muted" className="text-center">
              Nothing to preview yet. Pages and files the agent makes show here.
            </Text>
          )}
        </View>
      ) : null}
    </SheetScrollView>
  );
}

function ArtifactRow({ artifact, onPick }: { artifact: Artifact; onPick: () => void }) {
  return (
    <SettingsRow
      icon={BrowserIcon}
      label={artifact.title}
      value="Artifact"
      onPress={() => {
        onPick();
        useArtifactViewerStore.getState().open({
          projectId: artifact.project_id,
          artifactId: artifact.artifact_id,
          title: artifact.title,
        });
      }}
    />
  );
}
ArtifactRow.ownsRowSeparator = true;

/** A shown page: opens where its row in the transcript opens it (`useShowOpenInTab`). */
function PageRow({ page, onPick }: { page: ShownPage; onPick: () => void }) {
  const entry = { type: 'url', path: '', url: page.url, title: page.title };
  const open = useShowOpenInTab(entry);
  const { title, subtitle } = showRowModel(entry);
  const local = !!parseLocalhostUrl(page.url);
  const proxy = useProxyUrl(page.url);
  return (
    <SettingsRow
      icon={local ? AppWindowIcon : GlobeIcon}
      label={title}
      description={subtitle === title ? undefined : subtitle}
      // A port needs the session's computer and a port its proxy serves; else the tap would do nothing.
      disabled={local && !proxy}
      onPress={() => {
        onPick();
        open();
      }}
    />
  );
}
PageRow.ownsRowSeparator = true;

/** The session's cloud browser: whether it runs, what it shows, and a tap that watches it. */
function useAgentBrowser(
  projectId: string, projectSessionId: string, picks: React.RefObject<number>,
  settled: boolean, leaving: RowStore<boolean>,
) {
  const toast = useToast();
  const enabled = useFeatureFlag(projectId, 'platinum_browser').enabled;
  const status = useSessionBrowser(projectId, projectSessionId, { enabled });
  const { mutateAsync: mintLink } = useSessionBrowserLiveLink(projectId, projectSessionId);
  const browser = enabled ? status.data?.browser : null;

  const [link, setLink] = React.useState<string | null>(null);
  // Retire in-flight renewals as soon as the list unmounts.
  React.useLayoutEffect(() => () => { picks.current += 1; }, [picks]);
  /** The answer to the last tap, until the panel rests. It goes with the list: a panel that leaves opens nothing. */
  const [answer, setAnswer] = React.useState<(() => void) | null>(null);
  const isLeaving = React.useSyncExternalStore(leaving.subscribe, leaving.get);
  React.useEffect(() => {
    if (!answer || !settled || isLeaving || leaving.get()) return;
    setAnswer(null);
    answer();
  }, [answer, settled, isLeaving, leaving]);
  /** Shows a new link. `replaces`: the link on screen, for a refresh. */
  const watch = React.useCallback(
    (replaces?: string) => {
      // The answer can land after the person moved on, or closed the browser: then it opens nothing.
      const asked = picks.current;
      const wanted = () => picks.current === asked && (!replaces || useToolPreviewStore.getState().url === replaces);
      const settle = (show: () => void) => {
        if (!wanted()) return;
        // A refresh swaps the link in the viewer that is up: the panel under it does not matter.
        if (replaces) show();
        else setAnswer(() => () => wanted() && show());
      };
      mintLink('view').then(
        ({ url }) =>
          settle(() => {
            setLink(url);
            useToolPreviewStore.getState().openPreview(url, 'Agent browser');
          }),
        () => settle(() => toast.error('Unable to open the agent browser. Try again.'))
      );
    },
    [mintLink, picks, toast]
  );

  // The link on screen ends before a long watch does.
  const watching = useToolPreviewStore((s) => !!link && s.url === link);
  React.useEffect(() => {
    if (!watching || !link) return;
    const timer = setTimeout(() => watch(link), BROWSER_LINK_REFRESH_MS);
    return () => clearTimeout(timer);
  }, [watching, link, watch]);

  return {
    live: !!browser && BROWSER_LIVE_STATES.has(browser.state),
    loading: enabled && status.isLoading,
    failed: enabled && status.isError && !status.data,
    retry: () => void status.refetch(),
    /** The site it shows, once the server reads one. */
    site: browser?.activity?.kind === 'page' ? (browser.activity.detail ?? undefined) : undefined,
    open: () => watch(),
  };
}

/** The desktop's screenshot URL, or null on a computer without a desktop. */
function useAgentDesktopUrl(): string | null {
  const { sandboxId } = useSandboxContext();
  const hasDesktop = useHasSessionDesktop();
  return hasDesktop && sandboxId ? `${getSandboxPortUrl(sandboxId, DESKTOP_PORT)}/screenshot` : null;
}
