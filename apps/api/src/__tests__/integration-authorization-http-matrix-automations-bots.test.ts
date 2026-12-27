import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { options, primary } from './authorization-http-matrix-automations-bots.fixture';

registerAuthorizationMatrix('automations-bots', primary, options);
