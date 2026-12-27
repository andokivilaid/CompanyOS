/**
 * What this device keeps for a signed-in person, and the reset that wipes it.
 *
 * Its own chunk, always loaded with `import()`: it reaches the SDK's session
 * stores, and a signed-out page never needs them. `AuthProvider` awaits it
 * before it publishes a user, so a signed-in document has it from the start and
 * a sign-out never spends its reset budget on a download.
 */
export { adoptDeviceCaches } from '@/lib/device-caches';
export { resetClientState } from '@/lib/utils/reset-client-state';
