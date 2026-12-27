import { describe, expect, test } from 'bun:test';

import { bootClaimHoldEligible, convertPendingPromptToInboxRow, firstPromptPersonId } from './pending-prompt';

const BASE = {
  projectId: 'proj-1',
  accountId: 'acct-1',
  sessionId: 'sess-1',
  actorUserId: 'user-1',
  nowMs: 1_770_000_000_000,
};

describe('convertPendingPromptToInboxRow', () => {
  test('a text prompt becomes one durable row plus metadata picks without the text', () => {
    const result = convertPendingPromptToInboxRow({
      ...BASE,
      pendingPrompt: {
        text: 'Map this parcel.',
        agent: 'default',
        model: { providerID: 'kortix', modelID: 'claude-sonnet-4-5' },
        variant: 'high',
        attachment_names: ['parcel.geojson'],
      },
    });

    expect(result.error).toBeNull();
    expect(result.metadataPicks).toEqual({
      agent: 'default',
      model: { providerID: 'kortix', modelID: 'claude-sonnet-4-5' },
      variant: 'high',
      attachment_names: ['parcel.geojson'],
    });
    const values = result.rowValues as any;
    expect(values.commandType).toBe('continue_session');
    expect(values.idempotencyKey).toBe('prompt:sess-1:pending-first');
    expect(values.payload.clientMessageId).toBe('pending:sess-1');
    expect(values.payload.wireMessageId).toMatch(/^msg_[0-9a-f]{12}[A-Za-z0-9]{14}$/);
    expect(values.payload.remintOnDelivery).toBe(true);
    expect(values.payload.parts).toEqual([{ type: 'text', text: 'Map this parcel.' }]);
    expect(values.payload.overrides).toEqual({
      agent: 'default',
      model: { providerID: 'kortix', modelID: 'claude-sonnet-4-5' },
      variant: 'high',
      directory: null,
    });
  });

  test('explicit parts (data-URL attachments) win over the flat text', () => {
    const result = convertPendingPromptToInboxRow({
      ...BASE,
      pendingPrompt: {
        text: 'Look at this screenshot.',
        parts: [
          { type: 'text', text: 'Look at this screenshot.' },
          { type: 'file', mime: 'image/png', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', filename: 's.png' },
        ],
      },
    });
    expect(result.error).toBeNull();
    expect((result.rowValues as any).payload.parts).toHaveLength(2);
  });

  test('an empty prompt makes no row and no error — picks still stored', () => {
    const result = convertPendingPromptToInboxRow({
      ...BASE,
      pendingPrompt: { text: '   ', agent: 'default' },
    });
    expect(result.rowValues).toBeNull();
    expect(result.error).toBeNull();
    expect(result.metadataPicks).toEqual({ agent: 'default' });
  });

  test('a part-level refusal surfaces as an error, never a silent drop', () => {
    const result = convertPendingPromptToInboxRow({
      ...BASE,
      pendingPrompt: {
        text: 'x',
        parts: Array.from({ length: 65 }, () => ({ type: 'text', text: 'x' })),
      },
    });
    expect(result.rowValues).toBeNull();
    expect(result.error).toContain('1..');
    expect(result.code).toBeUndefined();
  });

  test('a file the upload type policy refuses carries its code, for a 415', () => {
    const page = Buffer.from('<!doctype html>').toString('base64');
    const result = convertPendingPromptToInboxRow({
      ...BASE,
      pendingPrompt: { parts: [{ type: 'file', mime: 'image/png', url: `data:image/png;base64,${page}`, filename: 's.png' }] },
    });
    expect(result).toMatchObject({ rowValues: null, code: 'upload_content_mismatch' });
  });
});

describe('bootClaimHoldEligible: only a prompt the boot claim delivers as the drain would', () => {
  const row = (pendingPrompt: Record<string, unknown>) =>
    convertPendingPromptToInboxRow({ ...BASE, pendingPrompt: { agent: null, model: null, variant: null, ...pendingPrompt } }).rowValues;
  const ctx = { agentName: 'default', sessionModel: 'kortix/claude-sonnet-4-5', spaceId: null, forked: false, callerSessionId: null };
  const sonnet = { providerID: 'kortix', modelID: 'claude-sonnet-4-5' };

  test('a text prompt with the picks the box boots with is held', () => {
    expect(bootClaimHoldEligible({ ...ctx, rowValues: row({ text: 'hi' }) })).toBe(true);
    expect(bootClaimHoldEligible({ ...ctx, rowValues: row({ text: 'hi', agent: 'default', model: sonnet, variant: 'high' }) })).toBe(true);
  });

  test('anything the proxy step or the drain handles goes as before', () => {
    const file = { type: 'file', mime: 'image/png', url: 'https://example.test/a.png', filename: 'a.png' };
    const withFile = row({ text: 'hi', parts: [{ type: 'text', text: 'hi' }, file] });
    expect((withFile?.payload as { parts?: unknown[] } | undefined)?.parts).toHaveLength(2);
    expect(bootClaimHoldEligible({ ...ctx, rowValues: withFile })).toBe(false);
    expect(bootClaimHoldEligible({ ...ctx, rowValues: row({ text: 'hi', agent: 'researcher' }) })).toBe(false);
    expect(bootClaimHoldEligible({ ...ctx, rowValues: row({ text: 'hi', model: { providerID: 'kortix', modelID: 'gpt-5' } }) })).toBe(false);
    expect(bootClaimHoldEligible({ ...ctx, rowValues: row({ text: 'hi', directory: '/workspace/app' }) })).toBe(false);
    expect(bootClaimHoldEligible({ ...ctx, sessionModel: 'claude-agent/claude-opus-4-1', rowValues: row({ text: 'hi' }) })).toBe(false);
    expect(bootClaimHoldEligible({ ...ctx, spaceId: 'space-1', rowValues: row({ text: 'hi' }) })).toBe(false);
    expect(bootClaimHoldEligible({ ...ctx, forked: true, rowValues: row({ text: 'hi' }) })).toBe(false);
    expect(bootClaimHoldEligible({ ...ctx, callerSessionId: 'sess-parent', rowValues: row({ text: 'hi' }) })).toBe(false);
    expect(bootClaimHoldEligible({ ...ctx, rowValues: null })).toBe(false);
  });
});

describe('firstPromptPersonId', () => {
  const composed = (authorSessionId: string | null = null) => {
    const { rowValues } = convertPendingPromptToInboxRow({ ...BASE, authorSessionId, pendingPrompt: { text: 'hello' } });
    return { sessionId: BASE.sessionId, idempotencyKey: rowValues!.idempotencyKey ?? null, actorUserId: BASE.actorUserId, payload: rowValues!.payload };
  };

  test('the person who composed it; nobody when an agent created the session', () => {
    expect(firstPromptPersonId(composed())).toBe('user-1');
    expect(firstPromptPersonId(composed('agent-session'))).toBeNull();
  });

  test('a prompt sent to the session never passes as its first, whatever client id it names', () => {
    for (const clientMessageId of ['pending-first', 'pending:sess-1', 'c-1']) {
      expect(firstPromptPersonId({ ...composed(), idempotencyKey: `prompt:sess-1:${clientMessageId}`, payload: { clientMessageId } })).toBeNull();
    }
  });
});
