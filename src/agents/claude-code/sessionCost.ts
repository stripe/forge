import { hasExactKeys, plainRecord } from './recordShape.ts';
import type { SessionRecord } from './sessionRecord.ts';

export interface PricedSessionCost {
  readonly totalCostUsd: number;
}

export interface OmittedSessionCost {
  readonly omittedBecause: string;
}

export type ClaudeSessionCost = PricedSessionCost | OmittedSessionCost;

interface KnownCostState {
  readonly totalCostUSD: number;
  readonly hasUnknownModelCost: boolean;
}

const COST_STATE_TOTALS = [
  'totalCostUSD',
  'totalAPIDuration',
  'totalAPIDurationWithoutRetries',
  'totalToolDuration',
  'totalLinesAdded',
  'totalLinesRemoved',
  'totalDuration',
  'startTime',
];
const COST_STATE_KEYS = [
  'type',
  'sessionId',
  'modelUsage',
  'hasUnknownModelCost',
  ...COST_STATE_TOTALS,
];
const MODEL_USAGE_KEYS = [
  'inputTokens',
  'outputTokens',
  'thinkingTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'webSearchRequests',
  'costUSD',
];
// Claude Code 2.1.345 and 2.1.347 split the cache-write count by lifetime; 2.1.273 doesn't.
const MODEL_USAGE_KEYS_WITH_CACHE_LIFETIMES = [
  ...MODEL_USAGE_KEYS,
  'cacheCreationEphemeral5mInputTokens',
  'cacheCreationEphemeral1hInputTokens',
];

const UNKNOWN_SHAPE_MESSAGE =
  'Claude Code wrote a cost-state record in an unknown shape; the session cost was omitted.';
const UNPRICED_MESSAGE =
  'Claude Code could not price every model call; the session cost was omitted.';

/**
 * The session's cost so far from a Claude Code `cost-state` record, or why it can't be reported.
 *
 * @returns The total only for a fully priced record in a shape Claude Code is known to write; any other shape, including an unknown or missing key at either level, is omitted.
 */
export const sessionCost = (record: SessionRecord): ClaudeSessionCost => {
  const costState = plainRecord(record);
  if (costState === undefined || !isKnownCostState(costState)) {
    return { omittedBecause: UNKNOWN_SHAPE_MESSAGE };
  }
  if (costState.hasUnknownModelCost) {
    return { omittedBecause: UNPRICED_MESSAGE };
  }
  return { totalCostUsd: costState.totalCostUSD };
};

const isKnownCostState = (
  costState: Record<string, unknown>,
): costState is Record<string, unknown> & KnownCostState => {
  const modelUsage = plainRecord(costState.modelUsage);
  return (
    modelUsage !== undefined &&
    hasExactKeys(costState, COST_STATE_KEYS) &&
    typeof costState.sessionId === 'string' &&
    typeof costState.hasUnknownModelCost === 'boolean' &&
    COST_STATE_TOTALS.every((key) => isNonnegativeNumber(costState[key])) &&
    Object.values(modelUsage).every(isModelUsage)
  );
};

const isModelUsage = (value: unknown): boolean => {
  const usage = plainRecord(value);
  return (
    usage !== undefined &&
    (hasExactKeys(usage, MODEL_USAGE_KEYS) ||
      hasExactKeys(usage, MODEL_USAGE_KEYS_WITH_CACHE_LIFETIMES)) &&
    Object.values(usage).every(isNonnegativeNumber)
  );
};

const isNonnegativeNumber = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
