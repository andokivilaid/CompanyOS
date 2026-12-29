import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, type BotInboxItem, type SessionLogBlock, type SessionLogMessage } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { FILE_CARDS_MAX, fileParts, inertHtmlPage, resultPreview, shownResults } from './bot-media';

function assistant(id: string, completedAt: string, blocks: SessionLogBlock[]): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA, v: SESSION_LOG_MINOR, message_id: id, thread_id: 'synthetic', seq: 1,
    role: 'assistant', kind: 'turn', status: 'complete', in_context: true, model: null, usage: null,
    finish: null, error: null, created_at: completedAt, completed_at: completedAt,
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' }, blocks,
  };
}

function show(id: string, input: Record<string, unknown>, status: 'complete' | 'error' = 'complete'): SessionLogBlock {
  return {
    type: 'tool_call', id, call_id: id, name: 'show', kind: 'show', input, status,
    result: { content: [{ type: 'text', text: 'shown' }], is_error: status === 'error' },
  };
}

function inbox(id: string, link: string | null, createdAt: string): BotInboxItem {
  return {
    item_id: id, bot_id: 'bot-1', kind: 'review', title: `Review ${id}`, body: '', options: [], recommended: null,
    link, session_id: 'session-1', for_user_id: null, space_id: null, status: 'open', answer: null,
    answered_by_user_id: null, created_at: createdAt, resolved_at: null,
  };
}

describe('a run of show calls as chat result cards', () => {
  const at = '2026-12-03T10:00:00.000Z';
  test('a file becomes one card with its title and path', () => {
    const [item, ...rest] = shownResults(
      [show('s1', { type: 'file', title: 'Landing page review', path: '/drives/bot/Files/landing-review.md' }) as never],
      at,
    );
    expect(rest).toHaveLength(0);
    expect(item).toMatchObject({ kind: 'file', name: 'Landing page review', path: '/drives/bot/Files/landing-review.md' });
  });

  test('inline content has nothing to open: no card, the show viewer keeps it', () => {
    expect(shownResults([show('s1', { type: 'markdown', content: '# Notes' }) as never], at)).toEqual([]);
  });

  test('a link is its own card; the same file shown twice is one card', () => {
    const items = shownResults(
      [
        show('s1', { type: 'url', title: 'Pricing', url: 'https://example.com/pricing' }) as never,
        show('s2', { type: 'file', path: '/drives/bot/Files/a.csv' }) as never,
        show('s3', { type: 'file', path: '/drives/bot/Files/a.csv' }) as never,
      ],
      at,
    );
    expect(items.map((item) => item.kind)).toEqual(['link', 'file']);
  });
});

describe('how a file the Agent made shows in the chat', () => {
  const at = (name: string) => `/drives/agent/Files/${name}`;

  test('a PDF, an image and an HTML page are a small preview card', () => {
    expect(resultPreview(at('launch-plan.pdf'))).toBe('page');
    expect(resultPreview(at('site.html'))).toBe('html');
    expect(resultPreview(at('site.htm'))).toBe('html');
    expect(resultPreview(at('chart.png'))).toBe('picture');
    expect(resultPreview(at('logo.svg'))).toBe('svg');
  });

  test('Markdown, text, code, a sheet and slides show their first page', () => {
    const names = ['notes.md', 'log.txt', 'app.ts', 'data.json', 'brief.docx', 'budget.xlsx', 'leads.csv', 'deck.pptx'];
    expect(names.map((name) => resultPreview(at(name)))).toEqual(names.map(() => 'page'));
  });

  test('a file with nothing to read shows its glyph', () => {
    const names = ['export.zip', 'demo.mp4', 'call.mp3', 'README'];
    expect(names.map((name) => resultPreview(at(name)))).toEqual(names.map(() => 'glyph'));
  });
});

test('the pictures of a message are one block and its files another; many files are a block each', () => {
  expect(fileParts(['/w/a.png', '/w/b.svg', '/w/a.png', '/w/notes.md', '/w/plan.pdf'])).toBe(2);
  const many = Array.from({ length: FILE_CARDS_MAX + 1 }, (_, index) => `/w/${index}.md`);
  expect(fileParts(many.slice(1))).toBe(1);
  expect(fileParts(many)).toBe(FILE_CARDS_MAX + 1);
  expect(fileParts(['/w/notes.md'])).toBe(1);
  expect(fileParts([])).toBe(0);
});

describe('an HTML page drawn from its text in the chat', () => {
  const head = '<base href="about:blank">';

  test('the base goes first in the head, after the doctype', () => {
    const page = inertHtmlPage('<!doctype html><html lang="en"><head><title>Launch plan</title></head><body><img src="hero.png"></body></html>');
    expect(page.startsWith('<!doctype html><html lang="en"><head><base href="about:blank"><style>')).toBe(true);
    expect(page).toContain('<title>Launch plan</title>');
  });

  test('a page without a head or an html tag still gets it, never before its doctype', () => {
    expect(inertHtmlPage('<html><body>Acme Labs</body></html>').startsWith(`<html>${head}`)).toBe(true);
    expect(inertHtmlPage('<!DOCTYPE html><p>Acme Labs</p>').startsWith(`<!DOCTYPE html>${head}`)).toBe(true);
    expect(inertHtmlPage('<p>Acme Labs</p>').startsWith(head)).toBe(true);
    expect(inertHtmlPage('<header>Acme Labs</header>').startsWith(head)).toBe(true);
  });

  test('a page that sets its own base keeps it', () => {
    const page = '<html><head><base href="https://cdn.example.test/"></head><body></body></html>';
    expect(inertHtmlPage(page)).toBe(page);
  });
});
