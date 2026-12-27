import { expect, test } from 'bun:test';
import { runWithContext } from './request-context';
import { beginStage } from './server-timing';
import { requestTimingLogField } from './request-log-level';

test('artifact read stages remain attributable while a deadline response is logged', () => {
  runWithContext('GET', '/synthetic-artifact', () => {
    const closeLoad = beginStage('artifact_load');
    const closeDetail = beginStage('artifact_detail');
    const closeParticipants = beginStage('artifact_participants');
    const pending = requestTimingLogField(25_000, 503);
    for (const stage of ['artifact_load', 'artifact_detail', 'artifact_participants']) {
      expect(pending).toContain(`${stage};dur=`);
    }
    closeLoad();
    closeDetail();
    closeParticipants();
    expect(requestTimingLogField(25_000, 503)).toContain('artifact_detail;dur=');
  });
  runWithContext('GET', '/other', () => {
    expect(requestTimingLogField(25_000, 503)).toBe('');
  });
});
