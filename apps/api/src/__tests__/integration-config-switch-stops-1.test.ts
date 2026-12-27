/** Quarter 1 of the switch stopped at every storage write (helpers/config-switch-stops.ts). */
const { installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { stopTests } = await import('./helpers/config-switch-stops');

installOneTreeSuite('integration-config-switch-stops-1');
stopTests(1);
export {};
