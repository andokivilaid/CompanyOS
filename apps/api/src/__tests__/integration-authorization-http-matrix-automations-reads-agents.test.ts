import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { agents, options } from './authorization-http-matrix-automations-reads.fixture';

registerAuthorizationMatrix('automations-reads-agents', agents, options);
