/**
 * MarkdownSampleScreen: every markdown construct a reply can hold, still or
 * streamed the way a reply arrives (uneven chunks through the real pacer).
 * Dev builds only: `kortix://markdown-sample`.
 */
import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import type { SessionLogTurn } from '@kortix/sdk';
import { colorScheme as nativewindColorScheme, useColorScheme } from 'nativewind';

import { SessionBusyIndicator } from '@/components/session/session-busy-indicator';
import { TextPartBlock } from '@/components/session/turn/text-part';
import { UserMessage } from '@/components/session/turn/user-message';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { MARKDOWN_SAMPLE } from '@/lib/debug/markdown-sample';
import { useThemeStore } from '@/stores/theme-store';

const CHUNK_MS = 110;

/** The message that starts a streamed run, stamped now: it rises as a real send does. */
const turns = new Map<number, SessionLogTurn>();
function sentTurn(run: number): SessionLogTurn {
  const known = turns.get(run);
  if (known) return known;
  const id = `markdown-sample-${run}`;
  const turn = {
    id,
    user: {
      message_id: id,
      created_at: new Date().toISOString(),
      blocks: [{ block_id: `${id}-text`, type: 'text', text: `Show me the markdown sample, run ${run}` }],
    },
    assistant: [],
    blocks: [],
  } as unknown as SessionLogTurn;
  turns.set(run, turn);
  return turn;
}

export function MarkdownSampleScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const [run, setRun] = useState(0);
  const [length, setLength] = useState(MARKDOWN_SAMPLE.length);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const streaming = length < MARKDOWN_SAMPLE.length;

  useEffect(
    () => () => {
      nativewindColorScheme.set(useThemeStore.getState().preference);
    },
    [],
  );

  useEffect(() => {
    if (!streaming) return;
    const timer = setTimeout(
      () => setLength((at) => Math.min(MARKDOWN_SAMPLE.length, at + 4 + Math.round(Math.random() * 28))),
      length === 0 ? 1500 : CHUNK_MS,
    );
    return () => clearTimeout(timer);
  }, [length, streaming]);

  const stream = useCallback(() => {
    setRun((n) => n + 1);
    setLength(0);
  }, []);

  return (
    <View className="flex-1 bg-background">
      <View className="flex-row items-center justify-between px-4 pb-2" style={{ paddingTop: insets.top + 8 }}>
        <Button variant="ghost" size="sm" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}>
          <Text>Close</Text>
        </Button>
        <View className="flex-row" style={{ gap: 8 }}>
          <Button variant="secondary" size="sm" onPress={() => nativewindColorScheme.set(isDark ? 'light' : 'dark')}>
            <Text>{isDark ? 'Dark' : 'Light'}</Text>
          </Button>
          <Button variant="secondary" size="sm" onPress={stream}>
            <Text>Stream</Text>
          </Button>
        </View>
      </View>
      <ScrollView
        ref={scroll}
        contentContainerStyle={{ padding: 16, paddingBottom: 120 }}
        onContentSizeChange={() => {
          if (streaming) scroll.current?.scrollToEnd({ animated: true });
        }}>
        {run > 0 ? (
          <View style={{ marginHorizontal: -16, marginBottom: 24 }}>
            <UserMessage key={run} turn={sentTurn(run)} isDark={isDark} rewindDisabled />
          </View>
        ) : null}
        <TextPartBlock
          key={run}
          text={MARKDOWN_SAMPLE.slice(0, length)}
          isDark={isDark}
          isStreaming={streaming}
          revealKey={`markdown-sample-${run}`}
        />
        {streaming ? <SessionBusyIndicator sessionId="markdown-sample" style={{ marginTop: 16 }} /> : null}
      </ScrollView>
    </View>
  );
}
