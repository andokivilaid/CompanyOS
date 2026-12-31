/**
 * Which artifact the viewer sheet shows (`ArtifactViewerSheet`, mounted once
 * in the project screen). The Artifacts page rows and a session's `show` rows
 * and message links all open HERE, so the page or the thread stays mounted
 * underneath and the sheet's X returns to the same place.
 *
 * `projectId` is the project whose viewer is mounted: a link opens here only
 * when it names an artifact of that project (`openArtifactLink`).
 *
 * Holds ids and a title only, never the signed `view_url`: the sheet reads the
 * artifact itself, so a reopened artifact always gets a fresh URL.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

function parseSavedViewers(persisted: unknown): Record<string, ArtifactViewerTarget> {
  if (!persisted || typeof persisted !== 'object') return {};
  const byUser = (persisted as { byUser?: unknown }).byUser;
  if (!byUser || typeof byUser !== 'object' || Array.isArray(byUser)) return {};
  const parsed: Record<string, ArtifactViewerTarget> = {};
  for (const [userId, raw] of Object.entries(byUser)) {
    if (!raw || typeof raw !== 'object') return {};
    const { projectId, artifactId, title } = raw as Record<string, unknown>;
    if (typeof projectId !== 'string' || projectId.length === 0) return {};
    if (typeof artifactId !== 'string' || artifactId.length === 0) return {};
    if (title !== undefined && typeof title !== 'string') return {};
    parsed[userId] = title === undefined ? { projectId, artifactId } : { projectId, artifactId, title };
  }
  return parsed;
}

export interface ArtifactViewerTarget {
  projectId: string;
  artifactId: string;
  /** Shown in the title row until the artifact loads. */
  title?: string;
  /**
   * Shown although it belongs to another project than the mounted one (the
   * Inbox lists every workspace). A saved one is not restored: `bind` drops it.
   */
  anyProject?: boolean;
}

export interface ArtifactSourceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ArtifactViewerTransition {
  /** Measured window bounds of the tapped card/row for FLIP expansion. */
  sourceRect?: ArtifactSourceRect | null;
  /** Corner radius of the tapped card/row (default 24 for cards, 14 for rows). */
  sourceRadius?: number;
  /** Already-decoded expo-image ImageRef or source URI for zero-flash reveal. */
  snapshotUri?: unknown;
}

export interface WindowSize {
  width: number;
  height: number;
}

export interface FlipFrame {
  /** Center-relative horizontal translation (0 when fully expanded). */
  translateX: number;
  /** Center-relative vertical translation (0 when fully expanded). */
  translateY: number;
  /** Horizontal scale ratio (sourceWidth / windowWidth at 0, 1 at 1). */
  scaleX: number;
  /** Vertical scale ratio (sourceHeight / windowHeight at 0, 1 at 1). */
  scaleY: number;
  /** Interpolated bounding frame in window coordinates. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Interpolated continuous corner radius (sourceRadius at 0, 0 at 1). */
  borderRadius: number;
  /** Dimmed backdrop opacity (0 at 0, 1 at 1). */
  backdropOpacity: number;
}

/**
 * Pure FLIP geometry interpolation (UI-thread worklet & unit-tested).
 *
 * Maps `progress` in `[0, 1]` from `sourceRect` (card bounds) to fullscreen
 * `{ x: 0, y: 0, width: windowSize.width, height: windowSize.height }` using
 * center-origin GPU transform values (`translateX`, `translateY`, `scaleX`,
 * `scaleY`) so the viewer never triggers layout recalculation on scroll/drag.
 *
 * When `sourceRect` is absent (opened from a chat link or persisted resume),
 * falls back to a subtle `scale(0.95) + translateY(20)` reveal.
 */
export function computeFlipFrame(
  sourceRect: ArtifactSourceRect | null | undefined,
  windowSize: WindowSize,
  progress: number,
  sourceRadius = 24
): FlipFrame {
  'worklet';
  const clamped = Math.max(0, Math.min(1, progress));
  const winW = Math.max(1, windowSize.width);
  const winH = Math.max(1, windowSize.height);
  const safeRadius = Math.max(0, sourceRadius);

  if (!sourceRect || sourceRect.width <= 0 || sourceRect.height <= 0) {
    const fallbackScale = 0.95 + 0.05 * clamped;
    const fallbackY = 20 * (1 - clamped);
    return {
      translateX: 0,
      translateY: fallbackY,
      scaleX: fallbackScale,
      scaleY: fallbackScale,
      x: 0,
      y: fallbackY,
      width: winW,
      height: winH,
      borderRadius: Math.max(0, safeRadius * (1 - clamped)),
      backdropOpacity: clamped,
    };
  }

  const startScaleX = Math.max(0.05, sourceRect.width / winW);
  const startScaleY = Math.max(0.05, sourceRect.height / winH);
  const startCenterX = sourceRect.x + sourceRect.width / 2;
  const startCenterY = sourceRect.y + sourceRect.height / 2;
  const endCenterX = winW / 2;
  const endCenterY = winH / 2;

  // Preserve subtle spring settle above 1 while clamping lower bound & radius.
  const t = Math.max(0, Math.min(1.04, progress));
  const inv = 1 - t;

  const translateX = (startCenterX - endCenterX) * inv;
  const translateY = (startCenterY - endCenterY) * inv;
  const scaleX = Math.max(0.05, startScaleX + (1 - startScaleX) * t);
  const scaleY = Math.max(0.05, startScaleY + (1 - startScaleY) * t);

  const width = Math.max(1, sourceRect.width + (winW - sourceRect.width) * clamped);
  const height = Math.max(1, sourceRect.height + (winH - sourceRect.height) * clamped);
  const x = sourceRect.x * (1 - clamped);
  const y = sourceRect.y * (1 - clamped);
  const borderRadius = Math.max(0, safeRadius * (1 - clamped));

  return {
    translateX,
    translateY,
    scaleX,
    scaleY,
    x,
    y,
    width,
    height,
    borderRadius,
    backdropOpacity: clamped,
  };
}

