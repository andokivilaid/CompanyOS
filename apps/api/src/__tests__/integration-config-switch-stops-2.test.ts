/** Quarter 2 of the switch stopped at every storage write (helpers/config-switch-stops.ts). */
const { installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { stopTests } = await import('./helpers/config-switch-stops');

installOneTreeSuite('integration-config-switch-stops-2');
stopTests(2);
export {};
