import assert from 'node:assert/strict';
import { it } from 'vitest';
import {
  AtifValidationError,
  type AtifValidationPath,
} from '../../atif/index.ts';
import { safeSessionFailure } from './evidenceDiagnostics.ts';
import { ClaudeSessionInvalidError } from './evidenceErrors.ts';

function atifFailureAt(path: AtifValidationPath): string {
  return safeSessionFailure(
    new AtifValidationError([
      { code: 'schema_violation', path, message: 'private detail' },
    ]),
  );
}

it('stops an ATIF path at the first segment that is not an ATIF field name', () => {
  assert.equal(
    atifFailureAt(['steps', 1, 'tool_calls', 0, 'arguments', 'private-key']),
    'Claude session evidence could not be normalized safely (ATIF validation failed at steps.1.tool_calls.0.arguments).',
  );
  assert.equal(
    atifFailureAt(['subagent_trajectories', 0, 'steps', 2, 'step_id']),
    'Claude session evidence could not be normalized safely (ATIF validation failed at subagent_trajectories.0.steps.2.step_id).',
  );
  assert.equal(
    atifFailureAt(['private-key']),
    'Claude session evidence could not be normalized safely (ATIF validation failed at trajectory).',
  );
});

it('names the category, and the line when there is one', () => {
  assert.equal(
    safeSessionFailure(new ClaudeSessionInvalidError('', 'malformed JSONL', 3)),
    'Claude session evidence could not be normalized safely (malformed JSONL at line 3).',
  );
  assert.equal(
    safeSessionFailure(
      new ClaudeSessionInvalidError('', 'no complete conversation'),
    ),
    'Claude session evidence could not be normalized safely (no complete conversation).',
  );
  assert.equal(
    safeSessionFailure(new Error('private detail')),
    'Claude session evidence could not be normalized safely.',
  );
});
