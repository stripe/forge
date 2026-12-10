import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { observeAgentTokenUsage, sumAgentTokenUsage } from '../agentUsage.ts';
import {
  ATIF_SCHEMA_VERSION,
  type AtifNormalizationProvenance,
  createNormalizedTrajectory,
  type NormalizedTrajectory,
  parseNormalizedTrajectory,
  serializeAtifTrajectory,
} from '../atif/index.ts';
import type {
  AgentAdapter,
  AgentEvidenceIdentity,
  AgentEvidenceRuntime,
  AgentNativeArtifact,
  AgentNativeArtifactUnavailableReason,
  AgentNativeEvidenceResult,
  AgentPrepareRuntime,
  AgentRuntimeRequirements,
  AgentSession,
  AgentSessionRuntime,
  AgentTokenUsage,
  AgentTurn,
} from '../contracts/agent.ts';
import type {
  RunArtifact,
  RunArtifactTransaction,
} from '../contracts/artifacts.ts';
import type { CommandOptions, CommandRunner } from '../contracts/command.ts';
import type { ForgeComposition } from '../contracts/composition.ts';
import {
  type CredentialEnvironmentBinding,
  type CredentialScope,
  createEnvironmentResolver,
  credentialReference,
  type EnvironmentSpecification,
  normalizeEnvironmentSpecification,
  normalizeScopedEnvironmentSpecification,
  type ResolvedEnvironment,
  type ScopedEnvironmentSpecification,
} from '../contracts/credentials.ts';
import {
  type AgentAdapterMetadata,
  agentAdapterMetadataSchema,
} from '../contracts/metadata.ts';
import type { RunObserver, RunPhase } from '../contracts/observability.ts';
import {
  isNativePluginInstallationReceipt,
  parseAgentPluginInstallationReceipt,
} from '../contracts/pluginReceipt.ts';
import type {
  MutableWorkspace,
  PreparedRuntime,
  ReadonlyWorkspace,
  RuntimeRequirements,
  RuntimeStateDirectoryRequirement,
  SealedRuntime,
  WorkspaceListOptions,
  WorkspaceWriteOptions,
} from '../contracts/runtime.ts';
import {
  createFailureEvidenceCapture,
  type FailureNativeCapture,
  failureEvidenceReasonSchema,
  MAX_FAILURE_NATIVE_SOURCE_BYTES,
} from '../diagnostics/failureEvidence.ts';
import {
  assertAttemptDiagnosticsIdentity,
  attemptDiagnosticsIdentity,
} from '../diagnostics/model.ts';
import {
  type AttemptDiagnosticsRecorder,
  createAttemptRecorder,
} from '../diagnostics/recorder.ts';
import { createCompletionDecisionModel } from '../evaluation/completionDecisionModel.ts';
import { criterionEvidenceWarnings } from '../evaluation/criterionEvidence.ts';
import {
  type CriterionCompletionRequest,
  collectJudgeWorkspaceEvidence,
  evaluateRunEvidence,
  type JudgeWorkspaceEvidenceV1,
  judgeCriteria,
} from '../evaluation/index.ts';
import { sizeJudgePrompt } from '../evaluation/judgeEvidenceBudget.ts';
import { boundJudgeWorkspaceEvidence } from '../evaluation/judgeWorkspace.ts';
import { resolveJudgeTranscript } from '../evaluation/resolveJudgeTranscript.ts';
import {
  createDriverFallbackEvidence,
  parseAgentEvidenceIdentity,
  selectAgentEvidence,
} from '../evidence/selection.ts';
import { snapshotAgentToolCalls } from '../interaction/conversation.ts';
import {
  type AvaConversationAudit,
  AvaRolePlayer,
  type ConversationTurn,
  runConversation,
} from '../interaction/index.ts';
import { boundToolResult } from '../interaction/toolResult.ts';
import { mcpToolRefusalWarnings } from '../mcpToolRefusals.ts';
import { hasDeterministicWorkspaceChecks } from '../model/checks.ts';
import { sha256Digest } from '../model/hashes.ts';
import {
  isSafeSimpleIdentifier,
  type JsonValue,
  type ResolvedRunPlanV1,
} from '../model/index.ts';
import { judgeMethodOf } from '../model/judgeMethod.ts';
import { parseResolvedRunPlanWithSetupActions } from '../model/parse.ts';
import {
  PLUGIN_MCP_CREDENTIALS,
  pluginMcpCredentials,
} from '../model/pluginCredentials.ts';
import { pluginDefinitionForAgent } from '../model/plugins.ts';
import type { PluginMcpServerId, PluginSetupStepV1 } from '../model/types.ts';
import { serializeResolvedRunPlan } from '../planning/index.ts';
import {
  agentPrices,
  agentPricingVersion,
  estimateAgentCost,
} from '../pricing/index.ts';
import {
  type ArtifactDescriptorV1,
  type AtifEvidenceProvenanceV1,
  type AvaDecisionV1,
  type CompletedRunV1,
  type CompletionCallSummaryV1,
  type EvaluationResultV1,
  type InteractionArtifactV1,
  type JudgeEvidenceV1,
  MAX_SETUP_ARTIFACT_BYTES,
  parseInteractionArtifact,
  parseJudgeEvidence,
  parseRunResult,
  parseSetupArtifact,
  type RolePlayerErrorV1,
  type RunResultV1,
  type RunStopReasonV1,
  type RunWarningV1,
  type SetupArtifactV1,
  type WorkspaceEvidenceV1,
} from '../results/index.ts';
import type {
  CompletionCallTotalsV1,
  WebSearchUsageV1,
} from '../results/types.ts';
import { boundedErrorMessage } from '../security/errorMessage.ts';
import {
  assertNoSecrets,
  assertNoSecretsInJsonValue,
  redactSecrets,
} from '../security/redaction.ts';
import { serializeCanonicalJson } from '../serialization.ts';
import { createSetupExecutorForRegistry } from '../setup/executor.ts';
import { assertWebSearchConfiguration } from '../setup/forgeWebSearch.ts';
import type {
  AppliedSetup,
  PreparedSetup,
  SetupExecutor,
} from '../setup/index.ts';
import {
  defaultSetupActionRegistry,
  type SetupActionRegistry,
} from '../setup/registry.ts';
import {
  assertCompatibleForgeVersion,
  FORGE_BUILD_IDENTITY,
  FORGE_VERSION,
} from '../version.ts';
import {
  type OpenRouterSearchResponse,
  OpenRouterSearchResponseSchema,
  type OpenRouterSearchResult,
  summarizeOpenRouterSearch,
} from '../webSearch/openRouterUsage.ts';
import {
  type PreparedWebSearch,
  preflightWebSearch,
  prepareWebSearch,
} from '../webSearch/runtime.ts';
import {
  type CompletionBinding,
  completionBindingsForPlan,
  type PreparedCompletionRuntime,
  prepareCompletionRuntime,
} from './completionRuntime.ts';
import { createAttemptDiagnosticsWriter } from './diagnosticsIO.ts';
import {
  executionError,
  ForgeExecutionError,
  throwIfAborted,
} from './errors.ts';
import { createRunEventEmitter } from './events.ts';

const MAX_NATIVE_ARTIFACT_BYTES = 16 * 1024 * 1024;
const SAFE_NATIVE_FORMAT = /^[a-z0-9][a-z0-9._+-]{0,127}$/i;
const SAFE_NATIVE_MEDIA_TYPE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
const SAFE_NATIVE_EXTENSION = /^[a-z0-9]{1,16}$/;

export interface ExecuteEvalInput {
  readonly runId: string;
  readonly plan: ResolvedRunPlanV1;
  readonly composition: ForgeComposition;
  readonly signal?: AbortSignal;
  /** Additional per-run observer; failures are isolated like composition observers. */
  readonly observer?: RunObserver;
  /** Supplied by the scheduler after persisting reservation, before dispatch. */
  readonly attemptDiagnostics?: AttemptDiagnosticsRecorder;
  /** Test seam; production uses the wall clock. */
  readonly now?: () => Date;
}

interface ExecuteEvalTestHooks {
  readonly waitBeforeCompletionRetry?: (
    purpose: 'role_player' | 'judge',
    failedAttempt: number,
    signal: AbortSignal,
  ) => Promise<void>;
  /** Injects first-party test actions without exposing a host action registry. */
  readonly setupExecutor?: SetupExecutor;
}

export interface PreflightEvalInput {
  readonly plan: ResolvedRunPlanV1;
  readonly composition: ForgeComposition;
}

interface EvalPreflight {
  readonly agent: AgentAdapter;
  readonly agentMetadata: AgentAdapterMetadata | undefined;
  readonly agentEvidenceIdentity: AgentEvidenceIdentity;
  readonly setup: PreparedSetup;
  readonly requirements: RuntimeRequirements;
  readonly environmentSpecification: ScopedEnvironmentSpecification;
  readonly completionBindings: readonly CompletionBinding[];
}

/**
 * Validate a resolved plan against one composition without resolving
 * credentials, allocating a runtime, or performing any other authority-bearing
 * operation. CLI validation and execution share this exact boundary.
 */
export function preflightEval(request: PreflightEvalInput): void {
  preflightEvalWithSetupActions(request, defaultSetupActionRegistry);
}

/** @internal Engine-bound variant using one already-frozen action registry. */
export function preflightEvalWithSetupActions(
  request: PreflightEvalInput,
  setupActions: SetupActionRegistry,
): void {
  try {
    const plan = parseResolvedRunPlanWithSetupActions(
      request.plan,
      setupActions,
    );
    buildEvalPreflight(
      plan,
      request.composition,
      createSetupExecutorForRegistry(setupActions),
    );
  } catch (error) {
    throw executionError(
      'invalid_plan',
      'preflight',
      'Forge could not execute this plan with the supplied composition.',
      error,
    );
  }
}