function cleanTarget(target: ArtifactViewerTarget): ArtifactViewerTarget {
  return {
    projectId: target.projectId,
    artifactId: target.artifactId,
    ...(target.title === undefined ? {} : { title: target.title }),
    ...(target.anyProject ? { anyProject: true } : {}),
  };
}

interface OpenArtifactViewer {
  (target: ArtifactViewerTarget, transition?: ArtifactViewerTransition): void;
  (projectId: string, artifactId: string, title?: string, transition?: ArtifactViewerTransition): void;
}

interface ArtifactViewerState {
  /** The project whose viewer is mounted, or null outside a project. */
  projectId: string | null;
  target: ArtifactViewerTarget | null;
  userId: string | null;
  byUser: Record<string, ArtifactViewerTarget>;
  /** Ephemeral in-memory FLIP transition origin (never persisted). */
  sourceRect: ArtifactSourceRect | null;
  /** Ephemeral corner radius matching the tapped card/row (never persisted). */
  sourceRadius: number;
  /** Ephemeral decoded preview snapshot for zero-flash expansion (never persisted). */
  snapshotUri: unknown;
  bind: (userId: string | null, projectId: string) => void;
  reset: () => void;
  setProjectId: (projectId: string | null) => void;
  open: OpenArtifactViewer;
  close: () => void;
}

export const useArtifactViewerStore = create<ArtifactViewerState>()(
  persist(
    (set) => ({
      projectId: null,
      target: null,
      userId: null,
      byUser: {},
      sourceRect: null,
      sourceRadius: 0,
      snapshotUri: null,
      bind: (userId, projectId) =>
        set((state) => {
          const saved = userId ? state.byUser[userId] : undefined;
          const target = saved?.projectId === projectId ? saved : null;
          // An explicit project switch ends the old viewer, not an app restart.
          const byUser =
            userId && saved && !target
              ? Object.fromEntries(Object.entries(state.byUser).filter(([id]) => id !== userId))
              : state.byUser;
          return {
            userId,
            projectId,
            target,
            byUser,
            sourceRect: null,
            sourceRadius: 0,
            snapshotUri: null,
          };
        }),
      setProjectId: (projectId) => set({ projectId }),
      open: ((
        targetOrProjectId: ArtifactViewerTarget | string,
        transitionOrArtifactId?: ArtifactViewerTransition | string,
        title?: string,
        transitionArg?: ArtifactViewerTransition
      ) => {
        const nextTarget =
          typeof targetOrProjectId === 'string'
            ? cleanTarget({
                projectId: targetOrProjectId,
                artifactId: transitionOrArtifactId as string,
                title,
              })
            : cleanTarget(targetOrProjectId);
        const transition =
          typeof targetOrProjectId === 'string'
            ? transitionArg
            : (transitionOrArtifactId as ArtifactViewerTransition | undefined);
        const sourceRect = transition?.sourceRect ?? null;
        const sourceRadius =
          transition?.sourceRadius ?? (sourceRect ? 24 : 0);
        const snapshotUri = transition?.snapshotUri ?? null;
        set((state) => ({
          target: nextTarget,
          byUser: state.userId ? { ...state.byUser, [state.userId]: nextTarget } : state.byUser,
          sourceRect,
          sourceRadius,
          snapshotUri,
        }));
      }) as OpenArtifactViewer,
      close: () =>
        set((state) => ({
          target: null,
          sourceRect: null,
          sourceRadius: 0,
          snapshotUri: null,
          byUser: Object.fromEntries(
            Object.entries(state.byUser).filter(([id]) => id !== state.userId)
          ),
        })),
      reset: () =>
        set({
          projectId: null,
          userId: null,
          target: null,
          byUser: {},
          sourceRect: null,
          sourceRadius: 0,
          snapshotUri: null,
        }),
    }),
    {
      name: 'kortix.artifactViewer',
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (state) => ({ byUser: state.byUser }),
      merge: (persisted, current) => ({
        ...current,
        byUser: parseSavedViewers(persisted),
      }),
    }
  )
);
