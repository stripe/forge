import type { AgentDiagnosticsCapture } from '../diagnostics/agent.ts';
import type { AgentSelectionV1, ResolvedRunPlanV1 } from '../model/types.ts';
import type { OpenRouterSearchResponse } from '../webSearch/openRouterUsage.ts';
import type { CommandRunner } from './command.ts';
import type { EnvironmentSpecification } from './credentials.ts';
import type { RunInputProvider } from './inputs.ts';
import type { AgentAdapterMetadata } from './metadata.ts';
import type { ModelProbe } from './modelProbe.ts';
import type { AgentPluginInstaller } from './plugin.ts';
import type {
  MutableWorkspace,
  ReadonlyWorkspace,
  RuntimeLogicalPaths,
  RuntimeStateDirectoryRequirement,
} from './runtime.ts';

export interface AgentToolCall {
  readonly id?: string;
  readonly name: string;
  readonly input?: unknown;
  /** Observable text/structured output; Forge redacts then bounds it to 1,048,576 UTF-16 code units. */
  readonly result?: {
    readonly content: string;
    readonly isError?: boolean;
    /** Native result content was unavailable or partly omitted. */
    readonly truncated?: boolean;
  };
}

/** Per-invocation counters; input includes cached tokens, reasoning is part of output. */
export interface AgentTokenUsage {
  readonly input_tokens: number | null;
  readonly cached_input_tokens: number | null;
  /** Absent in older results; null when the adapter cannot report writes. */
  readonly cache_write_input_tokens?: number | null | undefined;
  /** Native Anthropic TTL breakdown, when supplied. */
  readonly cache_write_5m_input_tokens?: number | null | undefined;
  readonly cache_write_1h_input_tokens?: number | null | undefined;
  readonly output_tokens: number | null;
  readonly reasoning_tokens: number | null;
}

export interface AgentTurn {
  readonly text: string;
  readonly sessionId: string;
  readonly toolCalls: readonly AgentToolCall[];
  readonly costUsd?: number;
  readonly usage?: AgentTokenUsage;
  /** Optional content-free raw provider observations for this invocation. */
  readonly openRouterSearch?: readonly OpenRouterSearchResponse[];
}

/** Coding-agent identity recorded in ATIF independently of adapter provenance. */
export interface AgentEvidenceIdentity {
  readonly name: string;
  readonly version: string;
}

/** Exact agent-native source bytes retained independently from normalization. */
export interface AgentNativeArtifact {
  /** Agent-native format identifier, such as `claude-code-jsonl`. */
  readonly format: string;
  /** Must identify the exact root session requested by AgentEvidenceContext. */
  readonly sessionId: string;
  readonly mediaType: string;
  /** Safe extension without a leading dot, such as `jsonl`. */
  readonly extension: string;
  /**
   * Unmodified source bytes. These may contain credentials or other sensitive
   * agent-visible data and are never score-bearing or supplied to a judge.
   */
  readonly body: Uint8Array;
}

export type AgentNativeArtifactUnavailableReason =
  | 'not_started'
  | 'too_large'
  | 'timed_out'
  | 'identity_conflict'
  | 'not_supported'
  | 'read_failed';

export type AgentNativeEvidenceSource =
  | {
      readonly kind: 'native_log';
      readonly format: string;
      readonly sessionId: string;
    }
  | {
      readonly kind: 'atif';
      readonly format: 'atif';
      readonly schemaVersion: string;
      readonly sessionId: string;
    };

/** Content-free observation from the exact native session, independent of ATIF. */
export type AgentMcpToolRefusals =
  | { readonly state: 'available'; readonly count: number }
  | {
      readonly state: 'unavailable';
      readonly reason:
        | 'source_unavailable'
        | 'source_invalid'
        | 'source_incomplete';
    };

export interface AgentNativeEvidenceAvailable {
  readonly kind: 'available';
  /** Omitted when this adapter did not record MCP refusal counts. */
  readonly mcpToolRefusals?: AgentMcpToolRefusals;
  /**
   * JSON-shaped ATIF normalized by the adapter. Forge performs the
   * authoritative parse; malformed `available` data is a contract violation.
   */
  readonly trajectory: unknown;
  readonly source: AgentNativeEvidenceSource;
  /** Loss of optional native detail; completed-turn coverage is checked separately. */
  readonly warnings: readonly AgentNativeEvidenceWarning[];
}

export interface AgentNativeEvidenceWarning {
  /**
   * Omission of known optional detail only. An unknown event which could carry
   * conversation evidence must make the source unavailable as `source_incomplete`.
   */
  readonly code: 'unsupported_native_event' | 'value_omitted';
  readonly message: string;
  readonly path?: string;
}

export interface AgentNativeEvidenceUnavailable {
  readonly kind: 'unavailable';
  /** Omitted when this adapter did not record MCP refusal counts. */
  readonly mcpToolRefusals?: AgentMcpToolRefusals;
  readonly reason: {
    readonly code:
      | 'source_unavailable'
      | 'source_invalid'
      | 'source_truncated'
      | 'source_incomplete';
    readonly message: string;
  };
}

