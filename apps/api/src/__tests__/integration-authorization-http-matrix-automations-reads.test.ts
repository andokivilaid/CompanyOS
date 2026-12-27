import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { options, primary } from './authorization-http-matrix-automations-reads.fixture';

registerAuthorizationMatrix('automations-reads', primary, options);
