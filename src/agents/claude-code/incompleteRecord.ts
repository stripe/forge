import { ClaudeSessionIncompleteError } from './evidenceErrors.ts';
import { plainRecord } from './recordShape.ts';
import type { SessionRecord } from './sessionRecord.ts';

export function incompleteRecord(
  record: SessionRecord,
  recordIndex: number,
  message: string,
): ClaudeSessionIncompleteError {
  return new ClaudeSessionIncompleteError(message, {
    line: recordIndex + 1,
    kind: safeRecordKind(record),
  });
}

/** Diagnostic labels are literals, never untrusted native field values. */
function safeRecordKind(record: SessionRecord): string {
  if (record.isCompactSummary === true) return 'compact summary';
  if (record.subtype === 'compact_boundary') return 'system/compact_boundary';
  if (record.type === 'attachment') {
    const attachmentType = plainRecord(record.attachment)?.type;
    switch (attachmentType) {
      case 'hook_success':
      case 'queued_command':
      case 'session_context':
      case 'prompt_snapshot':
      case 'batching_reminder_sent':
        return `attachment/${attachmentType}`;
      default:
        return 'attachment';
    }
  }
  switch (record.type) {
    case 'user':
    case 'assistant':
    case 'system':
    case 'atis-latch':
      return record.type;
    default:
      return 'unrecognized record';
  }
}
