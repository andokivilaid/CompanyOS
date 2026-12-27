import type { ProvisionTimeline } from '../../platform/services/provision-timeline';
import type { SandboxTurnIdentity } from '../../projects/session-turn-ledger';
import type { SandboxRecord, resolveSandboxIngress } from '../backend';
import type { ProxyHop } from '../proxy-hop';
import type { PreviewProxyAccess } from './access';
import type { TurnLifecycle } from './turn-start';

/** One proxied request, fixed once the pre-flight gates have passed. */
export interface ForwardRequest {
  sandboxId: string;
  port: number;
  access: PreviewProxyAccess;
  method: string;
  remainingPath: string;
  queryString: string;
  incomingHeaders: Headers;
  origin: string;
  redirectPrefix: string;
  publicOrigin: string | undefined;
  originMode: boolean | undefined;
  ptl: ProvisionTimeline;
  record: SandboxRecord;
  userId: string;
  ingressRequest: { port: number; path: string; transport: 'http' };
  upstreamPort: number;
  sandboxAuthored: boolean;
  promptDelivery: boolean;
  /** The two turn predicates were computed ONCE in forward-to-sandbox.ts; the
   *  retry loop's env-sync gate reads that value instead of re-evaluating
   *  `isTurnStartEnvSync` over the unchanged port/method/path every attempt. */
  turnStartEnvSync: boolean;
  serviceKey: SandboxRecord['serviceKey'];
  isSseEventStreamRequest: boolean;
  prefetchedIngress: ReturnType<typeof resolveSandboxIngress> | null;
  promptDedupeKey: string | null;
  turnIdentity: SandboxTurnIdentity | null;
  /** The person who wrote the prompt the API forwards (`postPrompt`), else null. Only the API sets it. */
  promptAuthor?: string | null;
  memoryPrompter?: string | null;
  turn: TurnLifecycle;
}

/** What the retry loop learns across attempts. Each field's meaning is documented where `forwardWithRetry` initializes it. */
export interface ForwardState {
  requestBody: ArrayBuffer | undefined;
  effectiveMessageId: string | null;
  wakeTriggered: boolean;
  promptDeliveryMayHaveReachedUpstream: boolean;
  sawLongTurnTimeout: boolean;
  promptDeliveryMaybeAccepted: boolean;
  lastAttemptHop: ProxyHop;
  /** The turn hook looked up the memory `system` for this request (once, not per attempt). */
  memoryLayersChecked?: boolean;
}
