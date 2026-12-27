import { describe, expect, test } from 'bun:test';
import { parseImessageCommand } from './commands';

describe('parseImessageCommand', () => {
  test('whole-message commands match, trimmed and case-insensitive', () => {
    expect(parseImessageCommand('STOP')).toEqual({ kind: 'stop' });
    expect(parseImessageCommand(' help ')).toEqual({ kind: 'help' });
    expect(parseImessageCommand('Switch')).toEqual({ kind: 'switch' });
  });

  test('a command inside a sentence is a prompt', () => {
    expect(parseImessageCommand('stop now')).toBeNull();
    expect(parseImessageCommand('please help')).toBeNull();
  });

  test('one digit 1-9 is a pick; anything else is not', () => {
    expect(parseImessageCommand('3')).toEqual({ kind: 'pick', index: 3 });
    expect(parseImessageCommand('10')).toBeNull();
    expect(parseImessageCommand('0')).toBeNull();
  });

  test('a prototype key is not a command', () => {
    expect(parseImessageCommand('constructor')).toBeNull();
  });
});
