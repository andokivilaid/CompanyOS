import { isProjectGlyphName } from '@kortix/shared';

import { agentFaceOf, type AgentFaces } from '../../../internal/components/agent-faces';
import { exportPixelBotPngDataUrl, resolvePixelBotConfig } from '../../../internal/components/pixel-bot/core';
import { effectiveGridSize } from '../../../internal/components/pixel-bot/react/PixelBotAvatar';
import { glyphPathData, loadGlyphPaths } from '../../../primitives/glyph-face';

/** The chip's mark: 14px, drawn for a 2x screen as `PixelBotAvatar` draws it at that size. */
const FACE_PX = 14;
const FACE_BITMAP_PX = 40;

/**
 * An agent's face as an image URL, for the composer's chip: that chip is plain
 * DOM, so it cannot mount `AgentInlineMark`. Null for My Kortix (it keeps its
 * pixel logo) and where no canvas exists.
 */
export function agentFaceImage(faces: AgentFaces, slug: string): string | null {
  const face = agentFaceOf(faces, slug);
  if (face?.builtin) return null;
  const config = resolvePixelBotConfig(slug, face?.color, face?.avatar);
  return exportPixelBotPngDataUrl(
    { ...config, gridSize: effectiveGridSize(config.gridSize, FACE_PX) },
    { size: FACE_BITMAP_PX, iconPath256: config.displayMode === 'icon' ? glyphPathData(config.iconName) : null },
  );
}

/** Draw every agent chip in `root` again: the faces arrived or changed after the chip was inserted. */
export function repaintAgentFaces(root: HTMLElement, faces: AgentFaces): void {
  const images = [...root.querySelectorAll<HTMLImageElement>('img[data-agent-face]')];
  const paint = () => {
    for (const image of images) {
      const src = agentFaceImage(faces, image.dataset.agentFace ?? '');
      if (src && image.getAttribute('src') !== src) image.src = src;
    }
  };
  paint();
  // A face that shows a catalog glyph needs the glyph paths, which load on demand.
  const needsGlyphs = images.some((image) => {
    const icon = agentFaceOf(faces, image.dataset.agentFace ?? '')?.avatar?.icon_name;
    return !!icon && isProjectGlyphName(icon) && glyphPathData(icon) === undefined;
  });
  if (needsGlyphs) void loadGlyphPaths().then(paint);
}
