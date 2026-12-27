import { describe, expect, test } from 'bun:test';

import { insetCorner } from './chat-outcome-card';

describe('the inset page of a chat card', () => {
  test('keeps rounded-lg inside a card that is rounder', () => {
    expect(insetCorner('rounded-2xl')).toBe('rounded-lg');
    expect(insetCorner('')).toBe('rounded-lg');
  });

  test('never looks rounder than the card around it', () => {
    expect(insetCorner('rounded-md')).toBe('rounded-md');
    expect(insetCorner('rounded-t-md rounded-b-2xl')).toBe('rounded-md');
    expect(insetCorner('rounded-2xl rounded-bl-md')).toBe('rounded-md');
    expect(insetCorner('rounded-none')).toBe('rounded-none');
  });
});
