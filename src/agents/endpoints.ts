/** Host-owned routing. Only endpoint names belong in authored selections. */
export interface AgentEndpoint {
  readonly baseUrl: string;
  readonly credential: string;
}

export const AGENT_ENDPOINT_NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Shared host mapping; reads API roots but never credential values. */
export function createAgentEndpointMapping(
  adapter: 'codex' | 'opencode',
  displayName: string,
) {
  const prefix = `${adapter.toUpperCase()}_ENDPOINT_`;
  const baseUrlSuffix = '_BASE_URL';
  const environmentName = new RegExp(
    `^${prefix}([A-Z][A-Z0-9_]{0,62})${baseUrlSuffix}$`,
  );
  const reference = new RegExp(
    `^${adapter}\\.endpoint\\.([a-z][a-z0-9_]{0,62})\\.api-key$`,
  );
  const baseUrlEnvironment = (name: string) =>
    `${prefix}${name.toUpperCase()}${baseUrlSuffix}`;
  const credentialReference = (name: string) =>
    `${adapter}.endpoint.${name}.api-key`;
  const credentialEnvironment = (value: string): string | undefined => {
    const name = reference.exec(value)?.[1];
    return name === undefined
      ? undefined
      : `${prefix}${name.toUpperCase()}_API_KEY`;
  };
  return Object.freeze({
    baseUrlEnvironment,
    credentialReference,
    credentialEnvironment,
    configurationMessage(name: string): string {
      return AGENT_ENDPOINT_NAME.test(name)
        ? `${displayName} endpoint ${JSON.stringify(name)} is not configured: set ${baseUrlEnvironment(name)}.`
        : `${displayName} endpoint name is invalid.`;
    },
    parse(
      environment: Readonly<Record<string, string | undefined>>,
    ): Readonly<Record<string, AgentEndpoint>> {
      const endpoints: Record<string, AgentEndpoint> = {};
      for (const variable of Object.keys(environment)) {
        if (!variable.startsWith(prefix) || !variable.endsWith(baseUrlSuffix))
          continue;
        const name = environmentName.exec(variable)?.[1]?.toLowerCase();
        if (name === undefined)
          throw new TypeError(
            `${variable} does not name an endpoint: use ${prefix}<NAME>${baseUrlSuffix} with an uppercase name of letters, digits, and underscores.`,
          );
        const baseUrl = environment[variable];
        if (!baseUrl) continue;
        endpoints[name] = Object.freeze({
          baseUrl,
          credential: credentialReference(name),
        });
      }
      return Object.freeze(endpoints);
    },
  });
}
