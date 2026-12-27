/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the settle of a switch to one tree, whose process stops
 * after each of its writes to storage lands (helpers/one-tree-stops.ts).
 */
import { installOneTreeSuite } from './helpers/one-tree-switch';
import { sweepSettle } from './helpers/one-tree-stops';

installOneTreeSuite('integration-one-tree-stops-settle-after');
sweepSettle('after');
