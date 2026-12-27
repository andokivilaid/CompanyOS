import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { legacy, options } from './authorization-http-matrix-automations-bots.fixture';

registerAuthorizationMatrix('automations-bots-legacy', legacy, options);
