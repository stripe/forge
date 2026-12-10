import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type {
  AgentAdapter,
  AgentNativeArtifactUnavailableReason,
  AgentRuntimeRequirements,
  AgentSession,
} from '../../contracts/agent.ts';
import {
  type CredentialReference,
  credentialReference,
} from '../../contracts/credentials.ts';
import { ModelProfileShapeSchema } from '../../model/parse.ts';
import type { AgentSelectionV1 } from '../../model/types.ts';
import { FORGE_OPENCODE_VERSION } from '../../runtime/docker/assets.ts';
import { createAgentModelProbe } from '../../validation/agentProbe.ts';
import { FORGE_VERSION } from '../../version.ts';
import { OpenRouterSearchResponseSchema } from '../../webSearch/openRouterUsage.ts';
import {
  createInvocationCapture,
  runCapturedAgentCommand,
} from '../invocationDiagnostics.ts';
import { reportNativeArtifactUnavailable } from '../nativeArtifactError.ts';
import { summarizeNativeStreamLine } from '../streamDiagnostics.ts';
import {
  type OpenCodeEndpoint,
  OpenCodeEndpointConfigurationError,
} from './endpoints.ts';
import {
  loadOpenCodeEvidence,
  loadOpenCodeNativeArtifact,
} from './evidence.ts';
import { captureOpenCodeExport, invalidateOpenCodeExport } from './export.ts';
import { OPENCODE_LAUNCHER } from './launcher.ts';
import {
  assertOpenCodeRuntimeLayout,
  OPENCODE_STATE_ID,
  type OpenCodeLayout,
  resolveOpenCodeLayout,
  usesDefaultOpenCodeLayout,
} from './layout.ts';
import { MAX_NATIVE_BYTES } from './native.ts';
import {
  mergeStripeOpenCodeConfiguration,
  PLUGIN_CONFIG_PATH,
} from './pluginConfig.ts';
import { createOpenCodePluginInstaller } from './plugins.ts';
import { parseOpenCodeStream } from './stream.ts';
import {
  WEB_SEARCH_PLUGIN,
  WEB_SEARCH_PLUGIN_PATH,
  WEB_SEARCH_TRANSFORM_REQUIRED,
  WEB_SEARCH_USAGE_PATH,
} from './webSearchPlugin.ts';

export interface OpenCodeAdapterOptions {
  readonly id?: string;
  readonly executable?: string;
  readonly expectedVersion?: string;
  readonly layout?: OpenCodeLayout;
  readonly credential?: string | CredentialReference;
  /** Explicit Chat Completions API root, including /v1 when needed. Required when selected. */
  readonly baseUrl?: string;
  /**
   * Host-owned API roots and credential references by endpoint name. A
   * selection's `endpoint` picks one; selections without it use `baseUrl`.
   */
  readonly endpoints?: Readonly<Record<string, OpenCodeEndpoint>>;
}

