import { describe, expect, test } from 'bun:test';

import { resolvePixelBotConfig } from '../../internal/components/pixel-bot';
import { type AgentLook, agentBubbleStyle, agentMessageColor, withAvatar, withMessageColor } from './agent-bubble';

const SLUG = 'scout';
const BLUE = '#2b91f7';
const RED = '#e5484d';
const shown = (look: AgentLook) => resolvePixelBotConfig(SLUG, look.color, look.avatar).color.toLowerCase();

test('a picked color gives a tint; none, or anything but #rrggbb, keeps the plain bubble', () => {
  expect(JSON.stringify(agentBubbleStyle('#2B91F7'))).toContain('#2B91F7');
  for (const color of [null, undefined, '', 'blue', '#fff', '#2b91f7; color: red']) expect(agentBubbleStyle(color)).toBeUndefined();
});

test('the style says how light the color is, so a black or a white bubble stays visible', () => {
  expect(agentBubbleStyle('#000000')).toMatchObject({ '--agent-light': 0 });
  expect(agentBubbleStyle('#ffffff')).toMatchObject({ '--agent-light': 1 });
});

describe('the message color and the avatar color', () => {
  const created: AgentLook = { color: BLUE, avatar: { color: BLUE } };

  test('a new message color leaves the avatar as it is, with or without a saved avatar', () => {
    for (const look of [created, { color: BLUE, avatar: undefined }, { color: undefined, avatar: undefined }]) {
      const next = withMessageColor(SLUG, look, RED);
      expect(agentMessageColor(SLUG, next)).toBe(RED);
      expect(shown(next)).toBe(shown(look));
    }
  });

  test('without a color of their own, messages take the avatar color', () => {
    const next = withMessageColor(SLUG, { color: RED, avatar: { color: BLUE } }, undefined);
    expect(agentMessageColor(SLUG, next)).toBe(BLUE);
    expect(shown(next)).toBe(BLUE);
  });

  test('a new avatar takes the messages with it only while the two match', () => {
    expect(withAvatar(SLUG, created, { color: RED })).toEqual({ color: RED, avatar: { color: RED } });
    expect(withAvatar(SLUG, { color: RED, avatar: { color: BLUE } }, { color: '#101010' }).color).toBe(RED);
  });

  test('an avatar reset never takes the color picked for the messages', () => {
    const next = withAvatar(SLUG, { color: RED, avatar: { color: BLUE } }, undefined);
    expect(next.color).toBe(RED);
    expect(shown(next)).toBe(resolvePixelBotConfig(SLUG).color.toLowerCase());
  });
});
