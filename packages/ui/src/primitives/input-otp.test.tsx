import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { Input } from './input';
import { InputOTP, InputOTPGroup, InputOTPSlot } from './input-otp';

const classesOf = (html: string, slot: string) =>
  html.match(new RegExp(`data-slot="${slot}"[^>]*class="([^"]*)"`))?.[1].split(' ') ?? [];
const textSizes = (classes: string[]) => classes.filter((c) => /^(md:)?text-(xs|sm|base|lg)$/.test(c));

describe('InputOTPSlot sizing', () => {
  test('each slot is a square as tall as Input size="xl", with its text size', () => {
    const input = classesOf(renderToStaticMarkup(<Input size="xl" />), 'input');
    const slot = classesOf(
      renderToStaticMarkup(
        <InputOTP maxLength={6}>
          <InputOTPGroup>
            <InputOTPSlot index={0} />
          </InputOTPGroup>
        </InputOTP>,
      ),
      'input-otp-slot',
    );

    const height = input.find((c) => /^h-\d+$/.test(c));
    expect(height).toBe('h-11');
    expect(slot).toContain(`size-${height?.slice(2)}`);
    expect(textSizes(slot)).toEqual(textSizes(input));
  });
});