/** API-key OpenCode execution inside a runtime providing Docker-equivalent isolation. */
export function createOpenCodeAdapter(
  options: OpenCodeAdapterOptions = {},
): AgentAdapter {
  const id = options.id ?? 'opencode';
  const executable = options.executable ?? 'opencode';
  const expectedVersion = options.expectedVersion ?? FORGE_OPENCODE_VERSION;
  for (const value of [id, executable, expectedVersion]) {
    if (
      typeof value !== 'string' ||
      !value ||
      value.length > 4096 ||
      /[\u0000-\u001f\u007f]/.test(value)
    )
      throw new TypeError(
        'OpenCode identifiers and executable must be bounded non-empty strings.',
      );
  }
  const layout = resolveOpenCodeLayout(options.layout);
  const baseUrl =
    options.baseUrl === undefined
      ? undefined
      : validateBaseUrl(options.baseUrl);
  const credential = credentialReference(
    options.credential ?? 'opencode.api-key',
  );
  const endpoints = new Map(
    Object.entries(options.endpoints ?? {}).map(([name, endpoint]) => [
      name,
      Object.freeze({
        baseUrl: validateBaseUrl(endpoint.baseUrl),
        credential: credentialReference(endpoint.credential),
      }),
    ]),
  );
  const requirements = (
    selection: AgentSelectionV1,
  ): AgentRuntimeRequirements => {
    if (selection.adapter !== id || selection.provider !== 'openai-compatible')
      throw new TypeError(
        'OpenCode requires the selected adapter and openai-compatible provider.',
      );
    const endpoint =
      selection.endpoint === undefined
        ? undefined
        : endpoints.get(selection.endpoint);
    if (selection.endpoint !== undefined && endpoint === undefined)
      throw new OpenCodeEndpointConfigurationError(selection.endpoint);
    const endpointBaseUrl = endpoint?.baseUrl ?? baseUrl;
    if (endpointBaseUrl === undefined)
      throw new TypeError(
        'OpenCode requires an explicit baseUrl (OPENCODE_BASE_URL in the CLI).',
      );
    if (!selection.model || /[\u0000-\u001f\u007f]/.test(selection.model))
      throw new TypeError('OpenCode requires an explicit model.');
    if (selection.model_profile === undefined)
      throw new TypeError('OpenCode requires an explicit model_profile.');
    // Validate only the search field and keep the authored profile bytes.
    const { web_search: rawWebSearch, ...modelProfile } =
      selection.model_profile;
    const webSearch =
      ModelProfileShapeSchema.shape.web_search.parse(rawWebSearch);
    const model = `forge/${selection.model}`;
    const pin = selection.upstream_providers;
    return {
      executables: [executable, 'node'],
      environment: {
        variables: {
          XDG_CONFIG_HOME: `${layout.stateDirectory}/config`,
          XDG_DATA_HOME: `${layout.stateDirectory}/data`,
          XDG_CACHE_HOME: `${layout.stateDirectory}/cache`,
          XDG_STATE_HOME: `${layout.stateDirectory}/state`,
          OPENCODE_CONFIG: `${layout.stateDirectory}/config.json`,
          OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
          OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
          OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true',
          OPENCODE_DISABLE_AUTOUPDATE: 'true',
          OPENCODE_DISABLE_MODELS_FETCH: 'true',
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            model,
            small_model: model,
            default_agent: 'build',
            agent: { build: { model } },
            share: 'disabled',
            autoupdate: false,
            enabled_providers: ['forge'],
            permission: 'allow',
            // Forge's pinned request plugin; present only when search is selected.
            ...(webSearch === undefined
              ? {}
              : {
                  plugin: [
                    [
                      pathToFileURL(
                        `${layout.stateDirectory}/${WEB_SEARCH_PLUGIN_PATH}`,
                        { windows: false },
                      ).href,
                      webSearch,
                    ],
                  ],
                }),
            provider: {
              forge: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Forge',
                models: {
                  [selection.model]: {
                    ...modelProfile,
                    tool_call: true,
                    // Pin the upstream provider. By source reading of OpenCode
                    // v1.19.0 and @ai-sdk/openai-compatible 2.0.41: (1)
                    // provider/provider.ts merges config model `options`;
                    // (2) session/llm/request.ts merges them into the call
                    // options; (3) session/llm.ts passes them through
                    // ProviderTransform.providerOptions; (4) transform.ts keys
                    // them by the provider ID `forge`; (5) the SDK's getArgs
                    // spreads providerOptions.forge keys outside its own
                    // schema, such as `provider`, into the request body.
                    // Delivery is not proven end to end.
                    ...(pin === undefined
                      ? {}
                      : {
                          options: {
                            provider: {
                              order: [...pin],
                              allow_fallbacks: false,
                            },
                          },
                        }),
                  },
                },
                env: ['OPENCODE_API_KEY'],
                options: {
                  baseURL: endpointBaseUrl,
                  apiKey: '{env:OPENCODE_API_KEY}',
                  // The plugin replaces this guard in memory. If it fails to
                  // load, the non-callable value stops the request.
                  ...(webSearch === undefined
                    ? {}
                    : { transformRequestBody: WEB_SEARCH_TRANSFORM_REQUIRED }),
                },
              },
            },
          }),
        },
        credentials: {
          OPENCODE_API_KEY: { reference: endpoint?.credential ?? credential },
        },
      },
      stateDirectories: [
        { id: OPENCODE_STATE_ID, containerPath: layout.stateDirectory },
      ],
    };
  };
  return Object.freeze({
    id,
    version: FORGE_VERSION,
    metadata: Object.freeze({
      endpoint_mode: 'custom',
      layout_mode: usesDefaultOpenCodeLayout(layout) ? 'default' : 'custom',
    }),
    requirements,
    probeModel(selection) {
      requirements(selection);
      const endpoint =
        selection.endpoint === undefined
          ? undefined
          : endpoints.get(selection.endpoint);
      return createAgentModelProbe({
        endpoint: `${(endpoint?.baseUrl ?? baseUrl)!.replace(/\/+$/, '')}/chat/completions`,
        credential: endpoint?.credential ?? credential,
        model: selection.model,
        protocol: 'chat',
      });
    },
    pluginInstaller: createOpenCodePluginInstaller({ adapterId: id, layout }),
    evidenceIdentity(selection) {
      requirements(selection);
      return { name: 'opencode', version: expectedVersion };
    },
    async prepare(context) {
      requirements(context.selection);
      assertOpenCodeRuntimeLayout(layout, context.runtime.paths);
      if (!context.runtime.stateDirectories.has(OPENCODE_STATE_ID))
        throw new TypeError('OpenCode run-owned state is unavailable.');
      const result = await context.runtime.commands.uncredentialed.run(
        [executable, '--version'],
        {
          signal: context.signal,
          timeoutMs: 30_000,
          maxOutputBytes: 64 * 1024,
        },
      );
      context.signal.throwIfAborted();
      if (result.exitCode !== 0 || result.stdout.trim() !== expectedVersion)
        throw new Error(
          'OpenCode runtime version does not match the adapter pin.',
        );
    },
    async openSession(context): Promise<AgentSession> {
      const required = requirements(context.selection);
      assertOpenCodeRuntimeLayout(layout, context.runtime.paths);
      const state = context.runtime.stateDirectories.get(OPENCODE_STATE_ID);
      if (!state)
        throw new TypeError('OpenCode run-owned state is unavailable.');
      let config = required.environment.variables!.OPENCODE_CONFIG_CONTENT!;
      if (context.plan.setup.some((step) => step.uses === 'forge/plugin')) {
        config = mergeStripeOpenCodeConfiguration(
          config,
          new TextDecoder('utf-8', { fatal: true }).decode(
            await state.readFile(PLUGIN_CONFIG_PATH, { maxBytes: 1024 * 1024 }),
          ),
          layout.stateDirectory,
        );
      }
      context.signal.throwIfAborted();
      let currentSessionId: string | undefined;
      let sending = false;
      let invocationSequence = 0;
      return {
        sessionId: () => currentSessionId,
        async send(message, { signal }) {
          signal.throwIfAborted();
          if (
            !message.trim() ||
            message.includes('\0') ||
            Buffer.byteLength(message) > 1024 * 1024
          )
            throw new TypeError(
              'OpenCode requires a bounded nonblank prompt without NUL.',
            );
          if (sending)
            throw new Error('OpenCode session cannot accept concurrent turns.');
          sending = true;
          try {
            const searchInvocation = randomUUID();
            const captureSearch =
              context.selection.model_profile?.web_search !== undefined;
            if (captureSearch) {
              // A new invocation marker prevents a missing capture reusing a prior turn.
              // A failed write still allows the turn; its observation remains unknown.
              try {
                await state.writeFile(
                  WEB_SEARCH_USAGE_PATH,
                  Buffer.from(
                    JSON.stringify({
                      invocation: searchInvocation,
                      responses: [],
                    }),
                  ),
                  { mode: 0o600 },
                );
              } catch {
                /* Optional accounting. */
              }
            }
            // Invalidate before any mutation: failed export must never expose an earlier turn.
            await invalidateOpenCodeExport(state);
            await state.writeFile('config.json', Buffer.from(config), {
              mode: 0o600,
            });
            if (context.selection.model_profile?.web_search !== undefined)
              await state.writeFile(
                WEB_SEARCH_PLUGIN_PATH,
                Buffer.from(WEB_SEARCH_PLUGIN),
                { mode: 0o600 },
              );
            await state.writeFile('prompt.txt', Buffer.from(message), {
              mode: 0o600,
            });
            signal.throwIfAborted();
            const capture = createInvocationCapture({
              sequence: ++invocationSequence,
              resume: currentSessionId !== undefined,
              cliVersion: expectedVersion,
              isFailure: (summary) => summary.event_type === 'error',
              source: 'opencode_run_json',
              capture: context.diagnostics,
              summarizeLine: (line, sequence, at) =>
                summarizeNativeStreamLine(
                  'opencode_run_json',
                  line,
                  sequence,
                  at,
                ),
            });
            const turn = await runCapturedAgentCommand({
              capture,
              run: (callbacks) =>
                context.runtime.commands.agent.run(
                  [
                    'node',
                    '-e',
                    OPENCODE_LAUNCHER,
                    `${layout.stateDirectory}/prompt.txt`,
                    executable,
                    'run',
                    '--format',
                    'json',
                    '--agent',
                    'build',
                    '--model',
                    `forge/${context.selection.model}`,
                    '--auto',
                    ...(currentSessionId === undefined
                      ? []
                      : ['--session', currentSessionId]),
                  ],
                  {
                    ...callbacks,
                    cwd: '.',
                    signal,
                    timeoutMs: context.plan.limits.run_timeout_ms,
                    maxOutputBytes: MAX_NATIVE_BYTES,
                  },
                ),
              parse(result) {
                signal.throwIfAborted();
                if (result.exitCode !== 0)
                  throw new Error(
                    'OpenCode exited without a successful completed turn.',
                  );
                return parseOpenCodeStream(result.stdout, currentSessionId);
              },
            });
            currentSessionId = turn.sessionId;
            let searchResponses:
              | z.infer<typeof OpenRouterSearchResponseSchema>[]
              | undefined;
            if (captureSearch) {
              try {
                const bytes = await state.readFile(WEB_SEARCH_USAGE_PATH, {
                  maxBytes: 1024 * 1024,
                });
                const observed = z
                  .object({
                    invocation: z.literal(searchInvocation),
                    responses: z
                      .array(OpenRouterSearchResponseSchema)
                      .min(1)
                      .max(2_000),
                  })
                  .strict()
                  .parse(JSON.parse(Buffer.from(bytes).toString('utf8')));
                if (
                  observed.responses.some(
                    (item, index) => item.response !== index + 1,
                  )
                )
                  throw new Error();
                searchResponses = observed.responses;
              } catch {
                /* Missing, malformed, stale, or oversized means unknown. */
              }
            }
            const onNativeArtifactUnavailable = (
              reason: AgentNativeArtifactUnavailableReason,
            ) => context.diagnostics?.nativeSessionUnavailable?.(reason);
            try {
              await captureOpenCodeExport({
                state,
                commands: context.runtime.commands.agent,
                stateDirectory: layout.stateDirectory,
                executable,
                sessionId: currentSessionId,
                signal,
              });
              if (context.diagnostics?.restrictedExcerpts) {
                const native = await loadOpenCodeNativeArtifact({
                  state,
                  sessionId: currentSessionId,
                  signal,
                  onNativeArtifactUnavailable,
                });
                if (native) {
                  try {
                    context.diagnostics.nativeSession?.(native);
                  } catch {
                    /* Observation cannot change the completed turn. */
                  }
                }
              }
            } catch (error) {
              signal.throwIfAborted();
              reportNativeArtifactUnavailable(
                { onNativeArtifactUnavailable },
                error,
              );
            }
            signal.throwIfAborted();
            return {
              ...turn,
              ...(searchResponses === undefined
                ? {}
                : { openRouterSearch: searchResponses }),
            };
          } finally {
            sending = false;
          }
        },
      };
    },
    collectEvidence(context) {
      assertOpenCodeRuntimeLayout(layout, context.runtime.paths);
      return loadOpenCodeEvidence({
        state: context.runtime.stateDirectories.get(OPENCODE_STATE_ID),
        sessionId: context.sessionId,
        agentVersion: expectedVersion,
        model: context.selection.model,
        signal: context.signal,
      });
    },
    collectNativeArtifact(context) {
      assertOpenCodeRuntimeLayout(layout, context.runtime.paths);
      return loadOpenCodeNativeArtifact({
        state: context.runtime.stateDirectories.get(OPENCODE_STATE_ID),
        sessionId: context.sessionId,
        signal: context.signal,
        onNativeArtifactUnavailable: context.onNativeArtifactUnavailable,
      });
    },
  } satisfies AgentAdapter);
}

function validateBaseUrl(value: string): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 4096 ||
    /[\u0000-\u0020\u007f]/.test(value)
  )
    throw new TypeError('OpenCode baseUrl must be a bounded HTTP(S) API root.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError('OpenCode baseUrl must be a valid HTTP(S) API root.');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new TypeError(
      'OpenCode baseUrl must not contain credentials, query parameters, or a fragment.',
    );
  return value;
}

export { loadOpenCodeEvidence } from './evidence.ts';
export { OPENCODE_STATE_ID, type OpenCodeLayout } from './layout.ts';
export { OpenCodeStreamError, parseOpenCodeStream } from './stream.ts';
