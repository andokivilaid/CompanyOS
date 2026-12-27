/**
 * Parsers for Kortix orchestrator tool outputs (projects, connectors).
 *
 * The parsers live in `@kortix/shared/tool-output`, shared with apps/web.
 */

export {
  type ConnectorGetData,
  type ConnectorSetupData,
  parseConnectorGetOutput,
  parseConnectorListOutput,
  parseConnectorSetupOutput,
  parseProjectCreateOutput,
  parseProjectListOutput,
  parseProjectSelectOutput,
} from '@kortix/shared/tool-output';