/** @internal Readiness shares preflight and setup with execution, but opens no session. */
export async function validateRuntimeWithSetupActions(
  requests: readonly PreflightEvalInput[],
  setupActions: SetupActionRegistry,
  signal: AbortSignal = new AbortController().signal,
): Promise<readonly RuntimeReadinessResult[]> {
  const checks = requests.map(({ plan: inputPlan, composition }) => {
    const plan = parseResolvedRunPlanWithSetupActions(inputPlan, setupActions);
    const preflight = buildEvalPreflight(
      plan,
      composition,
      createSetupExecutorForRegistry(setupActions),
    );
    if (
      plan.setup.some(
        (step) =>
          step.uses === 'forge/plugin' &&
          (pluginDefinitionForAgent(
            (step as PluginSetupStepV1).with.plugin,
            plan.agent.adapter,
          )?.mcpServers.length ?? 0) > 0,
      ) &&
      !preflight.agent.pluginInstaller?.checkMcp
    )
      throw new Error(
        `Agent ${plan.agent.adapter} does not support native MCP readiness checks.`,
      );
    // Agent model credentials and host completion credentials are deliberately
    // not resolved: readiness never starts a model session.
    const environmentSpecification = mergeEnvironmentSpecifications([
      {
        scope: 'setup',
        specification: {
          variables: preflight.environmentSpecification.variables ?? {},
          credentials: preflight.setup.requirements.credentials?.setup ?? {},
        },
      },
      {
        scope: 'agent',
        specification: {
          credentials: preflight.setup.requirements.credentials?.agent ?? {},
        },
      },
    ]);
    return {
      plan,
      composition,
      preflight,
      environmentSpecification,
      runId: `forge-readiness-${randomUUID()}`,
    };
  });
  const resolved = [];
  const readinessSecrets: string[] = [];
  const readinessSearch: PreparedWebSearch[] = [];
  try {
    // Resolve every selected check before the first runtime allocation.
    for (const check of checks) {
      signal.throwIfAborted();
      try {
        const webSearch = await prepareWebSearch(
          check.plan,
          check.composition,
          check.runId,
          signal,
        );
        if (webSearch) {
          readinessSearch.push(webSearch);
          readinessSecrets.push(...webSearch.secrets);
        }
        const resolver = createEnvironmentResolver({
          async resolve(reference, context) {
            const value = await (
              webSearch?.credentialResolver ??
              check.composition.credentialResolver
            ).resolve(reference, context);
            if (typeof value === 'string') readinessSecrets.push(value);
            return value;
          },
        });
        const context = {
          runId: check.runId,
          purpose: 'readiness',
          signal,
        };
        const environment = await resolver.resolve(
          check.environmentSpecification,
          context,
        );
        const relayEnvironment = await resolver.resolve(
          mcpRelayEnvironment(check.preflight.requirements),
          context,
        );
        resolved.push({ ...check, environment, relayEnvironment, webSearch });
      } catch (error) {
        throw new Error(
          `Runtime readiness failed at credentials: ${
            redactSecrets(readinessErrorDetail(error), readinessSecrets).value
          }`,
        );
      }
    }
    const results: RuntimeReadinessResult[] = [];
    for (const {
      plan,
      composition,
      preflight,
      environment,
      relayEnvironment,
      runId,
      webSearch,
    } of resolved) {
      const runSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(plan.limits.run_timeout_ms),
      ]);
      let runtime: PreparedRuntime | undefined;
      let stage = 'runtime';
      let failure: Error | undefined;
      try {
        runSignal.throwIfAborted();
        runtime = await composition.runtime.prepare({
          runId,
          plan,
          requirements: preflight.requirements,
          environment,
          mcpRelayCredentials: mcpRelayCredentials(
            preflight.requirements,
            relayEnvironment,
          ),
          signal: runSignal,
        });
        stage = 'agent';
        await preflight.agent.prepare({
          runId,
          plan,
          selection: plan.agent,
          runtime: projectAgentPrepareRuntime(runtime),
          inputs: composition.inputProvider,
          signal: runSignal,
        });
        stage = 'setup';
        const applied = await preflight.setup.apply({
          ...(webSearch ? { webSearchUrl: webSearch.service.url } : {}),
          runId,
          paths: runtime.paths,
          workspace: runtime.workspace,
          stateDirectories: runtime.stateDirectories,
          commands: runtime.commands,
          ...(runtime.pluginMcpConnections === undefined
            ? {}
            : { pluginMcpConnections: runtime.pluginMcpConnections }),
          inputs: composition.inputProvider,
          signal: runSignal,
        });
        stage = 'finalize';
        await runtime.finalizeSetup();
        if (webSearch)
          await assertWebSearchConfiguration(
            plan,
            runtime,
            webSearch.service.url,
          );
        stage = 'mcp';
        let serverCount = 0;
        for (const step of applied.steps) {
          if (step.uses !== 'forge/plugin') continue;
          const receipt = parseAgentPluginInstallationReceipt(step.resolution);
          const planned = plan.setup[step.index] as PluginSetupStepV1;
          const definition = pluginDefinitionForAgent(
            planned.with.plugin,
            plan.agent.adapter,
          );
          if (
            definition === undefined ||
            receipt.adapter !== plan.agent.adapter ||
            receipt.plugin !== definition.distribution.plugin ||
            receipt.marketplace !== definition.distribution.marketplace
          )
            throw new Error(
              'Plugin MCP receipt does not match the expected plugin and authentication.',
            );
          if (definition.mcpServers.length === 0) continue;
          // Expected servers come from the code-owned definition, never the receipt.
          if (
            !isNativePluginInstallationReceipt(receipt) ||
            receipt.native_plugin_id.split('@')[0] !==
              definition.distribution.plugin.split('@')[0]
          )
            throw new Error(
              'Plugin MCP receipt does not match the expected plugin and authentication.',
            );
          await preflight.agent.pluginInstaller!.checkMcp!({
            receipt,
            servers: definition.mcpServers,
            stateDirectories: runtime.stateDirectories,
            commands: runtime.commands.agent,
            signal: runSignal,
          });
          serverCount += definition.mcpServers.length;
        }
        stage = 'quiesce';
        const sealed = await runtime.quiesce();
        results.push(
          Object.freeze({
            selection: plan.selection,
            runtime: sealed.metadata,
            mcp_servers_checked: serverCount,
            mcp_authentication: serverCount > 0 ? 'verified' : 'untested',
            model_authentication: 'untested',
          }),
        );
      } catch (error) {
        failure = new Error(
          `Runtime readiness failed at ${stage} for ${plan.selection.case_id} (${plan.agent.adapter}/${plan.selection.treatment}): ${redactSecrets(readinessErrorDetail(error), [...credentialValues(environment), ...credentialValues(relayEnvironment), ...Object.values(runtime?.pluginMcpConnections ?? {}).map(({ token }) => token)]).value}`,
        );
      } finally {
        try {
          await webSearch?.service.close().catch(() => undefined);
          await runtime?.dispose();
        } catch {
          failure = new Error(
            `${failure?.message ?? 'Runtime readiness check finished'}; runtime cleanup failed.`,
          );
        }
      }
      if (failure) throw failure;
    }
    return Object.freeze(results);
  } finally {
    await Promise.allSettled(
      readinessSearch.map(({ service }) => service.close()),
    );
  }
}

function readinessErrorDetail(error: unknown): string {
  const messages: string[] = [];
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages.join(' ') || 'check failed';
}

export interface RuntimeReadinessResult {
  readonly selection: ResolvedRunPlanV1['selection'];
  readonly runtime: Readonly<Record<string, string>>;
  readonly mcp_servers_checked: number;
  readonly mcp_authentication: 'verified' | 'untested';
  readonly model_authentication: 'untested';
}

/** Execute one already-resolved run and return only after atomic commit. */
export async function executeEval(
  request: ExecuteEvalInput,
): Promise<CompletedRunV1> {
  return executeEvalWithSetupActions(request, defaultSetupActionRegistry);
}

/** @internal Engine-bound variant using one already-frozen action registry. */
export async function executeEvalWithSetupActions(
  request: ExecuteEvalInput,
  setupActions: SetupActionRegistry,
): Promise<CompletedRunV1> {
  return executeEvalWithTestHooks(request, {}, setupActions);
}

