import {
  AGENT_ENDPOINT_NAME,
  type AgentEndpoint,
  createAgentEndpointMapping,
} from '../endpoints.ts';

const mapping = createAgentEndpointMapping('opencode', 'OpenCode');

/** Authored endpoint names: lowercase letters, digits, and underscores. */
export const OPENCODE_ENDPOINT_NAME = AGENT_ENDPOINT_NAME;

/** One named endpoint; the credential is a host binding reference. */
export type OpenCodeEndpoint = AgentEndpoint;

/** Static apart from the validated endpoint name; safe to show verbatim. */
export class OpenCodeEndpointConfigurationError extends Error {
  constructor(name: string) {
    super(mapping.configurationMessage(name));
    this.name = 'OpenCodeEndpointConfigurationError';
  }
}

export const openCodeEndpointBaseUrlEnvironment = mapping.baseUrlEnvironment;
export const openCodeEndpointCredentialReference = mapping.credentialReference;
export const openCodeEndpointCredentialEnvironment =
  mapping.credentialEnvironment;
export const parseOpenCodeEndpoints = mapping.parse;
