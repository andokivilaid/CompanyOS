/**
 * ArtifactViewerSheet — Claude iOS 26 card-to-fullscreen FLIP reveal viewer.
 *
 * Mounted once in `ProjectScreen`; `useArtifactViewerStore` drives it.
 *
 * - Both iOS and Android render in the root `@rn-primitives/portal` host
 *   (inside the root `GestureHandlerRootView`, edge-to-edge above the
 *   navigation stack while keeping `ArtifactActionsSheet`, dialogs, toasts,
 *   and UIKit's `UIEditMenuInteraction` text-selection callout unobstructed —
 *   never `FullWindowOverlay`, whose container sits in front of UIKit's edit
 *   menu and breaks tap-and-hold text selection in `WKWebView`). Android also
 *   registers a LIFO `BackHandler` subscription.
 * - Opening: 100% UI-thread Reanimated 4 FLIP reveal (`computeFlipFrame`) from
 *   the tapped card's exact window bounds (`sourceRect`) and continuous corner
 *   radius (`sourceRadius`) into full screen, with the cached card snapshot
 *   underneath and `ArtifactWebView` crossfading (`0 → 1`, 200 ms) on
 *   `onLoadEnd` for zero blank flash. Without a `sourceRect` (chat link or
 *   persisted resume), reveals gently from `scale(0.95) + translateY(20)`.
 *   Under Reduce Motion, crossfades with opacity only (`180 ms`).
 * - Top chrome: floating Liquid Glass `<` Back (or `×` Close) circle on the
 *   left, centered title over a soft progressive scrim, and a shared Liquid
 *   Glass capsule (`Share` + `···`) on the right (`NativeMenuButton` on iOS,
 *   `ArtifactActionsSheet` fallback for Rename / Move / Android).
 * - Dismissal: interactive downward pan gesture on the top bar / grab zone
 *   tracks 1:1 with rubber-band upward resistance and hands release velocity
 *   to the spring to fold cleanly back into `sourceRect` before calling
 *   `close()`. Tapping `<` / `×` runs the same fold-back animation.
 *
 * Android's WebView draws no file artifact: a PDF goes to `ArtifactPdfView`, any
 * other file to Open in browser and Download. A PDF that cannot be read or drawn
 * keeps Download beside Try again, unless its URL was refused.
 */

