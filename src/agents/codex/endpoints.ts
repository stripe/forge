import {
  type AgentEndpoint,
  createAgentEndpointMapping,
} from '../endpoints.ts';

const mapping = createAgentEndpointMapping('codex', 'Codex');

/** Host-owned Responses API root and credential reference. */
export type CodexEndpoint = AgentEndpoint;

/** Static apart from the validated endpoint name; safe to show verbatim. */
export class CodexEndpointConfigurationError extends Error {
  constructor(name: string) {
    super(mapping.configurationMessage(name));
    this.name = 'CodexEndpointConfigurationError';
  }
}

export const codexEndpointCredentialEnvironment = mapping.credentialEnvironment;
export const parseCodexEndpoints = mapping.parse;
