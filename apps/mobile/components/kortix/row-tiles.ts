/**
 * Android draws a group of rows as separate tiles: 2dp apart, the group's outer
 * corners round and its inner ones tight, no hairlines. iOS keeps one inset card.
 */
import { Platform, type ViewStyle } from 'react-native';

export const TILES = Platform.OS === 'android';
const TILE_GAP = 2;
const TILE_INNER_RADIUS = 5;

export function tileStyle(first: boolean, last: boolean, radius: number): ViewStyle {
  return {
    borderTopLeftRadius: first ? radius : TILE_INNER_RADIUS,
    borderTopRightRadius: first ? radius : TILE_INNER_RADIUS,
    borderBottomLeftRadius: last ? radius : TILE_INNER_RADIUS,
    borderBottomRightRadius: last ? radius : TILE_INNER_RADIUS,
    marginTop: first ? 0 : TILE_GAP,
  };
}
