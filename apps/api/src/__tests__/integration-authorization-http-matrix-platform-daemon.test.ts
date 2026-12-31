import { expect, spyOn } from 'bun:test';
import { logger } from '../lib/logger';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('platform-daemon', {
  'platform.egress_pin.set': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('platform.egress_pin.set');
    expect(response.status).toBe(cell.sessionCaller ? 204 : 403);
    if (!cell.sessionCaller) expect(await response.json()).toEqual({ error: 'egress-pin requires a sandbox token' });
    else expect(await response.text()).toBe(''); // No forwarded address: an authorized inert call.
  },
  'platform.boot_timeline.relay': async (cell: AuthorizationMatrixCell) => {
    // An initial-prompt-delivered mark makes the fixture a completed boot; it
    // never asks the delivery recovery path to send a prompt or start a box.
    const daemonStop = {
      previous_state: 'exited', wait_status: 137, exit_code: null, signal: null,
      oom_killed: null, run_age_s: 42, restart_count: 1,
    };
    const info = spyOn(logger, 'info');
    try {
      const response = await cell.request('platform.boot_timeline.relay', {
        body: {
          session_id: cell.sessionId ?? crypto.randomUUID(),
          timeline: [{ label: 'initial-prompt-delivered', atMs: 1 }],
          daemon_stop: { ...daemonStop, path: '/private', content: 'private' },
          boot_loop_lag_ms: 73,
        },
      });
      expect(response.status).toBe(cell.sessionCaller ? 200 : 403);
      expect(await response.json()).toEqual(cell.sessionCaller ? { ok: true } : { error: 'boot-timeline requires a sandbox token' });
      const stops = info.mock.calls.filter(([message]) => message === '[daemon-stop] previous daemon observation');
      expect(stops).toEqual(cell.sessionCaller ? [['[daemon-stop] previous daemon observation', { ...daemonStop, boot_loop_lag_ms: 73 }]] : []);
    } finally {
      info.mockRestore();
    }
  },
});