/** @internal Unexported package test seam; production always uses fixed waits. */
export async function executeEvalWithTestHooks(
  request: ExecuteEvalInput,
  hooks: ExecuteEvalTestHooks,
  setupActions: SetupActionRegistry = defaultSetupActionRegistry,
): Promise<CompletedRunV1> {
  let input: ExecuteEvalInput;
  try {
    input = {
      ...request,
      plan: parseResolvedRunPlanWithSetupActions(request.plan, setupActions),
    };
  } catch (error) {
    throw executionError(
      'invalid_plan',
      'preflight',
      'Forge received an invalid resolved run plan.',
      error,
    );
  }
  const externalSignal = input.signal ?? new AbortController().signal;
  const now = input.now ?? (() => new Date());
  const startedAt = now();
  const events = createRunEventEmitter(
    input.runId,
    [input.composition.observer, input.observer].filter(
      (observer): observer is RunObserver => observer !== undefined,
    ),
    now,
  );
  assertRunId(input.runId);
  const diagnostics =
    input.attemptDiagnostics ??
    createAttemptRecorder({
      identity: attemptDiagnosticsIdentity(input.runId, input.plan),
      reservedAt: startedAt.toISOString(),
      write: createAttemptDiagnosticsWriter(
        input.composition.attemptDiagnosticsStore,
      ),
    });
  assertAttemptDiagnosticsIdentity(
    diagnostics.snapshot.identity,
    attemptDiagnosticsIdentity(
      input.runId,
      input.plan,
      diagnostics.snapshot.identity.experiment_run_id,
    ),
  );
  let phase: RunPhase = 'preflight';
  let webSearch: PreparedWebSearch | undefined;
  let prepared: PreparedRuntime | undefined;
  let sealed: SealedRuntime | undefined;
  let transaction: RunArtifactTransaction | undefined;
  let runtimeDisposed = false;
  let diagnosticSecrets: readonly string[] | undefined;
  let restrictedCapture = false;
  let observedSessionId: string | undefined;
  let ambiguousSession = false;
  let failedSession: AgentSession | undefined;
  let failedAgent: AgentAdapter | undefined;
  let failureEvidence:
    | ReturnType<typeof createFailureEvidenceCapture>
    | undefined;

  await diagnostics.start(startedAt.toISOString(), false);
  const executionTimeout = createExecutionTimeout(
    input.plan.limits.run_timeout_ms,
  );
  const timeoutSignal = executionTimeout.signal;
  const signal = AbortSignal.any([externalSignal, timeoutSignal]);
  let timeoutMs = input.plan.limits.run_timeout_ms;
  let timeoutBudget = 'Run';
  try {
    const preflight = await events.phase('preflight', async () => {
      phase = 'preflight';
      throwIfAborted(signal, phase);
      assertRunId(input.runId);
      return buildEvalPreflight(
        input.plan,
        input.composition,
        hooks.setupExecutor ?? createSetupExecutorForRegistry(setupActions),
      );
    });

    await executionTimeout.withoutRecordingTime(() => diagnostics.flush());

    webSearch = await prepareWebSearch(
      input.plan,
      input.composition,
      input.runId,
      signal,
    );
    const environment = await resolveEnvironment(
      input,
      preflight.environmentSpecification,
      signal,
      webSearch?.credentialResolver,
    );
    const relayEnvironment = await resolveEnvironment(
      input,
      mcpRelayEnvironment(preflight.requirements),
      signal,
      webSearch?.credentialResolver,
    );
    let completions: PreparedCompletionRuntime;
    try {
      completions = await prepareCompletionRuntime({
        runId: input.runId,
        bindings: preflight.completionBindings,
        credentialResolver: input.composition.credentialResolver,
        onObservation: diagnostics.completions,
        redactionSecrets: [
          ...credentialValues(environment),
          ...credentialValues(relayEnvironment),
        ],
        signal,
      });
    } catch (error) {
      throw executionError(
        'credential_failed',
        'preflight',
        'Forge could not prepare the completion providers required by this run.',
        error,
      );
    }
    const secrets = uniqueStrings([
      ...credentialValues(environment),
      ...credentialValues(relayEnvironment),
      ...completions.secrets,
      ...(webSearch?.secrets ?? []),
    ]);

    diagnosticSecrets = secrets;
    const capture = diagnostics.agentCapture(
      secrets,
      input.composition.restrictedDiagnosticExcerpts,
    );
    restrictedCapture = capture.restrictedExcerpts;
    failureEvidence = createFailureEvidenceCapture({
      capture,
      identity: preflight.agentEvidenceIdentity,
      model: input.plan.agent.model,
      requested: input.composition.restrictedDiagnosticExcerpts === true,
    });
    failedAgent = preflight.agent;

    prepared = await events.phase('runtime_prepare', async () => {
      phase = 'runtime_prepare';
      await executionTimeout.withoutRecordingTime(() =>
        diagnostics.phase('runtime_prepare'),
      );
      throwIfAborted(signal, phase);
      return input.composition.runtime.prepare({
        runId: input.runId,
        plan: input.plan,
        environment,
        requirements: preflight.requirements,
        mcpRelayCredentials: mcpRelayCredentials(
          preflight.requirements,
          relayEnvironment,
        ),
        signal,
      });
    });
    secrets.push(
      ...Object.values(prepared.pluginMcpConnections ?? {}).map(
        ({ token }) => token,
      ),
    );

    await preflight.agent.prepare({
      runId: input.runId,
      plan: input.plan,
      selection: input.plan.agent,
      runtime: projectAgentPrepareRuntime(prepared),
      inputs: input.composition.inputProvider,
      signal,
    });

    const setupArtifact = await events.phase('setup', async () => {
      phase = 'setup';
      await executionTimeout.withoutRecordingTime(() =>
        diagnostics.phase('setup'),
      );
      throwIfAborted(signal, phase);
      const applied = await preflight.setup.apply({
        ...(webSearch ? { webSearchUrl: webSearch.service.url } : {}),
        runId: input.runId,
        paths: prepared!.paths,
        workspace: prepared!.workspace,
        stateDirectories: prepared!.stateDirectories,
        ...(prepared!.pluginMcpConnections === undefined
          ? {}
          : { pluginMcpConnections: prepared!.pluginMcpConnections }),
        commands: Object.freeze({
          uncredentialed: prepared!.commands.uncredentialed,
          setup: (credentialEnvironmentNames: readonly string[]) =>
            prepared!.commands.setup(credentialEnvironmentNames),
        }),
        inputs: input.composition.inputProvider,
        signal,
      });
      const artifact = buildSetupArtifact(input.plan, applied);
      assertNoSecretsInJsonValue(artifact, secrets, 'setup.json');
      assertNoSecrets(serializeCanonicalJson(artifact), secrets, 'setup.json');
      throwIfAborted(signal, phase);
      await prepared!.finalizeSetup();
      if (webSearch)
        await assertWebSearchConfiguration(
          input.plan,
          prepared!,
          webSearch.service.url,
        );
      return artifact;
    });

    const interaction = await events.phase('interaction', async () => {
      phase = 'interaction';
      await executionTimeout.withoutRecordingTime(() =>
        diagnostics.phase('interaction'),
      );
      throwIfAborted(signal, phase);
      const session = await preflight.agent.openSession({
        diagnostics: {
          ...capture,
          observeSessionId(id) {
            if (
              !isSafeSessionIdentity(id) ||
              (observedSessionId !== undefined && observedSessionId !== id)
            )
              ambiguousSession = true;
            else observedSessionId = id;
          },
          nativeSession: failureEvidence!.nativeSession,
          nativeSessionUnavailable: failureEvidence!.nativeSessionUnavailable,
          record: (record, excerpts, publication) =>
            publication === 'invocation_boundary'
              ? executionTimeout.withoutRecordingTime(() =>
                  capture.record(record, excerpts),
                )
              : capture.record(record, excerpts),
        },
        runId: input.runId,
        plan: input.plan,
        selection: input.plan.agent,
        runtime: projectAgentSessionRuntime(prepared!),
        inputs: input.composition.inputProvider,
        signal,
      });
      failedSession = session;
      const completed = await executeInteraction(
        input.plan,
        session,
        completions,
        secrets,
        signal,
        hooks.waitBeforeCompletionRetry,
        events.agentUsage,
        failureEvidence!.completed,
      );
      throwIfAborted(signal, phase);
      return completed;
    });

    sealed = await events.phase('quiesce', async () => {
      phase = 'quiesce';
      await executionTimeout.withoutRecordingTime(() =>
        diagnostics.phase('quiesce'),
      );
      const runtime = await prepared!.quiesce();
      await webSearch?.service.close().catch(() => undefined);
      return runtime;
    });

    const evaluationTimeoutMs = input.plan.limits.evaluation_timeout_ms;
    if (evaluationTimeoutMs !== undefined) {
      executionTimeout.restart(evaluationTimeoutMs);
      throwIfAborted(signal, phase);
      timeoutMs = evaluationTimeoutMs;
      timeoutBudget = 'Evaluation';
    }

    const selectedEvidence = await events.phase('evidence', async () => {
      phase = 'evidence';
      await executionTimeout.withoutRecordingTime(() =>
        diagnostics.phase('evidence'),
      );
      throwIfAborted(signal, phase);
      if (interaction.turns.length === 0) {
        return {
          evidence: rolePlayerErrorEvidence(
            input.plan,
            preflight.agent,
            preflight.agentEvidenceIdentity,
          ),
          nativeArtifact: undefined,
          warnings: [],
        };
      }
      if (interaction.sessionId === null) {
        throw new TypeError(
          'A completed agent turn requires a session identity.',
        );
      }
      const evidenceContext = {
        runId: input.runId,
        plan: input.plan,
        selection: input.plan.agent,
        runtime: projectAgentEvidenceRuntime(sealed!),
        sessionId: interaction.sessionId,
        signal,
      };
      const captured = await abortable(
        preflight.agent.collectNativeArtifact?.(evidenceContext),
        signal,
      );
      const collected = await abortable(
        preflight.agent.collectEvidence(evidenceContext),
        signal,
      );
      const nativeArtifact = buildNativeArtifact(
        captured,
        collected,
        preflight.agent,
        interaction.sessionId,
      );
      const fallbackTurns = redactSecrets(interaction.turns, secrets);
      const evidence = selectAgentEvidence({
        agent: preflight.agent,
        identity: preflight.agentEvidenceIdentity,
        model: input.plan.agent.model,
        sessionId: interaction.sessionId,
        completedTurns: interaction.turns,
        fallbackTurns: fallbackTurns.value,
        collected,
      });
      assertEvidenceMatchesRun(
        evidence,
        preflight.agent,
        interaction.sessionId,
      );
      return {
        evidence,
        nativeArtifact,
        warnings: mcpToolRefusalWarnings(collected.mcpToolRefusals),
        fallbackRedactions:
          evidence.completeness === 'fallback'
            ? fallbackTurns.replacements + interaction.toolResultRedactions
            : 0,
        fallbackTurns: fallbackTurns.value,
        fallbackTurnRedactions: fallbackTurns.replacements,
      };
    });
    const selectedRedacted = redactNormalizedTrajectory(
      selectedEvidence.evidence,
      secrets,
    );
    selectedRedacted.replacements += selectedEvidence.fallbackRedactions ?? 0;

    const evaluated = await events.phase('evaluation', async () => {
      phase = 'evaluation';
      await executionTimeout.withoutRecordingTime(() =>
        diagnostics.phase('evaluation'),
      );
      throwIfAborted(signal, phase);
      const criteria = input.plan.evaluation.judging_criteria;
      let criterionResults:
        | Awaited<ReturnType<typeof judgeCriteria>>
        | undefined;
      let judgeEvidence: JudgeEvidenceV1 | undefined;
      let evidenceWarnings:
        | ReturnType<typeof criterionEvidenceWarnings>
        | undefined;
      const safeWorkspace =
        criteria.length === 0
          ? undefined
          : redactJudgeWorkspaceEvidence(
              (
                await collectJudgeWorkspaceEvidence(sealed!.workspace, {
                  signal,
                })
              ).evidence,
              secrets,
            );
      const workspace =
        safeWorkspace === undefined
          ? undefined
          : {
              entries: safeWorkspace.entries.map((entry) => ({
                path: entry.path,
                content: entry.content,
                truncated: entry.truncated,
              })),
              complete: safeWorkspace.complete,
              truncated: safeWorkspace.truncated,
              warnings: safeWorkspace.warnings.map((warning) => ({
                ...warning,
              })),
            };
      const prompt =
        workspace === undefined
          ? undefined
          : sizeJudgePrompt(input.plan, workspace);
      const resolved =
        prompt === undefined
          ? undefined
          : resolveJudgeTranscript({
              promptOverheadBytes: prompt.promptOverheadBytes,
              selected: selectedRedacted,
              buildDriver: (reason) => {
                if (interaction.sessionId === null) {
                  throw new TypeError(
                    'Driver evidence requires a completed agent session.',
                  );
                }
                const evidence = createDriverFallbackEvidence(
                  {
                    agent: preflight.agent,
                    identity: preflight.agentEvidenceIdentity,
                    model: input.plan.agent.model,
                    sessionId: interaction.sessionId,
                    completedTurns: interaction.turns,
                    ...(selectedEvidence.fallbackTurns === undefined
                      ? {}
                      : { fallbackTurns: selectedEvidence.fallbackTurns }),
                  },
                  reason,
                );
                assertEvidenceMatchesRun(
                  evidence,
                  preflight.agent,
                  interaction.sessionId,
                );
                const driver = redactNormalizedTrajectory(evidence, secrets);
                driver.replacements +=
                  (selectedEvidence.fallbackTurnRedactions ?? 0) +
                  interaction.toolResultRedactions;
                return driver;
              },
            });
      const redacted = resolved?.redacted ?? selectedRedacted;
      if (resolved !== undefined && prompt !== undefined) {
        const judgeTranscript = resolved.transcript;
        const safeWorkspaceText = prompt.workspaceText;
        evidenceWarnings = criterionEvidenceWarnings({
          trajectory: redacted.evidence,
          workspace: safeWorkspace!,
        });
        criterionResults = await judgeCriteria(
          {
            transcript: judgeTranscript,
            criteria,
            evidenceWarnings,
            ...(input.plan.evaluation.example_answer === undefined
              ? {}
              : { exampleAnswer: input.plan.evaluation.example_answer }),
            ...(safeWorkspaceText.length === 0
              ? {}
              : { workspaceText: safeWorkspaceText }),
            signal,
          },
          createCompletionDecisionModel({
            model: {
              provider: input.plan.evaluation.judge!.provider,
              model: input.plan.evaluation.judge!.model,
            },
            method: judgeMethodOf(input.plan.evaluation.judge!),
            invoke: (request) =>
              abortable(
                completions.invoke('judge', request, request.signal),
                request.signal,
              ),
            validateRequest: (request) =>
              assertJudgePromptWillRemainUnchanged(request, secrets),
          }),
          {
            redactionSecrets: secrets,
            onRetryDecision: completions.recordRetryDecision,
            ...(hooks.waitBeforeCompletionRetry === undefined
              ? {}
              : {
                  waitBeforeRetry: (attempt, retrySignal) =>
                    hooks.waitBeforeCompletionRetry!(
                      'judge',
                      attempt,
                      retrySignal ?? signal,
                    ),
                }),
          },
        );
        judgeEvidence = parseJudgeEvidence(
          {
            transcript: {
              source: judgeTranscript.source,
              projection_id: judgeTranscript.projectionId,
              trajectory_scope: judgeTranscript.trajectoryScope,
              included_step_sources: [...judgeTranscript.includedStepSources],
              copied_context: judgeTranscript.copiedContext,
              included_fields: [...judgeTranscript.includedFields],
              steps: JSON.parse(judgeTranscript.transcriptJson),
              ...(resolved.reason === 'judge_budget_exceeded'
                ? { omitted: 'judge_budget_exceeded' }
                : {}),
            },
            workspace,
          },
          { forgeVersion: FORGE_VERSION },
        );
      }
      const result = await abortable(
        evaluateRunEvidence({
          plan: input.plan,
          trajectory: redacted.evidence.trajectory,
          workspace: sealed!.workspace,
          ...(criterionResults === undefined ? {} : { criterionResults }),
          ...(evidenceWarnings === undefined ? {} : { evidenceWarnings }),
          signal,
        }),
        signal,
      );
      return { ...result, judgeEvidence, redacted };
    });
    throwIfAborted(signal, phase);

    const interactionArtifact = redactInteractionArtifact(
      buildInteractionArtifact(input.plan, interaction),
      secrets,
    );

    const coreArtifacts = buildCoreArtifacts(
      input.plan,
      setupArtifact,
      serializeAtifTrajectory(evaluated.redacted.evidence.trajectory),
      interactionArtifact,
      evaluated.workspaceEvidence,
      evaluated.judgeEvidence,
    );
    for (const artifact of coreArtifacts) {
      assertNoSecrets(artifact.body, secrets, artifact.path);
    }
    const coreDescriptors = coreArtifacts.map(describeArtifact);
    const nativeArtifacts =
      selectedEvidence.nativeArtifact === undefined
        ? []
        : [selectedEvidence.nativeArtifact];
    const nativeDescriptors = nativeArtifacts.map(describeArtifact);
    const supplementalDescriptors = await events.phase(
      'artifact_stage',
      async () => {
        phase = 'artifact_stage';
        await executionTimeout.withoutRecordingTime(() =>
          diagnostics.phase('artifact_stage'),
        );
        throwIfAborted(signal, phase);
        let contributedArtifacts: RunArtifact[] = [];
        if ((input.composition.contributors?.length ?? 0) > 0) {
          const contributorResult = buildResult({
            input,
            agent: preflight.agent,
            agentMetadata: preflight.agentMetadata,
            runtime: sealed!,
            interaction,
            setupArtifact,
            ...(webSearch
              ? { webSearch: searchResultObservation(webSearch) }
              : {}),
            completionCalls: completions.calls,
            completionCallTotals: completions.totals,
            evidence: evaluated.redacted.evidence,
            redactionCount: evaluated.redacted.replacements,
            evaluation: evaluated.evaluation,
            coreDescriptors,
            supplementalDescriptors: nativeDescriptors,
            warnings: [
              ...rolePlayerWarnings(interaction.failure),
              ...selectedEvidence.warnings,
            ],
            startedAt,
            completedAt: now(),
          });
          contributedArtifacts = await buildSupplementalArtifacts(
            input,
            contributorResult,
            secrets,
            signal,
          );
        }
        const supplementalArtifacts = [
          ...nativeArtifacts,
          ...contributedArtifacts,
        ];
        transaction = await input.composition.artifactStore.begin(input.runId);
        throwIfAborted(signal, phase);
        for (const artifact of [...coreArtifacts, ...supplementalArtifacts]) {
          await transaction.write(artifact);
          throwIfAborted(signal, phase);
        }
        return [
          ...nativeDescriptors,
          ...contributedArtifacts.map(describeArtifact),
        ];
      },
    );

    const warnings: RunWarningV1[] = [
      ...rolePlayerWarnings(interaction.failure),
      ...selectedEvidence.warnings,
    ];
    await events.phase('runtime_dispose', async () => {
      phase = 'runtime_dispose';
      await executionTimeout.withoutRecordingTime(() =>
        diagnostics.phase('runtime_dispose'),
      );
      try {
        await prepared!.dispose();
      } catch {
        const cleanupWarning: RunWarningV1 = {
          code: 'runtime_cleanup_failed',
          message:
            'Runtime cleanup failed after canonical artifacts were staged.',
        };
        diagnostics.cleanupFailure('runtime_dispose_failed');
        warnings.push(cleanupWarning);
        await events.warning('runtime_dispose', cleanupWarning.message);
      } finally {
        runtimeDisposed = true;
        diagnostics.cleanupCompleted();
      }
      throwIfAborted(signal, phase);
    });

    const result = buildResult({
      input,
      agent: preflight.agent,
      agentMetadata: preflight.agentMetadata,
      runtime: sealed,
      interaction,
      setupArtifact,
      ...(webSearch ? { webSearch: searchResultObservation(webSearch) } : {}),
      completionCalls: completions.calls,
      completionCallTotals: completions.totals,
      evidence: evaluated.redacted.evidence,
      redactionCount: evaluated.redacted.replacements,
      evaluation: evaluated.evaluation,
      coreDescriptors,
      supplementalDescriptors,
      warnings,
      startedAt,
      completedAt: now(),
    });
    assertNoSecrets(serializeCanonicalJson(result), secrets, 'result.json');

    const committed = await events.phase('result_commit', async () => {
      phase = 'result_commit';
      await executionTimeout.withoutRecordingTime(() =>
        diagnostics.phase('result_commit'),
      );
      throwIfAborted(signal, phase);
      // An atomic commit must settle before reporting success or rolling back.
      return transaction!.commit(
        result as unknown as Readonly<Record<string, unknown>>,
      );
    });
    transaction = undefined;
    const committedResult = parseRunResult(committed.result);
    await diagnostics.finish('completed');
    if (diagnostics.recordingFailed)
      void events.warning(
        phase,
        'Attempt diagnostics could not be fully recorded.',
      );
    return {
      runId: committed.runId,
      location: committed.location,
      result: committedResult,
    };
  } catch (error) {
    // Cleanup may outlast the timeout; retain the failure which started it.
    const aborted = signal.aborted;
    const timedOut =
      aborted &&
      timeoutSignal.aborted &&
      signal.reason === timeoutSignal.reason;
    const primary = aborted
      ? new ForgeExecutionError(
          'aborted',
          phase,
          timedOut
            ? `The Forge run timed out after ${timeoutMs}ms during ${phase} (${timeoutBudget.toLowerCase()} budget).`
            : 'The Forge run was cancelled by the caller.',
          {
            cause: signal.reason,
            diagnostic: {
              reason: timedOut ? 'timeout' : 'cancelled',
              message: timedOut
                ? `${timeoutBudget} timeout of ${timeoutMs}ms exceeded during ${phase}.`
                : 'Caller cancellation stopped the run.',
            },
          },
        )
      : mapExecutionError(error, phase, diagnosticSecrets);
    if (failureEvidence) {
      const initial = failureEvidence.finish();
      diagnostics.failureEvidence(initial.record, initial.bodies);
    }
    await diagnostics.failure({
      error_code: primary.code,
      phase: primary.phase,
      reason: primary.diagnostic?.reason ?? 'failure',
      message: primary.diagnostic?.message ?? primary.message,
    });
    if (failureEvidence) {
      const native: FailureNativeCapture =
        restrictedCapture &&
        prepared &&
        !runtimeDisposed &&
        failedSession &&
        failedAgent
          ? await collectFailedNativeArtifact({
              prepared,
              sealed,
              agent: failedAgent,
              session: failedSession,
              observedSessionId,
              ambiguousSession,
              runId: input.runId,
              plan: input.plan,
            })
          : { reason: failedSession ? 'read_failed' : 'not_started' };
      const captured = failureEvidence.finish(native);
      diagnostics.failureEvidence(captured.record, captured.bodies);
    }
    await transaction
      ?.rollback()
      .catch(() => diagnostics.cleanupFailure('rollback_failed'));
    if (prepared && !runtimeDisposed) {
      await prepared
        .dispose()
        .catch(() => diagnostics.cleanupFailure('runtime_dispose_failed'));
    }
    diagnostics.cleanupCompleted();
    await diagnostics.finish('errored');
    if (diagnostics.recordingFailed)
      void events.warning(
        phase,
        'Attempt diagnostics could not be fully recorded.',
      );
    throw primary;
  } finally {
    await webSearch?.service.close().catch(() => undefined);
    executionTimeout.dispose();
  }
}

