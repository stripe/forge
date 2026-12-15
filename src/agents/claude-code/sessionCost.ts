import { hasExactKeys, plainRecord } from './recordShape.ts';
import type { SessionRecord } from './sessionRecord.ts';

export interface ClaudeSessionCost {
  readonly totalCostUsd: number;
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

/**
 * The session's cost so far, read from a Claude Code `cost-state` record in a shape Claude Code is known to write.
 *
 * @returns Undefined for any other shape, including an unknown or missing key at either level.
 */
export const sessionCost = (
  record: SessionRecord,
): ClaudeSessionCost | undefined => {
  const costState = plainRecord(record);
  if (costState === undefined || !hasKnownShape(costState)) return undefined;
  return {
    totalCostUsd: costState.totalCostUSD as number,
    hasUnknownModelCost: costState.hasUnknownModelCost as boolean,
  };
};

const hasKnownShape = (costState: Record<string, unknown>): boolean => {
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
