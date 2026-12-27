import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { closing, options } from './authorization-http-matrix-automations-goals.fixture';

registerAuthorizationMatrix('automations-goals-closing', closing, options);
