/**
 * The sheets on OpenTUI's headless renderer: what they draw, and which
 * key calls which action.
 */

import { describe, expect, mock, test } from 'bun:test';

import { testRender } from '@opentui/react/test-utils';
import { act } from 'react';

import { ComputerGateSheet, ComputerStatusSheet } from './computer-sheet.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function press(setup: Awaited<ReturnType<typeof testRender>>, raw: string) {
  await act(async () => {
    await setup.mockInput.pressKeys([raw as never]);
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

describe('ComputerGateSheet', () => {
  test('connect: names the step; Enter connects, s skips, any other key is held', async () => {
    const primary = mock(() => {});
    const skip = mock(() => {});
    const setup = await testRender(
      <ComputerGateSheet gate="connect" width={96} onPrimary={primary} onSkip={skip} />,
      { width: 100, height: 8 },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain('Connect this computer');
    expect(frame).toContain('Enter connect · s skip for now');
    await press(setup, 'x');
    expect(primary).not.toHaveBeenCalled();
    expect(skip).not.toHaveBeenCalled();
    await press(setup, '\r');
    expect(primary).toHaveBeenCalledTimes(1);
    await press(setup, 's');
    expect(skip).toHaveBeenCalledTimes(1);
    setup.renderer.destroy();
  });

  test('on a remote machine it asks for your own computer; Enter checks again', async () => {
    const setup = await testRender(
      <ComputerGateSheet gate="elsewhere" width={96} onPrimary={() => {}} onSkip={() => {}} />,
      { width: 100, height: 8 },
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain('Connect your own computer');
    expect(setup.captureCharFrame()).toContain('Enter check again');
    setup.renderer.destroy();
  });

  test('while busy, Enter does not run a second connect', async () => {
    const primary = mock(() => {});
    const setup = await testRender(
      <ComputerGateSheet gate="resume" width={96} busy onPrimary={primary} onSkip={() => {}} />,
      { width: 100, height: 8 },
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain('checking');
    await press(setup, '\r');
    expect(primary).not.toHaveBeenCalled();
    setup.renderer.destroy();
  });
});

describe('ComputerStatusSheet', () => {
  const lines = [
    { label: 'this computer', value: 'Not connected' },
    { label: 'host', value: 'https://api.example.test' },
    { label: 'this session', value: '—' },
  ];

  test('not connected: the rows, and Enter connects', async () => {
    const connect = mock(() => {});
    const close = mock(() => {});
    const setup = await testRender(
      <ComputerStatusSheet
        width={80}
        lines={lines}
        canConnect
        onConnect={connect}
        onClose={close}
      />,
      { width: 84, height: 8 },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain('Computer');
    expect(frame).toContain('Not connected');
    expect(frame).toContain('Enter connect · Esc close');
    await press(setup, '\r');
    expect(connect).toHaveBeenCalledTimes(1);
    await press(setup, '\x1b');
    expect(close).toHaveBeenCalledTimes(1);
    setup.renderer.destroy();
  });

  test('connected: Enter only closes, nothing pairs again', async () => {
    const connect = mock(() => {});
    const close = mock(() => {});
    const setup = await testRender(
      <ComputerStatusSheet
        width={80}
        lines={lines}
        canConnect={false}
        onConnect={connect}
        onClose={close}
      />,
      { width: 84, height: 8 },
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain('Esc close');
    expect(setup.captureCharFrame()).not.toContain('Enter connect');
    await press(setup, '\r');
    expect(connect).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    setup.renderer.destroy();
  });
});
