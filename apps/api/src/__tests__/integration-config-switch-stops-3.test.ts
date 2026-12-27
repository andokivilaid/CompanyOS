/** Quarter 3 of the switch stopped at every storage write (helpers/config-switch-stops.ts). */
const { installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { stopTests } = await import('./helpers/config-switch-stops');

installOneTreeSuite('integration-config-switch-stops-3');
stopTests(3);
export {};
