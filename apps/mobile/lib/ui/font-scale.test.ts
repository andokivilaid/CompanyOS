import { describe, expect, test } from 'bun:test';
import { BUTTON_LABEL_MAX_FONT_SCALE, maxFontScaleForBox } from './font-scale';
import { BUTTON_BOX } from './hit-target';
import mobileType from './type-scale.json';

describe('maxFontScaleForBox', () => {
  test('scale at which the line fills the box, floored to 0.05', () => {
    expect(maxFontScaleForBox(36, 20)).toBe(1.8);
    expect(maxFontScaleForBox(44, 24)).toBe(1.8);
    expect(maxFontScaleForBox(40, 20)).toBe(2);
  });
  test('never below 1: the default size is never shrunk', () => {
    expect(maxFontScaleForBox(16, 20)).toBe(1);
  });
  test('the capped line never exceeds the box', () => {
    for (const [box, line] of [[36, 20], [44, 24], [48, 24], [33, 17]] as const) {
      expect(line * maxFontScaleForBox(box, line)).toBeLessThanOrEqual(box);
    }
  });
});

test('every button label keeps a quarter of its box free at its largest', () => {
  const lines = { sm: 20, default: 20, lg: mobileType.body.lineHeight, xl: mobileType.body.lineHeight };
  for (const size of ['sm', 'default', 'lg', 'xl'] as const) {
    expect(lines[size] * BUTTON_LABEL_MAX_FONT_SCALE[size]).toBeLessThanOrEqual(BUTTON_BOX[size].height * 0.76);
  }
});