/** Native evidence candidate. The engine, never the adapter, selects fallback. */
export type AgentNativeEvidenceResult =
  | AgentNativeEvidenceAvailable
  | AgentNativeEvidenceUnavailable;

export interface AgentSession {
  send(message: string, options: { signal: AbortSignal }): Promise<AgentTurn>;
  sessionId(): string | undefined;
}

export interface AgentRuntimeRequirements {
  /** Executables which must already exist in the Forge-owned runtime image. */
  readonly executables: readonly string[];
  /** Plain values and opaque references; Forge assigns every credential agent scope. */
  readonly environment: EnvironmentSpecification;
  /** Logical state Forge must mount and expose after evidence sealing. */
  readonly stateDirectories: readonly RuntimeStateDirectoryRequirement[];
}

interface AgentMutableRuntimeBase {
  readonly runtimeId: string;
  readonly workspace: MutableWorkspace;
  readonly paths: RuntimeLogicalPaths;
  readonly stateDirectories: ReadonlyMap<string, MutableWorkspace>;
}

/** Narrow capabilities available while an adapter initializes before setup. */
export interface AgentPrepareRuntime extends AgentMutableRuntimeBase {
  readonly commands: Readonly<{
    /** Runs with explicit plain variables but no resolved credential values. */
    uncredentialed: CommandRunner;
  }>;
}

/** Narrow capabilities available while the selected agent interacts. */
export interface AgentSessionRuntime extends AgentMutableRuntimeBase {
  readonly commands: Readonly<{
    /** Runs with agent-scoped credentials, never setup-scoped credentials. */
    agent: CommandRunner;
  }>;
}

/** Sealed, read-only capabilities available to native evidence collection. */
export interface AgentEvidenceRuntime {
  readonly runtimeId: string;
  readonly workspace: ReadonlyWorkspace;
  readonly paths: RuntimeLogicalPaths;
  readonly stateDirectories: ReadonlyMap<string, ReadonlyWorkspace>;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface AgentPrepareContext {
  readonly runId: string;
  readonly plan: ResolvedRunPlanV1;
  readonly selection: AgentSelectionV1;
  readonly runtime: AgentPrepareRuntime;
  readonly inputs: RunInputProvider;
  readonly signal: AbortSignal;
}

export interface AgentSessionContext {
  readonly diagnostics?: AgentDiagnosticsCapture;
  readonly runId: string;
  readonly plan: ResolvedRunPlanV1;
  readonly selection: AgentSelectionV1;
  readonly runtime: AgentSessionRuntime;
  readonly inputs: RunInputProvider;
  readonly signal: AbortSignal;
}

export interface AgentEvidenceContext {
  readonly runId: string;
  readonly plan: ResolvedRunPlanV1;
  readonly selection: AgentSelectionV1;
  readonly runtime: AgentEvidenceRuntime;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  /** Optional diagnostic observation; must not change evidence selection. */
  readonly onNativeArtifactUnavailable?:
    | ((reason: AgentNativeArtifactUnavailableReason) => void)
    | undefined;
}

/** One coding-agent integration configured by the host composition. */
export interface AgentAdapter {
  readonly id: string;
  readonly version: string;
  /** Optional configuration distinctions snapshotted during pure preflight. */
  readonly metadata?: AgentAdapterMetadata;
  /** Optional pure override for adapters whose routing depends on the selection. */
  metadataForSelection?(selection: AgentSelectionV1): AgentAdapterMetadata;
  /** Native realization for the public `forge/plugin` action, when supported. */
  readonly pluginInstaller?: AgentPluginInstaller;
  /** Pure declaration used before credentials resolve or a runtime allocates. */
  requirements(selection: AgentSelectionV1): AgentRuntimeRequirements;
  /** Purely describe a direct model test, without starting a CLI or runtime. */
  probeModel?(selection: AgentSelectionV1): ModelProbe;
  /** Pure coding-agent identity used when Forge must construct fallback ATIF. */
  evidenceIdentity(selection: AgentSelectionV1): AgentEvidenceIdentity;
  /** Initialize adapter-owned state before authored setup executes. */
  prepare(context: AgentPrepareContext): Promise<void>;
  openSession(context: AgentSessionContext): Promise<AgentSession>;
  /**
   * Read exact session evidence only after runtime mutation has stopped.
   * Completed-run provenance must identify `context.sessionId`.
   */
  collectEvidence(
    context: AgentEvidenceContext,
  ): Promise<AgentNativeEvidenceResult>;
  /**
   * Optionally retain the exact root-session source independently from its
   * normalized evidence. Forge assigns the final artifact path and treats the
   * returned bytes as restricted and unredacted.
   */
  collectNativeArtifact?(
    context: AgentEvidenceContext,
  ): Promise<AgentNativeArtifact | undefined>;
}
