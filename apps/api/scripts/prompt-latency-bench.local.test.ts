import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canaryEvent } from './prompt-latency-bench';

// Two processes read two clocks, so a loaded CI runner adds scheduling skew. The
// error the test looks for is the missing one-second attach gap, five times this.
const CLOCK_SKEW_MS = 200;

// The contract is the real bench process, HTTP requests and SSE reader. No model or cloud calls.
for (const mode of ['text', 'reasoning', 'snapshot', 'snapshot-only', 'untyped', 'no-answer', 'empty', 'unrelated', 'failed', 'three-turns', 'native-stop', 'native-aborted', 'native-aborted-three-turns', 'native-unrelated-aborted']) {
  test.concurrent(`local canary measures assistant answer text: ${mode}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canary-text-'));
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let createdAt = 0;
    let sentAt = 0;
    let answerAt = 0;
    let createCount = 0;
    let promptCount = 0;
    let deleteCount = 0;
    let previous = 'previous-turn';
    const send = (type: string, payload: object) => {
      stream?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, payload })}\n\n`));
    };
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        expect(req.headers.get('authorization')).toBe('Bearer synthetic-token');
        const path = new URL(req.url).pathname;
        if (req.method === 'DELETE') { deleteCount++; return Response.json({}); }
        if (path.endsWith('/sessions')) {
          createdAt = performance.now(); createCount++;
          return Response.json({ session_id: 'synthetic-session' });
        }
        if (path.endsWith('/start')) return Response.json({ stage: 'ready', sandbox: { external_id: 'synthetic-box', provider: 'local' } });
        if (path.endsWith('/kortix/health')) return Response.json({ runtimeReady: true, harness: 'pi' });
        if (path.endsWith('/events')) {
          return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }), {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        if (path.endsWith('/prompts')) {
          const body = await req.json();
          sentAt = performance.now(); promptCount++;
          if (!body || typeof body !== 'object' || !('message_id' in body) || typeof body.message_id !== 'string') {
            return new Response('missing message_id', { status: 400 });
          }
          const parent = body.message_id;
          if (mode.startsWith('native-')) {
            // The SSE frames kortixd's pi translator (`harness/pi/turn-events.ts`) publishes for
            // one text turn "pong", recorded from it. Inline: a test outside kortixd does not import
            // its source (tests/unit/kortixd-package-boundary.test.ts).
            const id = `native-assistant-${promptCount}`;
            const session = { sessionID: 'synthetic-session' };
            const info = {
              id, role: 'assistant', ...session, parentID: parent, time: { created: 0 }, modelID: 'loopback-model', providerID: 'kortix',
              agent: 'kortix', mode: 'kortix', path: { cwd: '/workspace', root: '/workspace' }, cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            };
            const textPart = (text: string) => ({ ...session, time: 0, part: { id: `${id}-p0`, messageID: id, ...session, text, type: 'text' } });
            send('session.status', { ...session, status: { type: 'busy' } });
            send('message.updated', { ...session, info });
            send('message.part.updated', textPart(''));
            answerAt = performance.now();
            send('message.part.delta', { ...session, messageID: id, partID: `${id}-p0`, field: 'text', delta: 'pong' });
            send('message.part.updated', textPart('pong'));
            const aborted = mode.startsWith('native-aborted')
              ? { error: { name: 'MessageAbortedError', data: { message: 'The message was aborted' }, code: 'aborted' } }
              : {};
            send('message.updated', { ...session, info: { ...info, time: { created: 0, completed: 0 }, ...aborted } });
            if (mode === 'native-unrelated-aborted') {
              send('message.updated', { info: { id: 'unrelated', role: 'assistant', parentID: 'other-prompt', error: { code: 'aborted' } } });
            }
            send('session.status', { ...session, status: { type: 'idle' } });
            send('session.idle', session);
            return Response.json({ prompt_id: `prompt-${promptCount}` }, { status: 202 });
          }
          const message = `assistant-${promptCount}`;
          const info = (id: string, role: string, parentID: string) => send('message.updated', { info: { id, role, parentID, modelID: 'loopback-model' } });
          const part = (messageID: string, id: string, type: string, text: string) => send('message.part.updated', { part: { messageID, id, type, text } });
          const delta = (messageID: string, partID: string, text: string, field = 'text') => send('message.part.delta', { messageID, partID, field, delta: text });
          send('session.status', { status: { type: 'busy' } });
          // Replayed assistant text, user text, a tool delta and unknown frames cannot be an answer.
          if (!['snapshot-only', 'empty'].includes(mode)) {
            info('stale', 'assistant', previous); part('stale', 'stale-text', 'text', 'pong'); delta('stale', 'stale-text', 'pong');
            info(parent, 'user', parent); part(parent, 'user-text', 'text', 'pong'); delta(parent, 'user-text', 'pong');
          }
          if (mode !== 'untyped') info(message, 'assistant', mode === 'unrelated' ? 'other-prompt' : parent);
          if (!['snapshot-only', 'empty'].includes(mode)) {
            part(message, 'tool', 'tool', 'pong'); delta(message, 'tool', 'pong');
            delta(message, 'unknown', 'pong');
            part(message, 'empty', 'text', ''); delta(message, 'empty', ''); delta(message, 'empty', 'pong', 'input');
            send('unknown', { text: 'pong' });
          }
          if (mode === 'reasoning' || mode === 'no-answer') {
            delta(message, 'thinking', 'thinking');
            part(message, 'thinking', 'reasoning', 'thinking');
          }
          // Real process transport needs a bounded separation; the gap is measured, not inferred.
          setTimeout(() => {
            if (!['no-answer', 'empty'].includes(mode)) {
              answerAt = performance.now();
              if (mode === 'untyped') {
                delta(message, 'answer', 'pong');
                // Metadata arrives later, but the original receive time belongs to the text delta.
                setTimeout(() => {
                  part(message, 'answer', 'text', 'pong');
                  info(message, 'assistant', parent);
                  send('session.idle', {});
                }, 70);
                return;
              }
              part(message, 'answer', 'text', mode.startsWith('snapshot') ? 'pong' : '');
              if (!mode.startsWith('snapshot')) delta(message, 'answer', 'pong');
              part(message, 'answer', 'text', 'pong');
            }
            if (mode === 'failed') send('session.error', { error: 'synthetic failure' });
            send('session.idle', {});
          }, mode === 'reasoning' ? 100 : 15);
          previous = parent;
          return Response.json({ prompt_id: `prompt-${promptCount}` }, { status: 202 });
        }
        return new Response('unexpected local path', { status: 404 });
      },
    });
    try {
      const output = join(dir, 'results.jsonl');
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'prompt-latency-bench.ts')], {
        env: { ...process.env, BENCH_API: `http://127.0.0.1:${server.port}/v1`, BENCH_TOKEN: 'synthetic-token', BENCH_PROJECT: 'synthetic-project',
          BENCH_SESSIONS: '1', BENCH_TURNS: mode.endsWith('three-turns') ? '3' : '1', BENCH_TURN_GAP_MS: '0', BENCH_FLOW: 'api', BENCH_OUT: output,
          BENCH_MODEL: 'loopback-model', BENCH_KEEP: '0', BENCH_API_LOG: '', BENCH_DB_URL: '', BENCH_BETTERSTACK_TOKEN: '', BENCH_BETTERSTACK_HOST: '' },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(code, stderr).toBe(0);
      const rows = (await readFile(output, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      expect(rows).toHaveLength(1);
      expect(createCount).toBe(1); expect(deleteCount).toBe(1);
      expect(promptCount).toBe(mode.endsWith('three-turns') ? 3 : 1);
      const s = rows[0];
      const event = canaryEvent(s);
      const t = s.turns[mode.endsWith('three-turns') ? 2 : 0];
      // Preserve the historical clocks and outcome. They intentionally accept any first delta.
      expect(event.canary_schema).toBe(2);
      expect(event.canary_cold_ttft_ms).toBe(['snapshot-only', 'empty'].includes(mode) ? null : s.readyMs + s.turns[0].firstTokenMs);
      expect(event.canary_ttft_ms).toBe(s.turns[0].firstTokenMs);
      expect(event.canary_warm_ttft_ms).toBe(mode.endsWith('three-turns') ? t.firstTokenMs : null);
      if (mode.startsWith('native-')) {
        expect(t.text).toBe('pong');
        expect(t.error).toBeUndefined();
        expect(t.textFailed === true).toBe(mode.startsWith('native-aborted'));
      }
      expect(event.canary_outcome).toBe(['failed', 'empty'].includes(mode) ? 'failed' : mode === 'snapshot-only' ? 'unknown' : 'succeeded');
      if (['no-answer', 'empty', 'unrelated'].includes(mode)) {
        expect(t.firstTextMs).toBeNull();
        expect(t.createToFirstTextMs).toBeNull();
        expect(event.canary_cold_first_text_ms).toBeNull();
        expect(event.canary_first_text_ms).toBeNull();
      } else {
        if (mode === 'snapshot-only') expect(t.firstTokenMs).toBeNull();
        else if (mode.startsWith('native-')) expect(t.firstTextMs).toBe(t.firstTokenMs);
        else expect(t.firstTextMs).toBeGreaterThan(t.firstTokenMs);
        expect(Math.abs(t.firstTextMs - (answerAt - sentAt))).toBeLessThan(CLOCK_SKEW_MS);
        expect(Math.abs(t.createToFirstTextMs - (answerAt - createdAt))).toBeLessThan(CLOCK_SKEW_MS);
        const gap = sentAt - createdAt - s.readyMs;
        expect(gap).toBeGreaterThan(950);
        // The peer handles each request after the client's clock starts. Allow
        // loopback scheduling skew, but not the missing one-second attach gap.
        expect(Math.abs(t.createToFirstTextMs - s.readyMs - gap - t.firstTextMs)).toBeLessThan(CLOCK_SKEW_MS);
        if (mode === 'reasoning') expect(t.firstTextMs).toBeGreaterThan(80);
        if (mode === 'failed' || mode.startsWith('native-aborted')) {
          expect(event.canary_cold_first_text_ms).toBeNull();
          expect(event.canary_first_text_ms).toBeNull();
          for (const row of ['create→first assistant text (T1)', 'POST→first assistant text']) {
            expect(stdout.split('\n').find((line) => line.startsWith(row))).toMatch(/\s0\s+-\s+-$/);
          }
        } else {
          expect(event.canary_cold_first_text_ms).toBe(s.turns[0].createToFirstTextMs);
          expect(event.canary_first_text_ms).toBe(s.turns[0].firstTextMs);
          expect(stdout).toContain('create→first assistant text (T1)');
        }
      }
      console.log(`${mode}: attach/send gap=${Math.round(sentAt - createdAt - s.readyMs)}ms; historical=${event.canary_cold_ttft_ms}ms; answer=${event.canary_cold_first_text_ms}ms`);
    } finally {
      server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
}
