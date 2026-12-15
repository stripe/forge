import {
  ClaudeSessionIncompleteError,
  ClaudeSessionInvalidError,
} from './evidenceErrors.ts';
import { incompleteRecord } from './incompleteRecord.ts';
import { hasExactKeys, plainRecord } from './recordShape.ts';
import type { SessionRecord } from './sessionRecord.ts';

type RecordRule = (record: SessionRecord, recordIndex: number) => void;

const UNSUPPORTED_RECORD_MESSAGE =
  'A Claude session contained an unsupported conversation record.';
const SAFE_ATTACHMENT_TYPE = /^[a-z][a-z0-9_-]{0,127}$/;
const IGNORED_RECORD_TYPES = [
  'agent-name',
  'ai-title',
  'api-request',
  'api-request-blob',
  'api-request-route',
  'api-request-shape',
  'custom-title',
  'file-history-snapshot',
  'last-prompt',
  'mode',
  'permission-mode',
  'pr-link',
  'queue-operation',
  'summary',
  'tools-used',
];
const SYSTEM_SUBTYPE_RULES: ReadonlyMap<string, RecordRule> = new Map([
  ['informational', acceptIgnoredRecord],
  ['stop_hook_summary', acceptIgnoredRecord],
  ['turn_duration', acceptIgnoredRecord],
  ['api_error', validateRetriedApiError],
  ['local_command', validateLocalCommand],
]);
const RECORD_TYPE_RULES: ReadonlyMap<string, RecordRule> = new Map([
  ['user', acceptConvertedRecord],
  ['assistant', acceptConvertedRecord],
  ['cost-state', acceptConvertedRecord],
  ['attachment', validateAttachmentType],
  ['atis-latch', validateAtisLatch],
  ['system', validateSystemRecord],
  ...IGNORED_RECORD_TYPES.map((type): [string, RecordRule] => [
    type,
    acceptIgnoredRecord,
  ]),
]);

/**
 * Throws if the conversion can't represent this record, checking its coverage, then its session, then its type.
 *
 * @remarks Call once per record, just before converting it, so an earlier record's payload failure wins over a later record's type.
 *
 * @param recordIndex - The record's 0-based line index in the session file.
 * @param sessionId - The selected session; a record naming another one is rejected.
 * @throws {@link ClaudeSessionIncompleteError} For a compaction marker, a sidechain record, a missing type, or an unsupported type, subtype or record shape.
 * @throws {@link ClaudeSessionInvalidError} When the record's session id names another session.
 */
export function validateRecord(
  record: SessionRecord,
  recordIndex: number,
  sessionId: string,
): void {
  validateTrajectoryCoverage(record, recordIndex);
  validateSessionIdentity(record, recordIndex, sessionId);
  validateRecordType(record, recordIndex);
}

function validateTrajectoryCoverage(
  record: SessionRecord,
  recordIndex: number,
): void {
  if (
    record.isCompactSummary === true ||
    record.subtype === 'compact_boundary'
  ) {
    throw incompleteRecord(
      record,
      recordIndex,
      'Claude compaction may replace earlier turns; complete conversation coverage cannot be established.',
    );
  }
  if (record.isSidechain === true) {
    throw new ClaudeSessionIncompleteError(
      'Sidechain records are not supported in a primary Claude trajectory.',
    );
  }
}

function validateSessionIdentity(
  record: SessionRecord,
  recordIndex: number,
  sessionId: string,
): void {
  const recordSessionId = record.sessionId ?? record.session_id;
  if (typeof recordSessionId !== 'string' || recordSessionId === sessionId) {
    return;
  }
  throw new ClaudeSessionInvalidError(
    'Claude session identity changed inside its native log.',
    'session identity mismatch',
    recordIndex + 1,
  );
}

function validateRecordType(record: SessionRecord, recordIndex: number): void {
  if (record.type === undefined) {
    throw new ClaudeSessionIncompleteError(
      'A Claude session record did not identify its type.',
    );
  }
  const rule = RECORD_TYPE_RULES.get(record.type);
  if (rule === undefined) {
    throw incompleteRecord(record, recordIndex, UNSUPPORTED_RECORD_MESSAGE);
  }
  rule(record, recordIndex);
}

function acceptConvertedRecord(): void {}

function acceptIgnoredRecord(): void {}

function validateAttachmentType(
  record: SessionRecord,
  recordIndex: number,
): void {
  const attachmentType = plainRecord(record.attachment)?.type;
  if (
    typeof attachmentType === 'string' &&
    SAFE_ATTACHMENT_TYPE.test(attachmentType)
  ) {
    return;
  }
  throw incompleteRecord(
    record,
    recordIndex,
    'A Claude attachment did not identify a supported type.',
  );
}

function validateAtisLatch(record: SessionRecord, recordIndex: number): void {
  const latch = plainRecord(record);
  if (
    latch !== undefined &&
    hasExactKeys(latch, ['type', 'atis', 'sessionId']) &&
    record.atis === '' &&
    typeof record.sessionId === 'string'
  ) {
    return;
  }
  throw incompleteRecord(
    record,
    recordIndex,
    'A Claude ATIS latch record had an unsupported shape.',
  );
}

function validateSystemRecord(
  record: SessionRecord,
  recordIndex: number,
): void {
  const rule = SYSTEM_SUBTYPE_RULES.get(record.subtype ?? '');
  if (rule === undefined) {
    throw incompleteRecord(record, recordIndex, UNSUPPORTED_RECORD_MESSAGE);
  }
  rule(record, recordIndex);
}

function validateRetriedApiError(
  record: SessionRecord,
  recordIndex: number,
): void {
  if (record.source === 'request_retry') return;
  throw incompleteRecord(record, recordIndex, UNSUPPORTED_RECORD_MESSAGE);
}

function validateLocalCommand(
  record: SessionRecord,
  recordIndex: number,
): void {
  if (typeof record.content === 'string' && record.content !== '') return;
  throw incompleteRecord(
    record,
    recordIndex,
    'A Claude local command had no text content.',
  );
}