import * as React from 'react';
import {
  Platform,
  Share,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { Portal } from '@rn-primitives/portal';
import { Image, type ImageRef } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import { useTranslation } from 'react-i18next';
import { ApiError, type Artifact, type ArtifactDetail } from '@kortix/sdk';
import {
  useArtifact,
  useArtifactFolders,
  useArtifactMutations,
} from '@kortix/sdk/react';

import {
  ArtifactActionsSheet,
  type ArtifactActionsSheetRef,
} from '@/components/artifacts/ArtifactActionsSheet';
import { ArtifactPdfView, type ArtifactPdfFailure } from '@/components/artifacts/ArtifactPdfView';
import { ArtifactWebView } from '@/components/artifacts/ArtifactWebView';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { FONT_FAMILY } from '@/lib/utils/fonts';
import {
  HEADER_BUTTON_PT,
  HEADER_BUTTON_SIZE,
  HEADER_ICON_SIZE,
} from '@/components/kortix/header-button';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { GlassButtons, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import {
  NATIVE_MENU_AVAILABLE,
  NativeMenuButton,
  type NativeMenuItem,
} from '@/components/kortix/native-menu-button';
import { useToast } from '@/components/kortix/toast-provider';
import { useAndroidBack } from '@/components/kortix/use-android-back';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAuthContext } from '@/contexts/AuthContext';
import {
  artifactDownloadUrl,
  artifactHttpErrorAction,
  artifactKind,
  artifactShareUrl,
} from '@/lib/artifacts/artifacts';
import { haptics } from '@/lib/haptics';
import { CaretLeftIcon, DotsThreeIcon, ShareNetworkIcon, XIcon } from '@/lib/icons';
import { log } from '@/lib/logger';
import { openLink } from '@/lib/utils/open-link';
import { resolveLocalUrl } from '@/lib/utils/resolve-local-url';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { useArtifactChatStore } from '@/stores/artifact-chat-store';
import {
  type ArtifactSourceRect,
  type ArtifactViewerTarget,
  computeFlipFrame,
  useArtifactViewerStore,
} from '@/stores/artifact-viewer-store';

const TOP_BAR_OFFSET = 8;
const TOP_BAR_BOTTOM_GAP = 8;
const SCRIM_FEATHER = 20;
const DISMISS_DRAG_DISTANCE = 110;
const DISMISS_DRAG_VELOCITY = 650;
const WEBVIEW_FADE_MS = 200;
const REDUCED_MOTION_FADE_MS = 180;
const FLIP_OPEN_MS = 300;
const FLIP_CLOSE_MS = 280;
const DRAG_RESET_MS = 260;
const CROSSFADE_EASING = Easing.bezier(0.23, 1, 0.32, 1);

interface ActiveViewerSession {
  target: ArtifactViewerTarget;
  sourceRect: ArtifactSourceRect | null;
  sourceRadius: number;
  snapshotUri: unknown;
  /** Orientation when `sourceRect` was captured: rotation invalidates it. */
  sourceLandscape: boolean;
}

export function ArtifactViewerSheet({
  projectId,
  onNewChat,
}: {
  projectId: string;
  /** Opens project home (the drawer's New session); Ask AI attaches the artifact first. */
  onNewChat: () => void;
}) {
  const { user } = useAuthContext();
  const userId = user?.id ?? null;
  const target = useArtifactViewerStore((s) =>
    s.userId === userId && (s.target?.projectId === projectId || s.target?.anyProject) ? s.target : null
  );
  const storeSourceRect = useArtifactViewerStore((s) => s.sourceRect);
  const storeSourceRadius = useArtifactViewerStore((s) => s.sourceRadius);
  const storeSnapshotUri = useArtifactViewerStore((s) => s.snapshotUri);
  const close = useArtifactViewerStore((s) => s.close);

  const actionsRef = React.useRef<ArtifactActionsSheetRef>(null);
  const insets = useSafeAreaInsets();
  const windowSize = useWindowDimensions();
  const { t } = useTranslation();
  const toast = useToast();
  const { confirm, dialog } = useConfirmDialog();
  const tone = useTone();
  const isDark = tone === 'dark';
  const palette = THEME[tone];
  const background = palette.background;
  const glassy = useLiquidGlassAvailable();
  const reducedMotion = useReduceMotion() ?? false;

  const isLandscape = windowSize.width > windowSize.height;
  const isLandscapeRef = React.useRef(isLandscape);
  isLandscapeRef.current = isLandscape;

  // Keep the active session mounted while the reverse fold-back animation completes.
  const [session, setSession] = React.useState<ActiveViewerSession | null>(() =>
    target
      ? {
          target,
          sourceRect: storeSourceRect,
          sourceRadius: storeSourceRadius,
          snapshotUri: storeSnapshotUri,
          sourceLandscape: isLandscape,
        }
      : null
  );
  const closingRef = React.useRef(false);
  const afterCloseRef = React.useRef<(() => void) | null>(null);

  // Hydration may finish after the project mounts. Bind only after it, and
  // never persist a signed content URL or another user's artifact.
  React.useEffect(() => {
    const bind = () => useArtifactViewerStore.getState().bind(userId, projectId);
    const unsubscribe = useArtifactViewerStore.persist.onFinishHydration(bind);
    if (useArtifactViewerStore.persist.hasHydrated()) bind();
    return () => {
      unsubscribe();
      const now = useArtifactViewerStore.getState();
      if (now.projectId === projectId) now.setProjectId(null);
    };
  }, [projectId, userId]);

  // Synchronize store target into the local session without resetting an in-progress open.
  React.useEffect(() => {
    if (target) {
      closingRef.current = false;
      afterCloseRef.current = null;
      setSession((prev) => {
        if (
          prev &&
          prev.target.projectId === target.projectId &&
          prev.target.artifactId === target.artifactId
        ) {
          return prev.target.title === target.title ? prev : { ...prev, target };
        }
        return {
          target,
          sourceRect: storeSourceRect,
          sourceRadius: storeSourceRadius,
          snapshotUri: storeSnapshotUri,
          sourceLandscape: isLandscapeRef.current,
        };
      });
    } else if (!closingRef.current) {
      setSession(null);
    }
  }, [storeSnapshotUri, storeSourceRadius, storeSourceRect, target]);

  const progress = useSharedValue(session ? 1 : 0);
  const dragX = useSharedValue(0);
  const dragY = useSharedValue(0);

  const sessionKey = session ? `${session.target.projectId}:${session.target.artifactId}` : null;
  const sourceRectValid =
    session?.sourceRect != null && session.sourceLandscape === isLandscape;
  const activeSourceRect = sourceRectValid ? session.sourceRect : null;
  const activeSourceRadius = sourceRectValid ? session.sourceRadius : 0;
  const activeSourceRectRef = React.useRef(activeSourceRect);
  activeSourceRectRef.current = activeSourceRect;

  // Trigger opening reveal whenever a new artifact session begins.
  React.useEffect(() => {
    if (!sessionKey) return;
    dragX.value = 0;
    dragY.value = 0;
    progress.value = 0;
    if (reducedMotion) {
      progress.value = withTiming(1, {
        duration: REDUCED_MOTION_FADE_MS,
        easing: Easing.out(Easing.quad),
      });
      return;
    }
    if (activeSourceRectRef.current) {
      progress.value = withSpring(1, { duration: FLIP_OPEN_MS, dampingRatio: 0.92 });
    } else {
      progress.value = withSpring(1, { duration: FLIP_OPEN_MS, dampingRatio: 0.95 });
    }
  }, [dragX, dragY, progress, reducedMotion, sessionKey]);

  const finishClose = React.useCallback(() => {
    closingRef.current = false;
    const deferred = afterCloseRef.current;
    afterCloseRef.current = null;
    setSession(null);
    close();
    deferred?.();
  }, [close]);

  const animateClose = React.useCallback(
    (options?: { velocityY?: number; afterClose?: () => void }) => {
      if (closingRef.current) return;
      closingRef.current = true;
      afterCloseRef.current = options?.afterClose ?? null;
      if (reducedMotion) {
        progress.value = withTiming(
          0,
          { duration: REDUCED_MOTION_FADE_MS, easing: Easing.out(Easing.quad) },
          (finished) => {
            if (finished) scheduleOnRN(finishClose);
          }
        );
        return;
      }
      const normalizedVelocity =
        options?.velocityY && options.velocityY > 0
          ? -Math.min(6, options.velocityY / Math.max(300, windowSize.height * 0.6))
          : 0;
      dragX.value = withSpring(0, { duration: FLIP_CLOSE_MS, dampingRatio: 0.94 });
      dragY.value = withSpring(0, { duration: FLIP_CLOSE_MS, dampingRatio: 0.94 });
      progress.value = withSpring(
        0,
        {
          duration: FLIP_CLOSE_MS,
          dampingRatio: 0.92,
          ...(normalizedVelocity !== 0 ? { velocity: normalizedVelocity } : null),
        },
        (finished) => {
          if (finished) scheduleOnRN(finishClose);
        }
      );
    },
    [dragX, dragY, finishClose, progress, reducedMotion, windowSize.height]
  );

  const handleClosePress = React.useCallback(() => {
    haptics.tap();
    animateClose();
  }, [animateClose]);

  // Android LIFO back handler: closes viewer before reaching the project stack
  // (ArtifactActionsSheet registers its own handler while open, which runs first).
  useAndroidBack(!!session, animateClose);

  const activeTarget = session?.target ?? null;
  const query = useArtifact(activeTarget?.projectId, activeTarget?.artifactId);
  const artifact =
    query.data && query.data.artifact_id === activeTarget?.artifactId ? query.data : undefined;
  const mutations = useArtifactMutations(activeTarget?.projectId ?? projectId);
  const folders = useArtifactFolders(session && NATIVE_MENU_AVAILABLE ? session.target.projectId : null);
  const hasFolders = (folders.data?.length ?? 0) > 0;

  const [reloadKey, setReloadKey] = React.useState(0);
  const reloadingRef = React.useRef(false);
  const reload = React.useCallback(async () => {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    try {
      // Keep the loaded page until the authorized read has updated the query.
      await query.refetch();
      setReloadKey((value) => value + 1);
    } finally {
      reloadingRef.current = false;
    }
  }, [query]);

  // A new chat starts in the mounted project: not for another workspace's artifact.
  const canAsk = activeTarget?.projectId === projectId;
  const openActions = React.useCallback(
    (initialView?: 'options' | 'rename' | 'move') => {
      if (!artifact) return;
      haptics.tap();
      actionsRef.current?.present(artifact, initialView);
    },
    [artifact]
  );

  const askAi = React.useCallback(
    (picked: Artifact | ArtifactDetail) => {
      useArtifactChatStore.getState().attach(projectId, picked);
      animateClose({ afterClose: onNewChat });
    },
    [animateClose, onNewChat, projectId]
  );

  const onRemoved = React.useCallback(
    (artifactId: string) => {
      if (useArtifactViewerStore.getState().target?.artifactId === artifactId) {
        animateClose();
      }
    },
    [animateClose]
  );

  const handleShare = React.useCallback(() => {
    if (!artifact) return;
    haptics.tap();
    const url = artifactShareUrl(artifact);
    Share.share(Platform.OS === 'ios' ? { url } : { message: url }).catch((error) =>
      log.warn('[ArtifactViewerSheet] Share failed:', error)
    );
  }, [artifact]);

  const downloadUrl = artifact
    ? artifactDownloadUrl({ ...artifact, view_url: artifact.version.view_url })
    : null;

  const handleOpenInBrowser = React.useCallback(() => {
    if (!artifact) return;
    haptics.tap();
    const url = resolveLocalUrl(downloadUrl ?? artifact.version.view_url);
    openLink(url).catch(() => toast.error(t('artifacts.openError')));
  }, [artifact, downloadUrl, t, toast]);

  const handleTogglePin = React.useCallback(() => {
    if (!artifact) return;
    const nextPinned = !artifact.pinned;
    haptics.tap();
    mutations.pin.mutate(
      { artifactId: artifact.artifact_id, pinned: nextPinned },
      {
        onSuccess: () => toast.success(t(nextPinned ? 'artifacts.pinDone' : 'artifacts.unpinDone')),
        onError: () => {
          haptics.warning();
          toast.error(t('artifacts.actionFailed'));
        },
      }
    );
  }, [artifact, mutations.pin, t, toast]);

  const handleStopSharing = React.useCallback(() => {
    if (!artifact) return;
    const picked = artifact;
    haptics.warning();
    confirm({
      title: t('artifacts.removeTitle', { name: picked.title }),
      description: t('artifacts.removeHint'),
      confirmLabel: t('artifacts.remove'),
      cancelLabel: t('artifacts.cancel'),
      destructive: true,
      onConfirm: () =>
        mutations.remove.mutate(picked.artifact_id, {
          onSuccess: () => {
            haptics.success();
            toast.success(t('artifacts.removed'));
            onRemoved(picked.artifact_id);
          },
          onError: () => {
            haptics.warning();
            toast.error(t('artifacts.actionFailed'));
          },
        }),
    });
  }, [artifact, confirm, mutations.remove, onRemoved, t, toast]);

  const nativeMenuItems = React.useMemo<NativeMenuItem[]>(() => {
    if (!artifact) return [];
    const primary: Extract<NativeMenuItem, { type: 'section' }>['items'] = [
      {
        type: 'action',
        title: t(downloadUrl ? 'artifacts.download' : 'artifacts.openInBrowser'),
        systemImage: downloadUrl ? 'arrow.down.circle' : 'safari',
        onPress: handleOpenInBrowser,
      },
      ...(canAsk
        ? [
            {
              type: 'action' as const,
              title: t('artifacts.askAgent'),
              systemImage: 'sparkles' as const,
              onPress: () => {
                haptics.tap();
                askAi(artifact);
              },
            },
          ]
        : []),
      {
        type: 'action',
        title: t('artifacts.reload'),
        systemImage: 'arrow.clockwise',
        onPress: () => {
          haptics.tap();
          void reload();
        },
      },
      {
        type: 'action',
        title: t(artifact.pinned ? 'artifacts.unpin' : 'artifacts.pin'),
        systemImage: artifact.pinned ? 'pin.slash' : 'pin',
        onPress: handleTogglePin,
      },
    ];
    if (artifact.can_manage) {
      primary.push({
        type: 'action',
        title: t('artifacts.rename'),
        systemImage: 'pencil',
        onPress: () => openActions('rename'),
      });
      if (hasFolders) {
        primary.push({
          type: 'action',
          title: t('artifacts.moveToFolder'),
          systemImage: 'folder',
          onPress: () => openActions('move'),
        });
      }
    }

    const sections: NativeMenuItem[] = [{ type: 'section', items: primary }];
    if (artifact.can_manage) {
      sections.push({
        type: 'section',
        items: [
          {
            type: 'action',
            title: t('artifacts.remove'),
            systemImage: 'xmark.circle',
            destructive: true,
            onPress: handleStopSharing,
          },
        ],
      });
    }
    return sections;
  }, [
    artifact,
    askAi,
    canAsk,
    downloadUrl,
    handleOpenInBrowser,
    handleStopSharing,
    handleTogglePin,
    hasFolders,
    openActions,
    reload,
    t,
  ]);

  // Interactive swipe-down-to-fold-back pan gesture on the top bar / grab zone.
  const panGesture = React.useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY(10)
        .failOffsetX([-24, 24])
        .onUpdate((event) => {
          if (reducedMotion) return;
          dragX.value = event.translationX;
          dragY.value = event.translationY;
        })
        .onEnd((event) => {
          const shouldDismiss =
            event.translationY > DISMISS_DRAG_DISTANCE ||
            event.velocityY > DISMISS_DRAG_VELOCITY;
          if (shouldDismiss) {
            scheduleOnRN(haptics.tap);
            scheduleOnRN(animateClose, { velocityY: event.velocityY });
          } else {
            dragX.value = withSpring(0, { duration: DRAG_RESET_MS, dampingRatio: 0.92 });
            dragY.value = withSpring(0, { duration: DRAG_RESET_MS, dampingRatio: 0.92 });
          }
        })
        .onFinalize((_event, success) => {
          if (!success && !reducedMotion) {
            dragX.value = withSpring(0, { duration: DRAG_RESET_MS, dampingRatio: 0.92 });
            dragY.value = withSpring(0, { duration: DRAG_RESET_MS, dampingRatio: 0.92 });
          }
        }),
    [animateClose, dragX, dragY, reducedMotion]
  );

  const backdropStyle = useAnimatedStyle(() => {
    if (reducedMotion) {
      return { opacity: progress.value };
    }
    const frame = computeFlipFrame(
      activeSourceRect,
      windowSize,
      progress.value,
      activeSourceRadius
    );
    const dragFade = dragY.value > 0 ? Math.max(0.18, 1 - (dragY.value / 420) * 0.82) : 1;
    return { opacity: frame.backdropOpacity * dragFade };
  });

  const surfaceStyle = useAnimatedStyle(() => {
    if (reducedMotion) {
      return {
        opacity: progress.value,
        borderRadius: 0,
        transform: [],
      };
    }
    // Once settled at full screen with no active drag, omit transforms so
    // WKWebView sits in an untransformed coordinate space for native iOS text
    // selection handles, loupe, and edit-menu positioning.
    if (
      Math.abs(progress.value - 1) < 1e-4 &&
      Math.abs(dragY.value) < 0.01 &&
      Math.abs(dragX.value) < 0.01
    ) {
      return {
        opacity: 1,
        borderRadius: 0,
        transform: [],
      };
    }
    const frame = computeFlipFrame(
      activeSourceRect,
      windowSize,
      progress.value,
      activeSourceRadius
    );
    const dy = dragY.value;
    const dx = dragX.value;
    let tx = frame.translateX;
    let ty = frame.translateY;
    let sx = frame.scaleX;
    let sy = frame.scaleY;
    let radius = frame.borderRadius;

    if (dy > 0) {
      const pull = Math.min(1, dy / 360);
      const dragScale = 1 - pull * 0.18;
      tx += dx * 0.35;
      ty += dy * 0.65;
      sx *= dragScale;
      sy *= dragScale;
      radius = Math.max(radius, pull * 28);
    } else if (dy < 0) {
      // Subtle rubber-band resistance on upward pull.
      ty += -Math.min(24, Math.sqrt(-dy) * 2.2);
    }

    const opacity = activeSourceRect
      ? Math.min(1, progress.value / 0.08)
      : Math.min(1, progress.value * 1.4);

    return {
      opacity,
      borderRadius: radius,
      transform: [
        { translateX: tx },
        { translateY: ty },
        { scaleX: sx },
        { scaleY: sy },
      ],
    };
  });

  const barRowTop = insets.top + TOP_BAR_OFFSET;
  const topBarClearance = barRowTop + HEADER_BUTTON_PT + TOP_BAR_BOTTOM_GAP;
  const scrimHeight = topBarClearance + SCRIM_FEATHER;
  const scrimColors = React.useMemo(
    () =>
      [
        withAlpha(background, 0.96),
        withAlpha(background, 0.72),
        withAlpha(background, 0),
      ] as const,
    [background]
  );
  const backdropColor = withAlpha(THEME.dark.primaryForeground, isDark ? 0.72 : 0.42);

  if (!session) {
    return dialog;
  }

  const rightActionControls = artifact ? (
    glassy ? (
      <GlassButtons shared radius={HEADER_BUTTON_PT / 2}>
        <Button
          variant="ghost"
          size={HEADER_BUTTON_SIZE}
          className="rounded-full"
          onPress={handleShare}
          hitSlop={{ top: 10, bottom: 10 }}
          accessibilityLabel={t('artifacts.shareLink')}>
          <Icon as={ShareNetworkIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
        </Button>
        {NATIVE_MENU_AVAILABLE ? (
          <NativeMenuButton
            systemImage="ellipsis"
            accessibilityLabel={t('artifacts.more')}
            menuOrder="fixed"
            items={nativeMenuItems}
          />
        ) : (
          <Button
            variant="ghost"
            size={HEADER_BUTTON_SIZE}
            className="rounded-full"
            onPress={() => openActions()}
            hitSlop={{ top: 10, bottom: 10 }}
            accessibilityLabel={t('artifacts.more')}>
            <Icon as={DotsThreeIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
          </Button>
        )}
      </GlassButtons>
    ) : (
      <View className="flex-row items-center gap-1.5">
        <Button
          variant="secondary"
          size={HEADER_BUTTON_SIZE}
          className="rounded-full"
          onPress={handleShare}
          hitSlop={{ top: 10, bottom: 10 }}
          accessibilityLabel={t('artifacts.shareLink')}>
          <Icon as={ShareNetworkIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
        </Button>
        {NATIVE_MENU_AVAILABLE ? (
          <View className="overflow-hidden rounded-full bg-secondary">
            <NativeMenuButton
              systemImage="ellipsis"
              accessibilityLabel={t('artifacts.more')}
              menuOrder="fixed"
              items={nativeMenuItems}
            />
          </View>
        ) : (
          <Button
            variant="secondary"
            size={HEADER_BUTTON_SIZE}
            className="rounded-full"
            onPress={() => openActions()}
            hitSlop={{ top: 10, bottom: 10 }}
            accessibilityLabel={t('artifacts.more')}>
            <Icon as={DotsThreeIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
          </Button>
        )}
      </View>
    )
  ) : (
    <View style={{ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }} pointerEvents="none" />
  );

  const overlayContent = (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      {/* Dimmed backdrop behind the expanding / dragging viewer card. */}
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: backdropColor }, backdropStyle]}
      />

      {/* Fullscreen FLIP reveal surface. */}
      <Animated.View
        style={[
          styles.surface,
          {
            width: windowSize.width,
            height: windowSize.height,
            backgroundColor: background,
          },
          surfaceStyle,
        ]}>
        <ArtifactBody
          // A new artifact or a Reload starts from a clean state.
          key={`${session.target.projectId}:${session.target.artifactId}:${reloadKey}`}
          query={query}
          artifactViewUrl={artifact?.version.view_url}
          snapshotUri={session.snapshotUri}
          background={background}
          topInset={topBarClearance}
          bottomInset={insets.bottom}
          onRetry={reload}
        />

        {/* Soft progressive top scrim so scrolled content dissolves cleanly under floating chrome. */}
        <View
          pointerEvents="none"
          style={[styles.topScrim, { height: scrimHeight }]}>
          <LinearGradient
            colors={scrimColors}
            locations={[0, 0.62, 1]}
            style={StyleSheet.absoluteFill}
          />
        </View>

        {/* Floating Liquid Glass viewer top bar + interactive swipe-down grab zone. */}
        <GestureDetector gesture={panGesture}>
          <View
            style={[styles.topBarGrabZone, { height: topBarClearance }]}
            collapsable={false}>
            <View
              pointerEvents="box-none"
              className="flex-row items-center justify-between px-4"
              style={{ marginTop: barRowTop, minHeight: HEADER_BUTTON_PT }}>
              <GlassButtons radius={HEADER_BUTTON_PT / 2}>
                <Button
                  variant={glassy ? 'ghost' : 'secondary'}
                  size={HEADER_BUTTON_SIZE}
                  className="rounded-full"
                  onPress={handleClosePress}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityLabel={t('artifacts.close', { defaultValue: 'Close' })}>
                  <Icon
                    as={activeSourceRect ? CaretLeftIcon : XIcon}
                    size={HEADER_ICON_SIZE}
                    className="text-foreground"
                  />
                </Button>
              </GlassButtons>

              <View className="min-w-0 flex-1 items-center px-3" pointerEvents="none">
                <Text
                  numberOfLines={1}
                  className="font-roobert-semibold text-foreground"
                  style={styles.topBarTitle}>
                  {artifact?.title ?? session.target.title ?? t('artifacts.title')}
                </Text>
              </View>

              {rightActionControls}
            </View>
          </View>
        </GestureDetector>
      </Animated.View>
    </View>
  );

  return (
    <>
      <Portal name="artifact-viewer">
        <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
          {overlayContent}
        </View>
      </Portal>
      <ArtifactActionsSheet
        ref={actionsRef}
        projectId={session.target.projectId}
        onReload={reload}
        onRemoved={onRemoved}
        onAskAi={canAsk ? askAi : undefined}
        pushed
      />
      {dialog}
    </>
  );
}

function ArtifactBody({
  query,
  artifactViewUrl,
  snapshotUri,
  background,
  topInset,
  bottomInset,
  onRetry,
}: {
  query: ReturnType<typeof useArtifact>;
  artifactViewUrl: string | undefined;
  snapshotUri: unknown;
  background: string;
  topInset: number;
  bottomInset: number;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const tone = useTone();
  const palette = THEME[tone];
  const reducedMotion = useReduceMotion() ?? false;
  const [pageError, setPageError] = React.useState(false);
  const [pdfFailure, setPdfFailure] = React.useState<ArtifactPdfFailure | null>(null);
  const [underlayHidden, setUnderlayHidden] = React.useState(false);
  const retriedRef = React.useRef(false);
  const { refetch } = query;
  const [loadedUrl, setLoadedUrl] = React.useState(artifactViewUrl);
  const viewUrl = loadedUrl ?? artifactViewUrl;

  const webViewOpacity = useSharedValue(0);

  React.useEffect(() => {
    if (!loadedUrl && artifactViewUrl) setLoadedUrl(artifactViewUrl);
  }, [loadedUrl, artifactViewUrl]);

  // Reset crossfade if the signed URL refreshes after an HTTP 403/404/410 retry.
  React.useEffect(() => {
    setUnderlayHidden(false);
    webViewOpacity.value = 0;
  }, [viewUrl, webViewOpacity]);

  const hideUnderlay = React.useCallback(() => setUnderlayHidden(true), []);

  const handleLoadEnd = React.useCallback(() => {
    webViewOpacity.value = withTiming(
      1,
      {
        duration: reducedMotion ? 120 : WEBVIEW_FADE_MS,
        easing: CROSSFADE_EASING,
      },
      (finished) => {
        if (finished) scheduleOnRN(hideUnderlay);
      }
    );
  }, [hideUnderlay, reducedMotion, webViewOpacity]);

  const webViewFadeStyle = useAnimatedStyle(() => ({
    opacity: webViewOpacity.value,
  }));

  const onHttpError = React.useCallback(
    (status: number) => {
      if (artifactHttpErrorAction(status, retriedRef.current) === 'refresh') {
        retriedRef.current = true;
        // A fresh read with a new signed URL remounts the WebView on it. A
        // failed read keeps the cached artifact, and the same URL loads
        // nothing new: both show the error instead of the refused page.
        const failedUrl = viewUrl;
        void refetch().then((result) => {
          const nextUrl = result.data?.version.view_url;
          if (result.isError || !nextUrl || nextUrl === failedUrl) setPageError(true);
          else setLoadedUrl(nextUrl);
        });
        return;
      }
      setPageError(true);
    },
    [viewUrl, refetch]
  );
  const onLoadError = React.useCallback(() => setPageError(true), []);

  const gone =
    query.isError &&
    query.error instanceof ApiError &&
    (query.error.status === 404 || query.error.status === 403);
  if (gone || (query.isError && !viewUrl)) {
    return gone ? (
      <ViewerStatus
        title={t('artifacts.notFoundTitle')}
        detail={t('artifacts.notFoundHint')}
        topInset={topInset}
      />
    ) : (
      <ViewerStatus
        title={t('artifacts.openError')}
        retryLabel={t('artifacts.retry')}
        onRetry={onRetry}
        topInset={topInset}
      />
    );
  }
  if (pageError) {
    return (
      <ViewerStatus
        title={t('artifacts.openError')}
        retryLabel={t('artifacts.retry')}
        onRetry={onRetry}
        topInset={topInset}
      />
    );
  }
  if (!viewUrl) {
    return (
      <View
        className="flex-1"
        style={{ backgroundColor: background, paddingTop: topInset }}>
        {snapshotUri ? (
          <Image
            source={snapshotUri as ImageRef}
            contentFit="cover"
            style={styles.placeholderSnapshot}
          />
        ) : null}
        <View className="flex-1 items-center justify-center">
          <KortixLoader />
        </View>
      </View>
    );
  }
  // iOS's WebView draws a .pptx, .xlsx, .docx or .pdf itself; Android's draws none of them.
  const download = query.data ? artifactDownloadUrl({ ...query.data, view_url: viewUrl }) : null;
  if (Platform.OS === 'android' && download && query.data && artifactKind(query.data) === 'pdf') {
    const fileUrl = resolveLocalUrl(download);
    if (!pdfFailure) {
      return (
        <View className="flex-1" style={{ backgroundColor: background, paddingTop: topInset }}>
          <ArtifactPdfView
            key={fileUrl}
            url={fileUrl}
            background={background}
            bottomInset={bottomInset}
            onRefused={onHttpError}
            onFailure={setPdfFailure}
          />
        </View>
      );
    }
    if (pdfFailure === 'failed') {
      return (
        <ViewerStatus
          title={t('artifacts.openError')}
          retryLabel={t('artifacts.retry')}
          onRetry={onRetry}
          onDownload={() => {
            haptics.tap();
            void openLink(fileUrl).catch(() => setPageError(true));
          }}
          topInset={topInset}
        />
      );
    }
  }
  const androidUnsupportedPreview =
    Platform.OS === 'android' &&
    (download != null || (query.data != null && artifactKind(query.data) === 'pdf'));
  if (androidUnsupportedPreview) {
    const fileLabel = query.data?.entry || query.data?.title || t('artifacts.title');
    return (
      <View
        className="flex-1 items-center justify-center gap-3 px-8"
        style={{ paddingTop: topInset, paddingBottom: bottomInset }}>
        <MarkdownText
          selectable
          numberOfLines={2}
          style={[styles.unsupportedTitle, { color: palette.foreground }]}>
          {fileLabel}
        </MarkdownText>
        <MarkdownText
          selectable
          accessibilityLiveRegion="polite"
          style={[styles.unsupportedDetail, { color: palette.mutedForeground }]}>
          {t('artifacts.fileNoPreview')}
        </MarkdownText>
        <View className="mt-2 w-full max-w-[260px] gap-2">
          <Button
            size="lg"
            className="rounded-full"
            onPress={() => {
              haptics.tap();
              void openLink(resolveLocalUrl(viewUrl)).catch(() => setPageError(true));
            }}>
            <Text>{t('artifacts.openInBrowser', 'Open in browser')}</Text>
          </Button>
          {download ? (
            <Button
              variant="secondary"
              size="lg"
              className="rounded-full"
              onPress={() => {
                haptics.tap();
                void openLink(resolveLocalUrl(download)).catch(() => setPageError(true));
              }}>
              <Text>{t('artifacts.download')}</Text>
            </Button>
          ) : null}
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.bodyRoot, { backgroundColor: background }]}>
      {/* Underlay: cached card snapshot (or quiet loader) stays visible until WebView finishes crossfading in. */}
      {!underlayHidden ? (
        <View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { backgroundColor: background, paddingTop: topInset }]}>
          {snapshotUri ? (
            <Image
              source={snapshotUri as ImageRef}
              contentFit="cover"
              style={styles.placeholderSnapshot}
            />
          ) : null}
          <View className="flex-1 items-center justify-center">
            <KortixLoader />
          </View>
        </View>
      ) : null}

      <Animated.View style={[styles.bodyRoot, webViewFadeStyle]}>
        <ArtifactWebView
          key={viewUrl}
          viewUrl={viewUrl}
          background={background}
          topInset={topInset}
          bottomInset={bottomInset}
          showBuiltInLoader={false}
          onLoadEnd={handleLoadEnd}
          onHttpError={onHttpError}
          onLoadError={onLoadError}
        />
      </Animated.View>
    </View>
  );
}

