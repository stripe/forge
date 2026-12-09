import { z } from 'zod';

const counter = z.number().int().nonnegative().safe().nullable();
export const OpenRouterSearchUsageSchema = z
  .object({
    usage_complete: z.boolean(),
    requests: counter,
    citations: counter,
  })
  .strict()
  .refine(
    (usage) =>
      !usage.usage_complete ||
      (usage.requests !== null && usage.citations !== null),
  );

export const OpenRouterSearchResponseSchema = z
  .object({
    response: z.number().int().positive().max(2_000),
    usage: OpenRouterSearchUsageSchema,
  })
  .strict();

export type OpenRouterSearchResponse = z.infer<
  typeof OpenRouterSearchResponseSchema
>;

export const OpenRouterSearchResultSchema = z
  .object({
    provider: z.literal('openrouter'),
    engine: z.enum(['native', 'exa']),
    usage: OpenRouterSearchUsageSchema,
    responses: z
      .array(
        OpenRouterSearchResponseSchema.extend({
          turn: z.number().int().positive().safe(),
        }),
      )
      .max(2_000),
  })
  .strict();

export type OpenRouterSearchResult = z.infer<
  typeof OpenRouterSearchResultSchema
>;

/** Keep confirmed partial totals, as with the host search bridge. */
export function summarizeOpenRouterSearch(
  engine: 'native' | 'exa',
  turns: readonly (readonly OpenRouterSearchResponse[] | undefined)[],
): OpenRouterSearchResult {
  const responses = turns.flatMap((items, index) =>
    (items ?? []).map((item) => ({ ...item, turn: index + 1 })),
  );
  const usage = {
    usage_complete:
      turns.every((items) => items !== undefined && items.length > 0) &&
      responses.every((item) => item.usage.usage_complete) &&
      responses.length <= 2_000,
    requests: null as number | null,
    citations: null as number | null,
  };
  for (const key of ['requests', 'citations'] as const) {
    const known = responses.flatMap((item) =>
      item.usage[key] === null ? [] : [item.usage[key]],
    );
    const sum = known.reduce((a, b) => a + b, 0);
    if (known.length > 0 && Number.isSafeInteger(sum)) usage[key] = sum;
    else usage.usage_complete = false;
  }
  return {
    provider: 'openrouter',
    engine,
    usage,
    responses: responses.slice(0, 2_000),
  };
}
