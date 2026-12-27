/**
 * Two agent sessions save config on the same base (cell 3 of the matrix in
 * `.agents/skills/learnings/work/config-volume/concurrent-edits.md`): the
 * same file answers the second save 409 `config_conflict`, one after the
 * other and at the same moment; two different files both land. Never a
 * silent overwrite. No GitHub writer, so no sync link. In both worlds an
 * agent saves in (`WORLDS`).
 */
import { describe, expect, test } from 'bun:test';
import { configWorld, FILE, headAs, OTHER, promptAs, SAVES, saveAs, WORLDS } from './helpers/concurrent-edits';
import { configFiles, installRepoSyncSuite } from './helpers/repo-sync';

installRepoSyncSuite('integration-concurrent-edits-agents.test.ts');

describe.each(WORLDS)('$world', ({ pathAccess }) => {
  test('the same file one after the other, the same file at the same moment, then two different files', async () => {
    const w = await configWorld(pathAccess, false);
    const [a, b] = [await w.agent('saver', SAVES), await w.agent('helper', SAVES)];

    // One after the other: the second save names the base the first one moved.
    let base = await headAs(w, a);
    expect(await saveAs(w, a, base, { [FILE]: promptAs(w, 'From agent A.') })).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(await saveAs(w, b, base, { [FILE]: promptAs(w, 'From agent B.') })).toMatchObject({ status: 409, body: { code: 'config_conflict' } });
    expect((await configFiles(w.ws.projectId))[FILE]).toBe(promptAs(w, 'From agent A.'));

    // At the same moment: exactly one lands.
    base = await headAs(w, a);
    const answers = await Promise.all([saveAs(w, a, base, { [FILE]: promptAs(w, 'Again from A.') }), saveAs(w, b, base, { [FILE]: promptAs(w, 'Again from B.') })]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const won = answers.findIndex((r) => r.status === 200);
    expect(answers[1 - won]!.body.code).toBe('config_conflict');
    expect((await configFiles(w.ws.projectId))[FILE]).toBe(promptAs(w, won === 0 ? 'Again from A.' : 'Again from B.'));

    // Different files on one base: both land, neither undoes the other.
    base = await headAs(w, a);
    expect((await saveAs(w, a, base, { [FILE]: promptAs(w, 'Last from A.') })).status).toBe(200);
    expect((await saveAs(w, b, base, { [OTHER]: promptAs(w, 'Last from B.', OTHER) })).status).toBe(200);
    expect(await configFiles(w.ws.projectId)).toMatchObject({ [FILE]: promptAs(w, 'Last from A.'), [OTHER]: promptAs(w, 'Last from B.', OTHER) });
  });
});