function ViewerStatus({
  title,
  detail,
  retryLabel,
  onRetry,
  onDownload,
  topInset,
}: {
  title: string;
  detail?: string;
  retryLabel?: string;
  onRetry?: () => void;
  onDownload?: () => void;
  topInset: number;
}) {
  const { t } = useTranslation();
  return (
    <View
      className="flex-1 items-center justify-center gap-3 px-8"
      style={{ paddingTop: topInset }}>
      <Text variant="muted" className="text-center" accessibilityLiveRegion="polite">
        {title}
      </Text>
      {detail ? (
        <Text variant="muted" className="text-center">
          {detail}
        </Text>
      ) : null}
      {onRetry && retryLabel ? (
        <Button variant="secondary" size="lg" className="mt-1 rounded-full" onPress={onRetry}>
          <Text>{retryLabel}</Text>
        </Button>
      ) : null}
      {onDownload ? (
        <Button variant="secondary" size="lg" className="mt-1 rounded-full" onPress={onDownload}>
          <Text>{t('artifacts.download')}</Text>
        </Button>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  surface: {
    position: 'absolute',
    top: 0,
    left: 0,
    overflow: 'hidden',
    borderCurve: 'continuous',
  },
  bodyRoot: {
    flex: 1,
  },
  placeholderSnapshot: {
    width: '100%',
    aspectRatio: 16 / 9,
  },
  topScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 19,
  },
  topBarGrabZone: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 20,
  },
  topBarTitle: {
    fontSize: 16,
    lineHeight: 21,
    letterSpacing: -0.25,
  },
  unsupportedTitle: {
    fontFamily: FONT_FAMILY.semibold,
    ...(Platform.OS === 'ios' ? { fontWeight: '600' } : null),
    fontSize: 18,
    lineHeight: 24,
    textAlign: 'center',
  },
  unsupportedDetail: {
    fontFamily: FONT_FAMILY.regular,
    ...(Platform.OS === 'ios' ? { fontWeight: '400' } : null),
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
});
