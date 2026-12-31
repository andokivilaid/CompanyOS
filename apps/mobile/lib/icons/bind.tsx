import type { IconProps, IconWeight } from 'phosphor-react-native';
import * as React from 'react';
import type { ViewStyle } from 'react-native';
import Svg, { Path } from 'react-native-svg';

import { DEFAULT_ICON_WEIGHT } from './icon-config';
import { ICON_PATHS, type IconGlyphName, type IconGraphic, type IconPathLayer } from './paths.generated';

/** Props every app icon accepts. `weight` exists only as the solid-intent override. */
export type AppIconProps = Omit<IconProps, 'weight'> & { weight?: 'fill' };

/** An icon component from `@/lib/icons` — use it wherever an icon is passed as a value. */
export type AppIcon = React.ComponentType<AppIconProps>;

const DEFAULT_ICON_COLOR = '#000';
/**
 * Keyline stroke in viewBox units. With the cropped viewBox below it draws at
 * about 2.2pt on a 24pt icon (Jay, 2026-12-21: heavier strokes, ChatGPT iOS).
 */
const KEYLINE_STROKE_WIDTH = 2;
/**
 * Every glyph draws ~12% larger in the same box: the viewBox crops the empty
 * keyline margin. `overflow: visible` keeps a stroke on the edge unclipped.
 */
const KEYLINE_VIEWBOX = '1.25 1.25 21.5 21.5';
const PHOSPHOR_VIEWBOX = '13 13 230 230';
const MIRROR_STYLE: ViewStyle = { transform: [{ scaleX: -1 }] };
const OVERFLOW_VISIBLE: ViewStyle = { overflow: 'visible' };

function resolveGraphic(glyph: IconGlyphName, weight: IconWeight): IconGraphic | undefined {
  const data = ICON_PATHS[weight]?.[glyph];
  if (data !== undefined) return data;
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    console.warn(
      `[icons] Missing baked "${weight}" path for "${glyph}". Add "${glyph}" to STATIC_FILL_ICONS in scripts/bake-icons.ts and run \`bun scripts/bake-icons.ts\`.`,
    );
  }
  return ICON_PATHS[DEFAULT_ICON_WEIGHT]?.[glyph] ?? ICON_PATHS.regular?.[glyph];
}

function renderLayer(layer: IconPathLayer, color: string, key: number) {
  const [d, mode, sw] = layer;
  if (mode === 's') {
    return (
      <Path
        key={key}
        d={d}
        stroke={color}
        strokeWidth={sw ?? KEYLINE_STROKE_WIDTH}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    );
  }
  return <Path key={key} d={d} fill={color} fillRule={mode === 'e' ? 'evenodd' : undefined} />;
}

function renderBakedIcon(glyph: IconGlyphName, resolvedWeight: IconWeight, props: AppIconProps) {
  const {
    size = 24,
    color = DEFAULT_ICON_COLOR,
    mirrored = false,
    style,
    testID,
    title,
    titleId,
    weight: _weight,
    duotoneColor: _duotoneColor,
    duotoneOpacity: _duotoneOpacity,
    ...rest
  } = props;

  const data = resolveGraphic(glyph, resolvedWeight);
  if (!data) return null;

  const svgStyle = mirrored ? [OVERFLOW_VISIBLE, style, MIRROR_STYLE] : [OVERFLOW_VISIBLE, style];

  if (data.vb === 24 && data.m === 's') {
    return (
      <Svg
        width={size}
        height={size}
        viewBox={KEYLINE_VIEWBOX}
        fill="none"
        color={color}
        style={svgStyle}
        testID={testID}
        title={title}
        aria-labelledby={titleId}
        {...(rest as object)}>
        {typeof data.d === 'string' ? (
          <Path
            d={data.d}
            stroke={color}
            strokeWidth={KEYLINE_STROKE_WIDTH}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        ) : (
          data.d.map((d, index) => (
            <Path
              key={index}
              d={d}
              stroke={color}
              strokeWidth={KEYLINE_STROKE_WIDTH}
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
          ))
        )}
      </Svg>
    );
  }

  if (data.vb === 24 && data.m === 'm') {
    return (
      <Svg
        width={size}
        height={size}
        viewBox={KEYLINE_VIEWBOX}
        fill="none"
        color={color}
        style={svgStyle}
        testID={testID}
        title={title}
        aria-labelledby={titleId}
        {...(rest as object)}>
        {data.p.map((layer, index) => renderLayer(layer, color, index))}
      </Svg>
    );
  }

  const viewBox = data.vb === 24 ? KEYLINE_VIEWBOX : PHOSPHOR_VIEWBOX;
  const fillRule = data.vb === 24 && data.eo === 1 ? 'evenodd' : undefined;

  return (
    <Svg
      width={size}
      height={size}
      viewBox={viewBox}
      fill={color}
      color={color}
      style={svgStyle}
      testID={testID}
      title={title}
      aria-labelledby={titleId}
      {...(rest as object)}>
      {typeof data.d === 'string' ? (
        <Path d={data.d} fill={color} fillRule={fillRule} />
      ) : (
        data.d.map((d, index) => <Path key={index} d={d} fill={color} fillRule={fillRule} />)
      )}
    </Svg>
  );
}

/**
 * Binds `DEFAULT_ICON_WEIGHT` onto a baked glyph from `paths.generated.ts`.
 * Call sites may pass `weight="fill"` for a solid glyph; every other weight is
 * disallowed by `icon-imports.test.ts`.
 */
export function withAppWeight(glyph: IconGlyphName, name: string): AppIcon {
  const Bound = React.memo(function AppIcon(props: AppIconProps) {
    return renderBakedIcon(glyph, props.weight ?? DEFAULT_ICON_WEIGHT, props);
  });
  Bound.displayName = name;
  return Bound;
}

/**
 * Binds one fixed weight onto a baked glyph, for the rare registry entry
 * whose web counterpart pins a weight (web `PencilSimpleIcon weight="regular"`
 * on the message edit button). Call sites still never pass `weight`.
 */
export function withFixedWeight(glyph: IconGlyphName, weight: IconWeight, name: string): AppIcon {
  const Bound = React.memo(function AppIcon(props: AppIconProps) {
    return renderBakedIcon(glyph, weight, props);
  });
  Bound.displayName = name;
  return Bound;
}
