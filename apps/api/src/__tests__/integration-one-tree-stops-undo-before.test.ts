/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the undo of a switch to one tree, whose process stops
 * before each of its writes to storage lands (helpers/one-tree-stops.ts).
 */
import { installOneTreeSuite } from './helpers/one-tree-switch';
import { sweepUndo } from './helpers/one-tree-stops';

installOneTreeSuite('integration-one-tree-stops-undo-before');
sweepUndo('before');
