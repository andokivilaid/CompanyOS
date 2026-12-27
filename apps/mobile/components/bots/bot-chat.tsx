/**
 * The glue between an Agent and the project screens (`AgentChatPage`, and an
 * older server's chat session in ProjectScreen):
 *
 * - `useMarkBotReadWhileVisible` marks the chat read while it is on screen
 *   and the app is in front (`useMarkBotRead`), once per reply.
 * - `BotThreadMark` is the Bot's pixel mark beside its name in the header.
 */

import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useMarkBotRead } from '@kortix/sdk/react';
import type { Bot } from '@kortix/sdk';

import { AgentPixelMark } from '@/components/session/tool/shared/agent-pixel-mark';
import { botMarkSlug, shouldMarkBotRead } from '@/lib/bots/bot-rows';

function useAppActive(): boolean {
  const [active, setActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => sub.remove();
  }, []);
  return active;
}

/** Marks the Bot's chat read while it shows (`visible`) and the app is in front. */
export function useMarkBotReadWhileVisible(projectId: string, bot: Bot | null, visible: boolean) {
  const { mutate } = useMarkBotRead(projectId);
  const appActive = useAppActive();
  const lastMarkedRef = useRef<string | null>(null);
  const botId = bot?.bot_id ?? null;
  const unread = bot?.unread === true;
  const markKey = `${botId}:${bot?.last_message?.at ?? ''}`;
  const shown = visible && appActive && !!botId;
  useEffect(() => {
    if (!botId) return;
    if (!shouldMarkBotRead({ visible: shown, unread, markKey, lastMarkedKey: lastMarkedRef.current })) return;
    lastMarkedRef.current = markKey;
    mutate(botId);
  }, [shown, unread, markKey, botId, mutate]);
}

export function BotThreadMark({ bot }: { bot: Pick<Bot, 'bot_id' | 'builtin'> }) {
  return <AgentPixelMark slug={botMarkSlug(bot)} />;
}
