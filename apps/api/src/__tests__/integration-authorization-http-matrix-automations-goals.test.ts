import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { lifecycle, options } from './authorization-http-matrix-automations-goals.fixture';

registerAuthorizationMatrix('automations-goals', lifecycle, options);
