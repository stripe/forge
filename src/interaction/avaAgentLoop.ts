import type { CompletionAttemptContext } from '../completionRetry.ts';
import type { CompletionResponse } from '../contracts/completion.ts';
import type { AvaTurn } from './ava.ts';
import type { InteractionCompletionRequest } from './completion.ts';

export interface AvaTool {
  readonly name: string;
  /** The tool validates its input before acting. */
  execute(input: unknown, signal: AbortSignal): Promise<string>;
}

export interface AvaToolCall {
  readonly toolCall: { readonly name: string; readonly input: unknown };
}

export interface AvaObservation {
  readonly name: string;
  readonly result: string;
}

/** Private observations are separate from the request sent to a provider. */
export type AvaStepInvoker = (
  request: InteractionCompletionRequest,
  attempt: CompletionAttemptContext,
  observations: readonly AvaObservation[],
) => Promise<CompletionResponse | AvaToolCall>;

export const MAX_AVA_ACTIONS_PER_TURN = 6;
const MAX_OBSERVATION_CODE_UNITS = 16 * 1024;

/** Retry individual decisions, never the actions that preceded them. */
export async function runAvaAgentLoop(
  tools: readonly AvaTool[],
  signal: AbortSignal,
  decide: (
    observations: readonly AvaObservation[],
  ) => Promise<AvaTurn | AvaToolCall>,
): Promise<AvaTurn> {
  let observations: readonly AvaObservation[] = Object.freeze([]);
  for (;;) {
    signal.throwIfAborted();
    const step = await decide(observations);
    if (!('toolCall' in step)) return step;

    signal.throwIfAborted();
    if (observations.length >= MAX_AVA_ACTIONS_PER_TURN) {
      throw new Error('Ava exceeded the action limit for this turn.');
    }
    const { name, input } = step.toolCall;
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error('Ava requested an unavailable tool.');
    const result = await tool.execute(input, signal);
    if (result.length > MAX_OBSERVATION_CODE_UNITS) {
      throw new Error('Ava tool observation exceeded its size limit.');
    }
    observations = Object.freeze([
      ...observations,
      Object.freeze({ name, result }),
    ]);
  }
}
