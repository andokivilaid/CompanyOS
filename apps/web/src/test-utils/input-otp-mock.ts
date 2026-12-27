import { createElement, type ReactNode } from 'react';

// `input-otp` reads `document`, which react-test-renderer has none of. One plain
// numeric input stands in for `@kortix/ui/input-otp`, with the library's
// contract: `autoComplete="one-time-code"` unless set, `onChange(value)`, then
// `onComplete(value)` when the value reaches `maxLength`.
// Use: `mock.module('@kortix/ui/input-otp', inputOtpMock)`.
type InputOtpProps = {
  onChange?: (value: string) => void;
  onComplete?: (value: string) => void;
  maxLength?: number;
  children?: ReactNode;
  containerClassName?: string;
  pattern?: string;
  [key: string]: unknown;
};

const group = ({ children }: { children?: ReactNode }) => createElement('div', null, children);

export function inputOtpMock() {
  return {
    InputOTP: ({
      onChange,
      onComplete,
      maxLength,
      children: _children,
      containerClassName: _containerClassName,
      pattern: _pattern,
      ...props
    }: InputOtpProps) =>
      createElement('input', {
        autoComplete: 'one-time-code',
        ...props,
        inputMode: 'numeric',
        maxLength,
        onChange: (event: { target: { value: string } }) => {
          const value = event.target.value;
          onChange?.(value);
          if (maxLength !== undefined && value.length === maxLength) onComplete?.(value);
        },
      }),
    InputOTPGroup: group,
    InputOTPSlot: () => null,
    InputOTPSeparator: () => null,
    REGEXP_ONLY_DIGITS: '^\\d+$',
  };
}