const FAILURE_QUIESCE_TIMEOUT_MS = 60_000;
const FAILURE_NATIVE_CAPTURE_TIMEOUT_MS = 500;
async function collectFailedNativeArtifact(input: {
  prepared: PreparedRuntime;
  sealed: SealedRuntime | undefined;
  agent: AgentAdapter;
  session: AgentSession;
  observedSessionId: string | undefined;
  ambiguousSession: boolean;
  runId: string;
  plan: ResolvedRunPlanV1;
}): Promise<FailureNativeCapture> {
  const controller = new AbortController();
  let unavailableReason: AgentNativeArtifactUnavailableReason = 'read_failed';
  async function withinBudget<T>(
    operation: () => Promise<T>,
    durationMs: number,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('Failure evidence capture timed out.'));
          }, durationMs);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const completedSessionId = input.session.sessionId();
    if (
      input.ambiguousSession ||
      (completedSessionId !== undefined &&
        input.observedSessionId !== undefined &&
        completedSessionId !== input.observedSessionId)
    )
      return { reason: 'identity_conflict' };
    const sessionId = input.observedSessionId ?? completedSessionId;
    if (!sessionId) return { reason: 'not_started' };
    if (!isSafeSessionIdentity(sessionId))
      return { reason: 'identity_conflict' };
    if (!input.agent.collectNativeArtifact) return { reason: 'not_supported' };
    const sealed =
      input.sealed ??
      (await withinBudget(
        () => input.prepared.quiesce(),
        FAILURE_QUIESCE_TIMEOUT_MS,
      ));
    return await withinBudget(async (): Promise<FailureNativeCapture> => {
      const native = await input.agent.collectNativeArtifact!({
        runId: input.runId,
        plan: input.plan,
        selection: input.plan.agent,
        runtime: projectAgentEvidenceRuntime(sealed),
        sessionId,
        signal: controller.signal,
        onNativeArtifactUnavailable(reason) {
          const parsed = failureEvidenceReasonSchema.safeParse(reason);
          unavailableReason = parsed.success ? parsed.data : 'read_failed';
        },
      });
      if (!native) return { reason: unavailableReason };
      if (native.sessionId !== sessionId)
        return { reason: 'identity_conflict' };
      if (native.body.byteLength > MAX_FAILURE_NATIVE_SOURCE_BYTES)
        return { reason: 'too_large' };
      return { artifact: native };
    }, FAILURE_NATIVE_CAPTURE_TIMEOUT_MS);
  } catch {
    return {
      reason: controller.signal.aborted ? 'timed_out' : unavailableReason,
    };
  } finally {
    controller.abort();
  }
}

function createExecutionTimeout(durationMs: number) {
  const controller = new AbortController();
  let remaining = durationMs;
  let resumedAt = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  let active = true;
  const expire = () =>
    controller.abort(
      new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      ),
    );
  function resume() {
    resumedAt = performance.now();
    if (active && !controller.signal.aborted) {
      if (remaining <= 0) expire();
      else {
        timer = setTimeout(expire, remaining);
        timer.unref();
      }
    }
  }
  function pause() {
    clearTimeout(timer);
    if (!active) return;
    remaining -= performance.now() - resumedAt;
    if (remaining <= 0) expire();
  }
  resume();
  return {
    signal: controller.signal,
    restart(duration: number) {
      pause();
      if (controller.signal.aborted) return;
      remaining = duration;
      resume();
    },
    async withoutRecordingTime(record: () => Promise<void>) {
      pause();
      try {
        await record();
      } finally {
        resume();
      }
    },
    dispose() {
      pause();
      active = false;
    },
  };
}

