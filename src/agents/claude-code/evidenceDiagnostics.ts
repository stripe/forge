import { AtifValidationError } from '../../atif/index.ts';
import { ATIF_FIELD_NAMES } from '../../atif/schema.ts';
import {
  ClaudeSessionIncompleteError,
  ClaudeSessionInvalidError,
  ClaudeSessionLimitError,
} from './evidenceErrors.ts';

export function safeSessionFailure(error: unknown): string {
  if (error instanceof ClaudeSessionLimitError) {
    return 'Claude session evidence exceeded a safety limit.';
  }
  if (error instanceof ClaudeSessionIncompleteError && error.location) {
    if (
      error.location.kind === 'compact summary' ||
      error.location.kind === 'system/compact_boundary'
    ) {
      return `Claude compaction may replace earlier turns; complete conversation coverage cannot be established (${error.location.kind} at line ${error.location.line}).`;
    }
    return `Claude session evidence could not be normalized safely (${error.location.kind} at line ${error.location.line}).`;
  }
  if (error instanceof ClaudeSessionInvalidError) {
    const location = error.line === undefined ? '' : ` at line ${error.line}`;
    return `Claude session evidence could not be normalized safely (${error.kind}${location}).`;
  }
  if (error instanceof AtifValidationError) {
    return `Claude session evidence could not be normalized safely (ATIF validation failed at ${safeAtifPath(error.issues[0]?.path ?? [])}).`;
  }
  return 'Claude session evidence could not be normalized safely.';
}

// Tool-call arguments and extras carry native keys, so the path stops at the
// first segment that is not an ATIF field name.
function safeAtifPath(path: readonly (string | number)[]): string {
  const unsafeIndex = path.findIndex(
    (segment) => typeof segment === 'string' && !ATIF_FIELD_NAMES.has(segment),
  );
  const safe = unsafeIndex === -1 ? path : path.slice(0, unsafeIndex);
  return safe.length === 0 ? 'trajectory' : safe.join('.');
}