/** Abandon late results on abort; hosts still own their underlying work. */
async function abortable<T>(
  operation: Promise<T> | T,
  signal: AbortSignal,
): Promise<T> {
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    const value = await Promise.race([operation, aborted]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

interface ExecutedInteraction {
  readonly openRouterSearch?: OpenRouterSearchResult;
  readonly turns: readonly ConversationTurn[];
  readonly stopReason: RunStopReasonV1;
  readonly totalCostUsd: number | null;
  readonly usage: AgentTokenUsage | undefined;
  readonly sessionId: string | null;
  readonly avaAudit?: AvaConversationAudit;
  readonly failure: RolePlayerErrorV1 | null;
  readonly toolResultRedactions: number;
}

async function executeInteraction(
  plan: ResolvedRunPlanV1,
  session: AgentSession,
  completions: PreparedCompletionRuntime,
  secrets: readonly string[],
  signal: AbortSignal,
  waitBeforeCompletionRetry: ExecuteEvalTestHooks['waitBeforeCompletionRetry'],
  onUsage: (turn: number, usage: AgentTokenUsage) => Promise<void>,
  completedTurn: (message: string, turn: AgentTurn) => void,
): Promise<ExecutedInteraction> {
  let lastTurnSessionId: string | undefined;
  const usages: (AgentTokenUsage | undefined)[] = [];
  const searchTurns: (readonly OpenRouterSearchResponse[] | undefined)[] = [];
  const searchObservation = () => {
    const engine = plan.agent.model_profile?.web_search?.engine;
    return engine === undefined
      ? {}
      : { openRouterSearch: summarizeOpenRouterSearch(engine, searchTurns) };
  };
  let toolResultRedactions = 0;
  const trackedSession: AgentSession = Object.freeze({
    sessionId: () => session.sessionId(),
    async send(
      message: string,
      options: { signal: AbortSignal },
    ): Promise<AgentTurn> {
      const declaredBeforeTurn = session.sessionId();
      if (
        declaredBeforeTurn !== undefined &&
        (!isSafeSessionIdentity(declaredBeforeTurn) ||
          (lastTurnSessionId !== undefined &&
            declaredBeforeTurn !== lastTurnSessionId))
      ) {
        throw new TypeError(
          'Agent changed session identity before a completed turn.',
        );
      }
      const snapshot = snapshotAgentTurn(
        await session.send(message, options),
        secrets,
      );
      const turn = snapshot.turn;
      toolResultRedactions += snapshot.toolResultRedactions;
      if (
        (declaredBeforeTurn !== undefined &&
          declaredBeforeTurn !== turn.sessionId) ||
        (lastTurnSessionId !== undefined &&
          lastTurnSessionId !== turn.sessionId)
      ) {
        throw new TypeError('Agent changed session identity between turns.');
      }
      const declaredSessionId = session.sessionId();
      if (
        declaredSessionId !== undefined &&
        declaredSessionId !== turn.sessionId
      ) {
        throw new TypeError(
          'Agent turn identity does not match its persistent session.',
        );
      }
      usages.push(turn.usage);
      searchTurns.push(turn.openRouterSearch);
      if (turn.usage !== undefined) await onUsage(usages.length, turn.usage);
      lastTurnSessionId = turn.sessionId;
      completedTurn(message, turn);
      return turn;
    },
  });

  if (plan.interaction.mode === 'one_shot') {
    const response = await trackedSession.send(
      plan.interaction.effective_prompt,
      { signal },
    );
    const toolCalls = response.toolCalls.map((call) => ({ ...call }));
    const turns: readonly ConversationTurn[] = Object.freeze([
      Object.freeze({
        turn: 1,
        user: plan.interaction.effective_prompt,
        assistant: response.text,
        toolCalls: Object.freeze(toolCalls),
      }),
    ]);
    return Object.freeze({
      turns,
      stopReason: 'task_complete',
      totalCostUsd: response.costUsd ?? null,
      usage: sumAgentTokenUsage(usages),
      ...searchObservation(),
      sessionId: resolveSessionId(session, lastTurnSessionId, true),
      failure: null,
      toolResultRedactions,
    });
  }

  if (plan.role_player === undefined || plan.interaction.task === undefined) {
    throw new TypeError(
      'A multi-turn plan requires a role-player model and task.',
    );
  }
  const ava = new AvaRolePlayer(
    {
      task: plan.interaction.task,
      ...(plan.interaction.context === undefined
        ? {}
        : { context: plan.interaction.context }),
      ...(plan.interaction.initial_prompt === undefined
        ? {}
        : { initialPrompt: plan.interaction.initial_prompt }),
      signal,
    },
    (request) => completions.invoke('role_player', request, signal),
    {
      redactionSecrets: completions.secrets,
      onRetryDecision: completions.recordRetryDecision,
      ...(waitBeforeCompletionRetry === undefined
        ? {}
        : {
            waitBeforeRetry: (attempt: number, retrySignal: AbortSignal) =>
              waitBeforeCompletionRetry('role_player', attempt, retrySignal),
          }),
    },
  );
  const conversation = await runConversation({
    session: trackedSession,
    ava,
    maxTurns: plan.interaction.max_turns,
    signal,
  });
  const failure =
    conversation.failure === null
      ? null
      : rolePlayerErrorRecord(conversation.failure);
  return Object.freeze({
    turns: conversation.turns,
    stopReason: conversation.stopReason,
    totalCostUsd: conversation.totalCostUsd,
    usage: sumAgentTokenUsage(usages),
    ...searchObservation(),
    sessionId: resolveSessionId(
      session,
      lastTurnSessionId,
      conversation.turns.length > 0,
    ),
    avaAudit: conversation.avaAudit,
    failure,
    toolResultRedactions,
  });
}

function snapshotAgentTurn(
  turn: AgentTurn,
  secrets: readonly string[],
): { turn: AgentTurn; toolResultRedactions: number } {
  if (
    !turn ||
    typeof turn.text !== 'string' ||
    turn.text.length > 16 * 1024 * 1024 ||
    !Array.isArray(turn.toolCalls) ||
    turn.toolCalls.length > 100_000 ||
    !isSafeSessionIdentity(turn.sessionId) ||
    (turn.costUsd !== undefined &&
      (!Number.isFinite(turn.costUsd) || turn.costUsd < 0))
  ) {
    throw new TypeError('Agent returned an invalid completed turn.');
  }
  for (const call of turn.toolCalls) {
    if (
      !call ||
      !isSafeToolMetadata(call.name) ||
      (call.id !== undefined && !isSafeToolMetadata(call.id)) ||
      (call.result !== undefined &&
        (typeof call.result.content !== 'string' ||
          (call.result.isError !== undefined &&
            typeof call.result.isError !== 'boolean') ||
          (call.result.truncated !== undefined &&
            typeof call.result.truncated !== 'boolean')))
    ) {
      throw new TypeError('Agent returned an invalid tool call.');
    }
  }
  let toolResultRedactions = 0;
  const toolCalls = turn.toolCalls.map((call) => {
    if (call.result === undefined) return call;
    const redacted = redactSecrets(
      {
        content: call.result.content,
        ...(call.result.isError === undefined
          ? {}
          : { isError: call.result.isError }),
        ...(call.result.truncated === undefined
          ? {}
          : { truncated: call.result.truncated }),
      },
      secrets,
    );
    toolResultRedactions += redacted.replacements;
    return { ...call, result: redacted.value };
  });
  return {
    turn: Object.freeze({
      text: turn.text,
      sessionId: turn.sessionId,
      toolCalls: snapshotAgentToolCalls(toolCalls),
      ...(turn.costUsd === undefined ? {} : { costUsd: turn.costUsd }),
      ...(turn.usage === undefined
        ? {}
        : { usage: Object.freeze(observeAgentTokenUsage(turn.usage)) }),
      ...snapshotSearchResponses(turn.openRouterSearch),
    }),
    toolResultRedactions,
  };
}

function snapshotSearchResponses(
  value: unknown,
): Pick<AgentTurn, 'openRouterSearch'> {
  if (!Array.isArray(value) || value.length > 2_000) return {};
  const parsed = OpenRouterSearchResponseSchema.array()
    .min(1)
    .max(2_000)
    .safeParse(value);
  if (!parsed.success) return {};
  return {
    openRouterSearch: Object.freeze(
      parsed.data.map((item) =>
        Object.freeze({
          ...item,
          usage: Object.freeze(item.usage),
        }),
      ),
    ),
  };
}

function resolveSessionId(
  session: AgentSession,
  lastTurnSessionId: string | undefined,
  required: boolean,
): string | null {
  if (!required) {
    if (lastTurnSessionId !== undefined) {
      throw new TypeError(
        'Agent session identity exists without a completed turn.',
      );
    }
    return null;
  }
  const declaredSessionId = session.sessionId();
  if (
    declaredSessionId !== undefined &&
    lastTurnSessionId !== undefined &&
    declaredSessionId !== lastTurnSessionId
  ) {
    throw new TypeError(
      'Agent turn identity does not match its persistent session.',
    );
  }
  const value = declaredSessionId ?? lastTurnSessionId;
  if (!isSafeSessionIdentity(value)) {
    throw new TypeError('Agent completed without a safe session identity.');
  }
  return value;
}

function isSafeSessionIdentity(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4_096 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isSafeToolMetadata(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4_096 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function rolePlayerErrorRecord(error: {
  readonly status: 'role_player_error';
  readonly errorType: 'parse_error' | 'request_error';
  readonly attempts: number;
  readonly explanation: string;
  readonly message?: string;
}): RolePlayerErrorV1 {
  return Object.freeze({
    status: error.status,
    error_type: error.errorType,
    attempts: error.attempts,
    explanation: error.explanation,
    ...(error.message === undefined ? {} : { message: error.message }),
  });
}

function buildEvalPreflight(
  plan: ResolvedRunPlanV1,
  composition: ForgeComposition,
  setupExecutor: SetupExecutor,
): EvalPreflight {
  assertExecutablePlan(plan);
  const agent = selectedAgent(plan, composition);
  const agentMetadata = agentAdapterMetadataSchema
    .optional()
    .parse(agent.metadataForSelection?.(plan.agent) ?? agent.metadata);
  const agentEvidenceIdentity = parseAgentEvidenceIdentity(
    agent.evidenceIdentity(plan.agent),
  );
  preflightWebSearch(plan, composition);
  const agentRequirements = normalizeAgentRequirements(
    agent.requirements(plan.agent),
  );
  const setup = setupExecutor.preflight(plan.setup, {
    agentStateDirectories: agentRequirements.stateDirectories,
    selection: plan.agent,
    runtime: plan.runtime,
    ...(agent.pluginInstaller === undefined
      ? {}
      : { pluginInstaller: agent.pluginInstaller }),
  });
  const baseRequirements = mergeRuntimeRequirements(
    {
      executables: agentRequirements.executables,
      stateDirectories: agentRequirements.stateDirectories,
    },
    {
      executables: setup.requirements.executables ?? [],
      stateDirectories: setup.requirements.stateDirectories ?? [],
    },
  );
  const environmentSpecification = mergeEnvironmentSpecifications([
    { scope: 'agent', specification: agentRequirements.environment },
    {
      scope: 'setup',
      specification: {
        ...(setup.requirements.variables === undefined
          ? {}
          : { variables: setup.requirements.variables }),
        ...(setup.requirements.credentials?.setup === undefined
          ? {}
          : { credentials: setup.requirements.credentials.setup }),
      },
    },
    {
      scope: 'agent',
      specification: {
        ...(setup.requirements.credentials?.agent === undefined
          ? {}
          : { credentials: setup.requirements.credentials.agent }),
      },
    },
  ]);
  const completionBindings = completionBindingsForPlan(plan, composition);
  const mcpRelays = [
    ...new Set(
      plan.setup.flatMap((step) =>
        step.uses === 'forge/plugin'
          ? (pluginDefinitionForAgent(
              (step as PluginSetupStepV1).with.plugin,
              plan.agent.adapter,
            )?.mcpServers ?? [])
          : [],
      ),
    ),
  ];
  if (mcpRelays.length > 0 && !composition.runtime.supportsMcpCredentialRelay)
    throw new TypeError(
      'The selected runtime does not support host MCP credential relays.',
    );
  for (const server of mcpRelays) {
    const name = PLUGIN_MCP_CREDENTIALS[server].credentialEnvironmentVariable;
    const relayToken =
      PLUGIN_MCP_CREDENTIALS[server].relayTokenEnvironmentVariable;
    if (
      Object.hasOwn(environmentSpecification.variables ?? {}, relayToken) ||
      Object.hasOwn(environmentSpecification.credentials ?? {}, relayToken)
    )
      throw new TypeError(
        'The plugin MCP relay token variable is reserved for the runtime.',
      );
    if (
      Object.hasOwn(environmentSpecification.variables ?? {}, name) ||
      Object.hasOwn(environmentSpecification.credentials ?? {}, name) ||
      Object.values(environmentSpecification.credentials ?? {}).some(
        ({ reference }) =>
          reference === PLUGIN_MCP_CREDENTIALS[server].credentialReference,
      )
    )
      throw new TypeError(
        'A plugin MCP credential cannot also enter the command environment.',
      );
  }
  const requirements = Object.freeze({
    ...baseRequirements,
    ...(mcpRelays.length === 0 ? {} : { mcpRelays: Object.freeze(mcpRelays) }),
  });
  preflightRuntime(plan, composition, requirements, environmentSpecification);
  return Object.freeze({
    agent,
    agentMetadata,
    agentEvidenceIdentity,
    setup,
    requirements,
    environmentSpecification,
    completionBindings,
  });
}

function mcpRelayEnvironment(
  requirements: RuntimeRequirements,
): ScopedEnvironmentSpecification {
  return mergeEnvironmentSpecifications([
    {
      scope: 'agent',
      specification: {
        credentials: pluginMcpCredentials(requirements.mcpRelays ?? []),
      },
    },
  ]);
}

function mcpRelayCredentials(
  requirements: RuntimeRequirements,
  environment: ResolvedEnvironment,
) {
  return (requirements.mcpRelays ?? []).map((server: PluginMcpServerId) => ({
    server,
    value:
      environment.credentials[
        PLUGIN_MCP_CREDENTIALS[server].credentialEnvironmentVariable
      ]!.value,
  }));
}

function assertExecutablePlan(plan: ResolvedRunPlanV1): void {
  try {
    assertCompatibleForgeVersion(plan.provenance.forge.version);
  } catch (error) {
    throw new ForgeExecutionError(
      'invalid_plan',
      'preflight',
      error instanceof Error
        ? error.message
        : 'Unsupported Forge producer version.',
      { cause: error },
    );
  }
  // Defensive JSON/canonicalization check before any credential or runtime use.
  serializeResolvedRunPlan(plan);
}

function preflightRuntime(
  plan: ResolvedRunPlanV1,
  composition: ForgeComposition,
  requirements: RuntimeRequirements,
  environment: ScopedEnvironmentSpecification,
): void {
  const runtime = composition.runtime;
  const selected = plan.runtime;
  const external = 'config' in selected;
  const matches = external
    ? runtime.id === selected.adapter
    : runtime.id === 'forge/docker';
  if (!matches || typeof runtime.preflight !== 'function') {
    throw new ForgeExecutionError(
      'unsupported_capability',
      'preflight',
      external
        ? 'The supplied runtime must match the planned adapter and validate its configuration.'
        : 'The supplied runtime must match the built-in Docker identity and provide pure preflight.',
    );
  }
  const result: unknown = runtime.preflight(
    Object.freeze({ plan, requirements, environment }),
  );
  if (result !== undefined) {
    // A mistakenly async validator must fail before authority is resolved,
    // without leaving its rejected promise unhandled in the host process.
    if (result instanceof Promise) void result.catch(() => undefined);
    throw new TypeError(
      'Runtime preflight must synchronously validate without returning a value.',
    );
  }
}

function selectedAgent(
  plan: ResolvedRunPlanV1,
  composition: ForgeComposition,
): AgentAdapter {
  const agent = composition.agents.get(plan.agent.adapter);
  if (!agent || agent.id !== plan.agent.adapter) {
    throw new ForgeExecutionError(
      'unsupported_capability',
      'preflight',
      `No agent adapter is registered for ${plan.agent.adapter}.`,
    );
  }
  return agent;
}

async function resolveEnvironment(
  input: ExecuteEvalInput,
  specification: ScopedEnvironmentSpecification,
  signal: AbortSignal,
  resolver = input.composition.credentialResolver,
): Promise<ResolvedEnvironment> {
  try {
    return await createEnvironmentResolver(resolver).resolve(specification, {
      runId: input.runId,
      purpose: 'forge-eval',
      signal,
    });
  } catch (error) {
    throw executionError(
      'credential_failed',
      'preflight',
      'Forge could not resolve the credentials required by this run.',
      error,
    );
  }
}

interface ScopedEnvironmentDeclaration {
  readonly scope: CredentialScope;
  readonly specification: EnvironmentSpecification;
}

function mergeEnvironmentSpecifications(
  declarations: readonly ScopedEnvironmentDeclaration[],
): ScopedEnvironmentSpecification {
  const variables: Record<string, string> = {};
  const credentials: Record<string, CredentialEnvironmentBinding> = {};
  for (const { scope, specification } of declarations) {
    const normalized = normalizeEnvironmentSpecification(specification);
    for (const [name, value] of Object.entries(normalized.variables)) {
      if (Object.hasOwn(credentials, name)) {
        throw new TypeError(
          `Environment ${name} has conflicting plain and secret bindings.`,
        );
      }
      if (Object.hasOwn(variables, name) && variables[name] !== value) {
        throw new TypeError(`Environment ${name} has conflicting values.`);
      }
      defineRecordValue(variables, name, value);
    }
    for (const [name, binding] of Object.entries(normalized.credentials)) {
      if (Object.hasOwn(variables, name)) {
        throw new TypeError(
          `Environment ${name} has conflicting plain and secret bindings.`,
        );
      }
      if (!binding || typeof binding.reference !== 'string') {
        throw new TypeError(
          `Environment ${name} has an invalid credential reference.`,
        );
      }
      if ('scopes' in binding) {
        throw new TypeError(
          `Environment ${name} cannot assign its own credential scopes.`,
        );
      }
      const previous = Object.hasOwn(credentials, name)
        ? credentials[name]
        : undefined;
      if (previous && previous.reference !== binding.reference) {
        throw new TypeError(
          `Environment ${name} has conflicting credential references.`,
        );
      }
      defineRecordValue(
        credentials,
        name,
        Object.freeze({
          reference: credentialReference(binding.reference),
          scopes: orderedCredentialScopes(previous?.scopes ?? [], scope),
        }),
      );
    }
  }
  return normalizeScopedEnvironmentSpecification({ variables, credentials });
}

function normalizeAgentRequirements(
  requirements: AgentRuntimeRequirements,
): AgentRuntimeRequirements {
  if (
    !isPlainRecord(requirements) ||
    !hasExactKeys(requirements, [
      'executables',
      'environment',
      'stateDirectories',
    ]) ||
    !Array.isArray(requirements.executables)
  ) {
    throw new TypeError('Agent executable requirements must be an array.');
  }
  if (!Array.isArray(requirements.stateDirectories)) {
    throw new TypeError('Agent state-directory requirements must be an array.');
  }
  const seenExecutables = new Set<string>();
  const executables = requirements.executables.map((executable) => {
    if (
      typeof executable !== 'string' ||
      executable.length === 0 ||
      executable.length > 1_024 ||
      executable.includes('\0')
    ) {
      throw new TypeError(
        'Agent executable requirements must be bounded non-empty strings.',
      );
    }
    if (seenExecutables.has(executable)) {
      throw new TypeError(
        `Duplicate agent executable requirement: ${executable}`,
      );
    }
    seenExecutables.add(executable);
    return executable;
  });
  return Object.freeze({
    executables: Object.freeze(executables.sort(compareCodeUnits)),
    environment: normalizeEnvironmentSpecification(requirements.environment),
    stateDirectories: normalizeRuntimeStateDirectories(
      requirements.stateDirectories,
      'Agent',
    ),
  });
}

function mergeRuntimeRequirements(
  ...requirements: readonly RuntimeRequirements[]
): RuntimeRequirements {
  const executables = new Set<string>();
  const stateDirectories = new Map<string, RuntimeStateDirectoryRequirement>();
  const statePaths = new Map<string, string>();
  for (const requirement of requirements) {
    for (const executable of requirement.executables)
      executables.add(executable);
    for (const state of normalizeRuntimeStateDirectories(
      requirement.stateDirectories,
      'Runtime',
    )) {
      const previous = stateDirectories.get(state.id);
      if (
        previous !== undefined &&
        (previous.containerPath !== state.containerPath ||
          (previous.sealAfterSetup ?? false) !==
            (state.sealAfterSetup ?? false))
      ) {
        throw new TypeError(
          `Runtime state directory ${state.id} has conflicting requirements.`,
        );
      }
      for (const [existingPath, existingId] of statePaths) {
        if (
          existingId !== state.id &&
          pathsOverlap(existingPath, state.containerPath)
        ) {
          throw new TypeError(
            'Runtime state directory requirements may not overlap.',
          );
        }
      }
      if (previous === undefined) {
        stateDirectories.set(state.id, state);
        statePaths.set(state.containerPath, state.id);
      }
    }
  }
  return Object.freeze({
    executables: Object.freeze([...executables].sort(compareCodeUnits)),
    stateDirectories: Object.freeze(
      [...stateDirectories.values()].sort((left, right) =>
        compareCodeUnits(left.id, right.id),
      ),
    ),
  });
}

function normalizeRuntimeStateDirectories(
  input: readonly RuntimeStateDirectoryRequirement[],
  owner: string,
): readonly RuntimeStateDirectoryRequirement[] {
  if (!Array.isArray(input)) {
    throw new TypeError(
      `${owner} state-directory requirements must be an array.`,
    );
  }
  const ids = new Set<string>();
  const paths: string[] = [];
  const normalized = input.map((requirement) => {
    if (
      !isPlainRecord(requirement) ||
      !hasOnlyKeys(requirement, ['id', 'containerPath', 'sealAfterSetup']) ||
      !Object.hasOwn(requirement, 'id') ||
      !Object.hasOwn(requirement, 'containerPath') ||
      typeof requirement.id !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(requirement.id) ||
      typeof requirement.containerPath !== 'string' ||
      !requirement.containerPath.startsWith('/') ||
      requirement.containerPath.includes('\0') ||
      path.posix.normalize(requirement.containerPath) !==
        requirement.containerPath ||
      (Object.hasOwn(requirement, 'sealAfterSetup') &&
        typeof requirement.sealAfterSetup !== 'boolean') ||
      ids.has(requirement.id) ||
      paths.some((existing) =>
        pathsOverlap(existing, requirement.containerPath as string),
      )
    ) {
      throw new TypeError(
        `${owner} returned an invalid state-directory requirement.`,
      );
    }
    const id = requirement.id as string;
    const containerPath = requirement.containerPath as string;
    const sealAfterSetup = requirement.sealAfterSetup as boolean | undefined;
    ids.add(id);
    paths.push(containerPath);
    return Object.freeze({
      id,
      containerPath,
      ...(sealAfterSetup === undefined ? {} : { sealAfterSetup }),
    });
  });
  return Object.freeze(normalized);
}

function pathsOverlap(left: string, right: string): boolean {
  return (
    left === right ||
    left.startsWith(`${right}/`) ||
    right.startsWith(`${left}/`)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Reflect.ownKeys(value);
  const allowed = new Set(expected);
  return (
    keys.length === expected.length &&
    keys.every((key) => typeof key === 'string' && allowed.has(key))
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const allowed = new Set(expected);
  return Reflect.ownKeys(value).every(
    (key) => typeof key === 'string' && allowed.has(key),
  );
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function orderedCredentialScopes(
  existing: readonly CredentialScope[],
  added: CredentialScope,
): readonly CredentialScope[] {
  const selected = new Set<CredentialScope>([...existing, added]);
  return Object.freeze(
    (['setup', 'agent'] as const).filter((scope) => selected.has(scope)),
  );
}

function defineRecordValue<T>(
  record: Record<string, T>,
  name: string,
  value: T,
): void {
  Object.defineProperty(record, name, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

function projectAgentPrepareRuntime(
  runtime: PreparedRuntime,
): AgentPrepareRuntime {
  return Object.freeze({
    runtimeId: runtime.runtimeId,
    workspace: projectMutableWorkspace(runtime.workspace),
    paths: Object.freeze({ ...runtime.paths }),
    stateDirectories: projectWorkspaceMap(
      runtime.stateDirectories,
      projectMutableWorkspace,
    ),
    commands: Object.freeze({
      uncredentialed: projectCommandRunner(runtime.commands.uncredentialed),
    }),
  });
}

function projectAgentSessionRuntime(
  runtime: PreparedRuntime,
): AgentSessionRuntime {
  return Object.freeze({
    runtimeId: runtime.runtimeId,
    workspace: projectMutableWorkspace(runtime.workspace),
    paths: Object.freeze({ ...runtime.paths }),
    stateDirectories: projectWorkspaceMap(
      runtime.stateDirectories,
      projectMutableWorkspace,
    ),
    commands: Object.freeze({
      agent: projectCommandRunner(runtime.commands.agent),
    }),
  });
}

function projectAgentEvidenceRuntime(
  runtime: SealedRuntime,
): AgentEvidenceRuntime {
  return Object.freeze({
    runtimeId: runtime.runtimeId,
    workspace: projectReadonlyWorkspace(runtime.workspace),
    paths: Object.freeze({ ...runtime.paths }),
    stateDirectories: projectWorkspaceMap(
      runtime.stateDirectories,
      projectReadonlyWorkspace,
    ),
    metadata: Object.freeze({ ...runtime.metadata }),
  });
}

function projectCommandRunner(runner: CommandRunner): CommandRunner {
  return Object.freeze({
    run: (argv: readonly string[], options?: CommandOptions) =>
      runner.run(argv, options),
  });
}

function projectReadonlyWorkspace(
  workspace: ReadonlyWorkspace,
): ReadonlyWorkspace {
  return Object.freeze({
    inspect: (relativePath: string) => workspace.inspect(relativePath),
    readFile: (relativePath: string, options?: { maxBytes?: number }) =>
      workspace.readFile(relativePath, options),
    listFiles: (options?: WorkspaceListOptions) => workspace.listFiles(options),
  });
}

function projectMutableWorkspace(
  workspace: MutableWorkspace,
): MutableWorkspace {
  const readonly = projectReadonlyWorkspace(workspace);
  return Object.freeze({
    inspect: readonly.inspect,
    readFile: readonly.readFile,
    listFiles: readonly.listFiles,
    writeFile: (
      relativePath: string,
      body: Uint8Array,
      options?: WorkspaceWriteOptions,
    ) => workspace.writeFile(relativePath, body, options),
  });
}

function projectWorkspaceMap<InputWorkspace, OutputWorkspace>(
  workspaces: ReadonlyMap<string, InputWorkspace>,
  project: (workspace: InputWorkspace) => OutputWorkspace,
): ReadonlyMap<string, OutputWorkspace> {
  return Object.freeze(
    new ReadonlyMapSnapshot(
      [...workspaces].map(
        ([id, workspace]) => [id, project(workspace)] as const,
      ),
    ),
  );
}

class ReadonlyMapSnapshot<Key, Value> implements ReadonlyMap<Key, Value> {
  readonly #values: ReadonlyMap<Key, Value>;

  constructor(entries: Iterable<readonly [Key, Value]>) {
    this.#values = new Map(entries);
  }

  get size(): number {
    return this.#values.size;
  }

  get(key: Key): Value | undefined {
    return this.#values.get(key);
  }

  has(key: Key): boolean {
    return this.#values.has(key);
  }

  forEach(
    callback: (value: Value, key: Key, map: ReadonlyMap<Key, Value>) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.#values) {
      callback.call(thisArg, value, key, this);
    }
  }

  entries() {
    return this.#values.entries();
  }

  keys() {
    return this.#values.keys();
  }

  values() {
    return this.#values.values();
  }

  [Symbol.iterator]() {
    return this.#values[Symbol.iterator]();
  }
}

function redactNormalizedTrajectory(
  evidence: NormalizedTrajectory,
  secrets: readonly string[],
): { evidence: NormalizedTrajectory; replacements: number } {
  const redacted = redactSecrets(evidence, secrets);
  return {
    replacements: redacted.replacements,
    evidence: parseNormalizedTrajectory(redacted.value),
  };
}

function rolePlayerErrorEvidence(
  plan: ResolvedRunPlanV1,
  agent: AgentAdapter,
  identity: AgentEvidenceIdentity,
): NormalizedTrajectory {
  return createNormalizedTrajectory({
    trajectory: {
      schema_version: ATIF_SCHEMA_VERSION,
      agent: {
        name: identity.name,
        version: identity.version,
        model_name: plan.agent.model,
      },
      steps: [
        {
          step_id: 1,
          source: 'system',
          message:
            'The role player failed before any coding-agent turn completed.',
        },
      ],
    },
    provenance: {
      source: {
        kind: 'role_player_error',
        format: 'forge-system-event',
      },
      adapter: { id: agent.id, version: agent.version },
    },
    completeness: 'fallback',
    warnings: [
      {
        code: 'fallback_used',
        message:
          'Canonical ATIF contains only a system event because the role player failed before the agent was invoked.',
      },
    ],
  });
}

function redactJudgeWorkspaceEvidence(
  evidence: JudgeWorkspaceEvidenceV1,
  secrets: readonly string[],
): JudgeWorkspaceEvidenceV1 {
  return boundJudgeWorkspaceEvidence(redactSecrets(evidence, secrets).value);
}

function buildInteractionArtifact(
  plan: ResolvedRunPlanV1,
  interaction: ExecutedInteraction,
): InteractionArtifactV1 {
  const turns = interaction.turns.map((turn) => ({
    turn: turn.turn,
    user: turn.user,
    assistant: turn.assistant,
    tool_calls: turn.toolCalls.map((call) => ({
      ...(call.id === undefined ? {} : { id: call.id }),
      name: call.name,
      ...(call.result === undefined ? {} : { result: { ...call.result } }),
      ...(call.input === undefined ? {} : { input: jsonValue(call.input) }),
    })),
  }));
  const rolePlayer =
    interaction.avaAudit === undefined || plan.role_player === undefined
      ? {}
      : {
          role_player: {
            model: { ...plan.role_player },
            needs:
              interaction.avaAudit.needs?.map((need) => ({ ...need })) ?? null,
            decisions: interaction.avaAudit.decisions.map(avaDecisionRecord),
          },
        };
  return {
    mode: plan.interaction.mode,
    stop_reason: interaction.stopReason,
    turns,
    ...rolePlayer,
    failure: interaction.failure,
  };
}

function avaDecisionRecord(
  decision: AvaConversationAudit['decisions'][number],
): AvaDecisionV1 {
  return {
    sequence: decision.sequence,
    after_agent_turn: decision.afterAgentTurn,
    message: decision.message,
    stop: decision.stop,
    remaining_need_ids: decision.remainingNeedIds,
    focus_need_id: decision.focusNeedId,
    coding_agent_invoked: decision.codingAgentInvoked,
    source: decision.source,
    ...(decision.error === undefined
      ? {}
      : { error: rolePlayerErrorRecord(decision.error) }),
  };
}

function redactInteractionArtifact(
  artifact: InteractionArtifactV1,
  secrets: readonly string[],
): InteractionArtifactV1 {
  const redacted = redactSecrets(artifact, secrets).value;
  const bounded = {
    ...redacted,
    turns: redacted.turns.map((turn) => ({
      ...turn,
      tool_calls: turn.tool_calls.map((call) => ({
        ...call,
        ...(call.result === undefined
          ? {}
          : { result: boundToolResult(call.result) }),
      })),
    })),
  };
  return parseInteractionArtifact(bounded, {
    forgeVersion: FORGE_VERSION,
  });
}

function jsonValue(value: unknown): JsonValue {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined
      ? null
      : (JSON.parse(serialized) as JsonValue);
  } catch {
    return null;
  }
}

function rolePlayerWarnings(failure: RolePlayerErrorV1 | null): RunWarningV1[] {
  return failure === null
    ? []
    : [{ code: 'role_player_error', message: failure.explanation }];
}

function assertEvidenceMatchesRun(
  evidence: NormalizedTrajectory,
  agent: AgentAdapter,
  sessionId: string | null,
): void {
  if (
    evidence.provenance.adapter.id !== agent.id ||
    evidence.provenance.adapter.version !== agent.version
  ) {
    throw new TypeError(
      'Evidence provenance does not match the selected agent adapter.',
    );
  }
  const sourceSessionId =
    'sessionId' in evidence.provenance.source
      ? evidence.provenance.source.sessionId
      : undefined;
  if (sessionId !== null && sourceSessionId === undefined) {
    throw new TypeError(
      'Evidence provenance does not identify the selected session.',
    );
  }
  if (sourceSessionId !== undefined && sourceSessionId !== sessionId) {
    throw new TypeError(
      'Evidence provenance does not match the selected session.',
    );
  }
  if (
    evidence.trajectory.session_id != null &&
    evidence.trajectory.session_id !== sessionId
  ) {
    throw new TypeError('ATIF trajectory does not match the selected session.');
  }
}

function buildNativeArtifact(
  captured: AgentNativeArtifact | undefined,
  collected: AgentNativeEvidenceResult,
  agent: AgentAdapter,
  sessionId: string,
): RunArtifact | undefined {
  if (captured === undefined) return undefined;
  if (
    captured === null ||
    typeof captured !== 'object' ||
    !(captured.body instanceof Uint8Array) ||
    captured.body.byteLength > MAX_NATIVE_ARTIFACT_BYTES ||
    captured.sessionId !== sessionId ||
    !SAFE_NATIVE_FORMAT.test(captured.format) ||
    !SAFE_NATIVE_MEDIA_TYPE.test(captured.mediaType) ||
    !SAFE_NATIVE_EXTENSION.test(captured.extension) ||
    !isSafeSimpleIdentifier(agent.id)
  ) {
    throw new TypeError('Agent returned an invalid native artifact.');
  }
  if (
    collected.kind === 'available' &&
    (collected.source.sessionId !== captured.sessionId ||
      collected.source.format !== captured.format)
  ) {
    throw new TypeError(
      'Agent native artifact does not match its normalized evidence source.',
    );
  }
  return {
    path: `native/${agent.id}/session.${captured.extension}`,
    body: Uint8Array.from(captured.body),
    mediaType: captured.mediaType,
    sensitivity: 'restricted',
  };
}

function buildCoreArtifacts(
  plan: ResolvedRunPlanV1,
  setup: SetupArtifactV1,
  trajectoryJson: string,
  interaction: InteractionArtifactV1,
  workspaceEvidence: WorkspaceEvidenceV1,
  judgeEvidence: JudgeEvidenceV1 | undefined,
): RunArtifact[] {
  const setupJson = serializeCanonicalJson(setup);
  return [
    jsonArtifact('plan.json', serializeResolvedRunPlan(plan)),
    jsonArtifact('setup.json', setupJson),
    jsonArtifact('trajectory.json', trajectoryJson),
    jsonArtifact('interaction.json', serializeCanonicalJson(interaction)),
    ...(hasDeterministicWorkspaceChecks(plan.evaluation.checks)
      ? [
          jsonArtifact(
            'workspace-evidence.json',
            serializeCanonicalJson(workspaceEvidence),
          ),
        ]
      : []),
    ...(judgeEvidence === undefined
      ? []
      : [
          jsonArtifact(
            'judge-evidence.json',
            serializeCanonicalJson(judgeEvidence),
          ),
        ]),
  ];
}

function buildSetupArtifact(
  plan: ResolvedRunPlanV1,
  applied: AppliedSetup,
): SetupArtifactV1 {
  if (
    applied.steps.length !== plan.setup.length ||
    applied.steps.some(
      (step, index) =>
        step.index !== index || step.uses !== plan.setup[index]?.uses,
    )
  ) {
    throw new TypeError('Applied setup does not match the resolved run plan.');
  }
  const artifact = parseSetupArtifact(
    {
      steps: applied.steps.map((step) => ({
        index: step.index,
        uses: step.uses,
        ...(step.resolution === undefined
          ? {}
          : { resolution: step.resolution }),
      })),
    },
    { forgeVersion: FORGE_VERSION },
  );
  if (
    Buffer.byteLength(serializeCanonicalJson(artifact), 'utf8') >
    MAX_SETUP_ARTIFACT_BYTES
  ) {
    throw new TypeError('Canonical setup artifact exceeds its byte limit.');
  }
  return artifact;
}

async function buildSupplementalArtifacts(
  input: ExecuteEvalInput,
  result: RunResultV1,
  secrets: readonly string[],
  signal: AbortSignal,
): Promise<RunArtifact[]> {
  const artifacts: RunArtifact[] = [];
  const resultJson = serializeCanonicalJson(result);
  for (const contributor of input.composition.contributors ?? []) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(contributor.id)) {
      throw new TypeError('Artifact contributor IDs must be safe identifiers.');
    }
    signal.throwIfAborted();
    const contributed = await abortable(
      contributor.contribute({
        runId: input.runId,
        result: JSON.parse(resultJson) as Readonly<Record<string, unknown>>,
        signal,
      }),
      signal,
    );
    for (const artifact of contributed) {
      const { path: artifactPath, body, mediaType, sensitivity } = artifact;
      if (!(body instanceof Uint8Array)) {
        throw new TypeError('Contributed artifacts require bytes.');
      }
      const snapshot: RunArtifact = {
        path: artifactPath,
        body: Uint8Array.from(body),
        mediaType,
        ...(sensitivity === undefined ? {} : { sensitivity }),
      };
      if (!snapshot.path.startsWith(`extensions/${contributor.id}/`)) {
        throw new TypeError(
          `Contributor ${contributor.id} wrote outside its namespace.`,
        );
      }
      assertNoSecrets(snapshot.body, secrets, snapshot.path);
      artifacts.push(snapshot);
    }
  }
  const paths = new Set<string>();
  for (const artifact of artifacts) {
    if (paths.has(artifact.path))
      throw new TypeError(`Duplicate supplemental artifact: ${artifact.path}`);
    paths.add(artifact.path);
  }
  return artifacts;
}

function buildResult(input: {
  input: ExecuteEvalInput;
  agent: AgentAdapter;
  agentMetadata: AgentAdapterMetadata | undefined;
  runtime: SealedRuntime;
  interaction: ExecutedInteraction;
  setupArtifact: SetupArtifactV1;
  webSearch?: Extract<
    RunResultV1['web_search'],
    { provider: 'forge/web-search' }
  >;
  completionCalls: readonly CompletionCallSummaryV1[];
  completionCallTotals: CompletionCallTotalsV1;
  evidence: NormalizedTrajectory;
  redactionCount: number;
  evaluation: EvaluationResultV1;
  coreDescriptors: ArtifactDescriptorV1[];
  supplementalDescriptors: ArtifactDescriptorV1[];
  warnings: RunWarningV1[];
  startedAt: Date;
  completedAt: Date;
}): RunResultV1 {
  const router = input.interaction.openRouterSearch;
  const webSearch =
    input.webSearch === undefined
      ? router
      : {
          ...input.webSearch,
          ...(router === undefined ? {} : { openrouter: router }),
        };
  return {
    ...(webSearch === undefined ? {} : { web_search: webSearch }),
    run_id: input.input.runId,
    selection: input.input.plan.selection,
    forge: {
      ...FORGE_BUILD_IDENTITY,
      ...(input.input.plan.provenance.forge.action_bundles === undefined
        ? {}
        : {
            action_bundles:
              input.input.plan.provenance.forge.action_bundles.map(
                (bundle) => ({ ...bundle }),
              ),
          }),
    },
    runtime: {
      adapter: input.input.composition.runtime.id,
      runtime_id: input.runtime.runtimeId,
      platform: input.input.plan.runtime.platform,
      metadata: input.runtime.metadata,
    },
    agent: {
      adapter: input.agent.id,
      adapter_version: input.agent.version,
      ...(input.agentMetadata === undefined
        ? {}
        : { metadata: input.agentMetadata }),
      provider: input.input.plan.agent.provider,
      model: input.input.plan.agent.model,
      session_id: input.interaction.sessionId,
      cost_usd: input.interaction.totalCostUsd,
      estimated_cost_usd: estimateAgentCost(
        input.interaction.usage,
        Object.hasOwn(agentPrices, input.input.plan.agent.model)
          ? agentPrices[input.input.plan.agent.model]
          : undefined,
      ),
      pricing_version: agentPricingVersion,
      ...(input.interaction.usage === undefined
        ? {}
        : { usage: input.interaction.usage }),
    },
    plugin_installations: input.setupArtifact.steps.flatMap((step) =>
      step.uses === 'forge/plugin'
        ? [parseAgentPluginInstallationReceipt(step.resolution)]
        : [],
    ),
    completion_calls: input.completionCalls.map((call) => ({ ...call })),
    completion_call_totals: input.completionCallTotals,
    interaction: {
      mode: input.input.plan.interaction.mode,
      turn_count: input.interaction.turns.length,
    },
    failure: input.interaction.failure,
    evidence: {
      format: 'atif',
      schema_version: ATIF_SCHEMA_VERSION,
      provenance: resultEvidenceProvenance(input.evidence.provenance),
      completeness: input.evidence.completeness,
      warnings: input.evidence.warnings,
      redaction_count: input.redactionCount,
    },
    evaluation: input.evaluation,
    started_at: input.startedAt.toISOString(),
    completed_at: input.completedAt.toISOString(),
    duration_ms: Math.max(
      0,
      input.completedAt.getTime() - input.startedAt.getTime(),
    ),
    stop_reason: input.interaction.stopReason,
    artifacts: input.coreDescriptors,
    supplemental_artifacts: input.supplementalDescriptors,
    warnings: input.warnings,
  };
}

function resultEvidenceProvenance(
  provenance: AtifNormalizationProvenance,
): AtifEvidenceProvenanceV1 {
  const session =
    'sessionId' in provenance.source &&
    provenance.source.sessionId !== undefined
      ? { session_id: provenance.source.sessionId }
      : {};
  const source =
    provenance.source.kind === 'native_log'
      ? {
          kind: provenance.source.kind,
          format: provenance.source.format,
          ...session,
        }
      : provenance.source.kind === 'atif'
        ? {
            kind: provenance.source.kind,
            format: provenance.source.format,
            schema_version: provenance.source.schemaVersion,
            ...session,
          }
        : provenance.source.kind === 'driver_fallback'
          ? {
              kind: provenance.source.kind,
              format: provenance.source.format,
              ...session,
            }
          : {
              kind: provenance.source.kind,
              format: provenance.source.format,
            };
  return {
    source,
    adapter: { ...provenance.adapter },
  };
}

function jsonArtifact(path: string, body: string): RunArtifact {
  return {
    path,
    body: Buffer.from(body, 'utf8'),
    mediaType: 'application/json',
  };
}

function describeArtifact(artifact: RunArtifact): ArtifactDescriptorV1 {
  return {
    path: artifact.path,
    media_type: artifact.mediaType,
    size_bytes: artifact.body.byteLength,
    sha256: sha256Digest(artifact.body),
    ...(artifact.sensitivity === undefined
      ? {}
      : { sensitivity: artifact.sensitivity }),
  };
}

/**
 * The projected transcript and recorded workspace evidence are exact
 * substrings of the final judge prompt. CompletionRuntime still performs
 * defensive redaction, so fail closed if that final pass would rewrite any
 * prompt bytes after those evidence values were constructed. This also
 * catches secret-shaped strings formed only at JSON or prompt-template
 * boundaries.
 */
function assertJudgePromptWillRemainUnchanged(
  request: Pick<CriterionCompletionRequest, 'systemPrompt' | 'messages'>,
  secrets: readonly string[],
): void {
  const projected = redactSecrets(
    { systemPrompt: request.systemPrompt, messages: request.messages },
    secrets,
  );
  if (projected.replacements !== 0) {
    throw new TypeError(
      'Judge prompt cannot be sent without changing its audited evidence.',
    );
  }
}

function credentialValues(environment: ResolvedEnvironment): string[] {
  return Object.values(environment.credentials).map(({ value }) => value);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function assertRunId(runId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
    throw new ForgeExecutionError(
      'invalid_plan',
      'preflight',
      'runId is not a safe identifier.',
    );
  }
}

function mapExecutionError(
  error: unknown,
  phase: RunPhase,
  secrets: readonly string[] | undefined,
): ForgeExecutionError {
  if (error instanceof ForgeExecutionError) {
    return new ForgeExecutionError(error.code, error.phase, error.message, {
      cause: error.cause,
      diagnostic: {
        reason: error.diagnostic?.reason ?? 'failure',
        message: boundedErrorMessage(
          new Error(error.diagnostic?.message ?? error.message),
          'Forge execution failed.',
          secrets ?? [],
        ),
      },
    });
  }
  const code =
    phase === 'preflight'
      ? 'invalid_plan'
      : phase === 'runtime_prepare' ||
          phase === 'quiesce' ||
          phase === 'runtime_dispose'
        ? 'runtime_failed'
        : phase === 'setup'
          ? 'setup_failed'
          : phase === 'interaction'
            ? 'agent_failed'
            : phase === 'evidence'
              ? 'evidence_failed'
              : phase === 'evaluation'
                ? 'evaluation_failed'
                : 'artifact_failed';
  const message = `Forge failed during ${phase}.`;
  return new ForgeExecutionError(code, phase, message, {
    cause: error,
    diagnostic: {
      reason: 'failure',
      message:
        secrets === undefined
          ? message
          : boundedErrorMessage(error, message, secrets),
    },
  });
}

/** Optional accounting must never change execution or evaluation outcomes. */
function searchResultObservation(
  search: PreparedWebSearch,
): Extract<RunResultV1['web_search'], { provider: 'forge/web-search' }> {
  let usage: WebSearchUsageV1;
  try {
    usage = search.service.usage();
  } catch {
    usage = {
      usage_complete: false,
      tool_calls: null,
      search_count: null,
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      cached_input_tokens: null,
      reasoning_tokens: null,
    };
  }
  return { provider: 'forge/web-search', native_search: 'disabled', usage };
}
