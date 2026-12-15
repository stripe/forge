import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  createNormalizedTrajectory,
  parseAtifTrajectory,
} from '../../atif/index.ts';
import { createJudgeTranscriptProjection } from '../../evaluation/judgeTranscript.ts';
import { trajectoryCoversCompletedTurns } from '../../evidence/selection.ts';
import { createMemoryWorkspace } from '../../testing/memoryWorkspace.ts';
import { loadClaudeEvidence, loadClaudeNativeArtifact } from './evidence.ts';

function hookSuccessRecord(context: string) {
  return {
    type: 'attachment',
    sessionId: 'session-1',
    attachment: {
      type: 'hook_success',
      command: 'example-hook',
      content: '',
      durationMs: 12,
      exitCode: 0,
      hookEvent: 'SessionStart',
      hookName: 'hook-command',
      stderr: '',
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: context,
        },
      }),
      toolUseID: 'success-id',
    },
  };
}

function hookAdditionalContextRecord(context: string) {
  return {
    type: 'attachment',
    sessionId: 'session-1',
    attachment: {
      type: 'hook_additional_context',
      content: [context],
      hookEvent: 'SessionStart',
      hookName: 'context-renderer',
      toolUseID: 'context-id',
    },
    rendered: [
      { content: `<system-reminder>\n${context}\n</system-reminder>` },
    ],
  };
}

async function nativeEvidence(raw: string) {
  return loadClaudeEvidence({
    project: createMemoryWorkspace({ 'session-1.jsonl': raw }).readonly,
    sessionId: 'session-1',
    agentVersion: '2.1.273',
    model: 'claude-test',
    signal: new AbortController().signal,
  });
}

function queuedCommandRecord(
  commandMode = 'task-notification',
  prompt = '<task-notification>Background task finished.</task-notification>',
) {
  return {
    type: 'attachment',
    sessionId: 'session-1',
    timestamp: '2026-09-17T16:02:51.921Z',
    attachment: {
      type: 'queued_command',
      commandMode,
      prompt,
      timestamp: '2026-09-17T16:02:50.000Z',
    },
    rendered: [
      {
        content:
          commandMode === 'task-notification'
            ? `<system-reminder>\nSynthetic background event.\n${prompt}\n</system-reminder>`
            : prompt,
      },
    ],
  };
}

const QUEUED_COMMAND_DELIVERY = {
  source_uuid: 'source-1',
  delivery_id: 'delivery-1',
  origin: { kind: 'task-notification', producer: 'session-task' },
  rowSource: 'recorded',
  runId: 'run-1',
};
const QUEUED_AGENT_USAGE = { totalTokens: 100, toolUses: 1, durationMs: 2000 };
const PROMPT_SNAPSHOT_RENDERING_FLAGS = {
  systemTurns: true,
  toolChangeHeader: true,
  inlineTools: false,
  keptReminders: false,
};
// Claude Code 2.1.347's record from a saved interactive session.
const COST_STATE = {
  type: 'cost-state',
  sessionId: 'session-1',
  totalCostUSD: 0.052477050000000004,
  totalAPIDuration: 7660,
  totalAPIDurationWithoutRetries: 7295,
  totalToolDuration: 41,
  totalLinesAdded: 3,
  totalLinesRemoved: 2,
  totalDuration: 166719,
  startTime: 1797367877185,
  modelUsage: {
    'claude-sonnet-4-6': {
      inputTokens: 972,
      outputTokens: 419,
      thinkingTokens: 66,
      cacheReadInputTokens: 135066,
      cacheCreationInputTokens: 735,
      cacheCreationEphemeral5mInputTokens: 735,
      cacheCreationEphemeral1hInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0.052477050000000004,
    },
  },
  hasUnknownModelCost: false,
};
const UNKNOWN_COST_STATE_WARNING = {
  code: 'value_omitted',
  message:
    'Claude Code wrote a cost-state record in an unknown shape; the session cost was omitted.',
  path: 'line:2',
};

async function conversationEvidence(records: readonly unknown[]) {
  return nativeEvidence(
    [
      {
        type: 'user',
        sessionId: 'session-1',
        message: { content: 'Do the task' },
      },
      ...records,
      {
        type: 'assistant',
        sessionId: 'session-1',
        message: { content: 'Done' },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n'),
  );
}

describe('Claude native evidence', () => {
  it('returns unavailable native evidence without constructing fallback', async () => {
    const evidence = await loadClaudeEvidence({
      project: undefined,
      sessionId: 'session-1',
      agentVersion: '2.1.273',
      model: 'claude-test',
      signal: new AbortController().signal,
    });

    assert.deepEqual(evidence, {
      kind: 'unavailable',
      reason: {
        code: 'source_unavailable',
        message: 'The exact Claude session is unavailable.',
      },
    });
  });

  it('classifies a missing exact session file as unavailable', async () => {
    const evidence = await loadClaudeEvidence({
      project: createMemoryWorkspace().readonly,
      sessionId: 'session-1',
      agentVersion: '2.1.273',
      model: 'claude-test',
      signal: new AbortController().signal,
    });

    assert.deepEqual(evidence, {
      kind: 'unavailable',
      reason: {
        code: 'source_unavailable',
        message: 'The exact Claude session is unavailable.',
      },
    });
  });

  it('captures only the exact selected Claude JSONL without transforming bytes', async () => {
    const raw =
      '{"type":"attachment","attachment":{"type":"environment","credential":"raw-secret"}}\n';
    const project = createMemoryWorkspace({
      'session-1.jsonl': raw,
      'session-2.jsonl': '{"type":"user","message":{"content":"other"}}\n',
    });

    const artifact = await loadClaudeNativeArtifact({
      project: project.readonly,
      sessionId: 'session-1',
      signal: new AbortController().signal,
    });

    {
      const actual = artifact;
      assert.ok(actual);
      assert.equal(actual.format, 'claude-code-jsonl');
      assert.equal(actual.sessionId, 'session-1');
      assert.equal(actual.mediaType, 'application/x-ndjson');
      assert.equal(actual.extension, 'jsonl');
    }
    assert.equal(Buffer.from(artifact?.body ?? []).toString('utf8'), raw);
  });

  it('classifies malformed native JSONL as invalid', async () => {
    const evidence = await loadClaudeEvidence({
      project: createMemoryWorkspace({
        'session-1.jsonl': '{"type":"user"}\nnot-json',
      }).readonly,
      sessionId: 'session-1',
      agentVersion: '2.1.273',
      model: 'claude-test',
      signal: new AbortController().signal,
    });

    assert.deepEqual(evidence, {
      kind: 'unavailable',
      reason: {
        code: 'source_invalid',
        message:
          'Claude session evidence could not be normalized safely (malformed JSONL at line 2).',
      },
    });
  });

  for (const { description, raw, diagnostic } of [
    {
      description: 'a non-object record',
      raw: '{"type":"user"}\n["private-value"]',
      diagnostic: 'non-object record at line 2',
    },
    {
      description: 'a record from another session',
      raw: [
        { type: 'user', sessionId: 'session-1', message: { content: 'Hi' } },
        { type: 'assistant', sessionId: 'private-session' },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n'),
      diagnostic: 'session identity mismatch at line 2',
    },
    {
      description: 'a session without an agent turn',
      raw: JSON.stringify({ type: 'user', message: { content: 'Hi' } }),
      diagnostic: 'no complete conversation',
    },
  ]) {
    it(`names ${description} as the reason a session is invalid`, async () => {
      assert.deepEqual(await nativeEvidence(raw), {
        kind: 'unavailable',
        reason: {
          code: 'source_invalid',
          message: `Claude session evidence could not be normalized safely (${diagnostic}).`,
        },
      });
    });
  }

  it('names the ATIF field that failed validation', async () => {
    const evidence = await loadClaudeEvidence({
      project: createMemoryWorkspace({
        'session-1.jsonl': [
          { type: 'user', message: { content: 'Hi' } },
          { type: 'assistant', message: { content: 'Done' } },
        ]
          .map((record) => JSON.stringify(record))
          .join('\n'),
      }).readonly,
      sessionId: 'session-1',
      agentVersion: '',
      model: 'claude-test',
      signal: new AbortController().signal,
    });

    assert.deepEqual(evidence, {
      kind: 'unavailable',
      reason: {
        code: 'source_invalid',
        message:
          'Claude session evidence could not be normalized safely (ATIF validation failed at agent.version).',
      },
    });
  });

  for (const { description, marker, diagnosticKind } of [
    {
      description: 'compact summary flag',
      marker: { type: 'summary', isCompactSummary: true },
      diagnosticKind: 'compact summary',
    },
    {
      description: 'compact boundary subtype',
      marker: { type: 'system', subtype: 'compact_boundary' },
      diagnosticKind: 'system/compact_boundary',
    },
  ]) {
    it(`classifies the ${description} as incomplete native evidence`, async () => {
      const evidence = await nativeEvidence(
        [
          JSON.stringify(marker),
          JSON.stringify({
            type: 'user',
            sessionId: 'session-1',
            message: { content: 'Do the task' },
          }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'session-1',
            message: { content: 'Done' },
          }),
        ].join('\n'),
      );

      assert.deepEqual(evidence, {
        kind: 'unavailable',
        reason: {
          code: 'source_incomplete',
          message: `Claude compaction may replace earlier turns; complete conversation coverage cannot be established (${diagnosticKind} at line 1).`,
        },
      });
    });
  }

  it('classifies an unknown root conversation record as incomplete', async () => {
    const evidence = await nativeEvidence(
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        }),
        '',
        JSON.stringify({ type: 'future-conversation-record' }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: 'Done' },
        }),
      ].join('\n'),
    );

    assert.deepEqual(evidence, {
      kind: 'unavailable',
      reason: {
        code: 'source_incomplete',
        message:
          'Claude session evidence could not be normalized safely (unrecognized record at line 3).',
      },
    });
  });

  it('keeps unknown record and attachment payloads out of diagnostics', async () => {
    for (const record of [
      { type: 'Synthetic private message with a URL https://example.invalid' },
      {
        type: 'attachment',
        attachment: {
          type: 'synthetic_private_value',
          content: 'Private content',
        },
      },
    ]) {
      const evidence = await conversationEvidence([record]);
      assert.equal(evidence.kind, 'unavailable');
      if (evidence.kind !== 'unavailable') continue;
      assert.equal(evidence.reason.code, 'source_incomplete');
      assert.match(evidence.reason.message, /at line 2/);
      assert.doesNotMatch(
        evidence.reason.message,
        /Synthetic|synthetic_private|Private|https/,
      );
    }
  });

  for (const { description, records } of [
    {
      description: 'user',
      records: [
        {
          type: 'user',
          sessionId: 'session-1',
          message: { content: [{ type: 'future-user-block' }] },
        },
        {
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: 'Done' },
        },
      ],
    },
    {
      description: 'assistant',
      records: [
        {
          type: 'user',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        },
        {
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: [{ type: 'future-assistant-block' }] },
        },
      ],
    },
  ]) {
    it(`classifies an unknown ${description} content block as incomplete`, async () => {
      const evidence = await nativeEvidence(
        records.map((record) => JSON.stringify(record)).join('\n'),
      );

      assert.deepEqual(evidence, {
        kind: 'unavailable',
        reason: {
          code: 'source_incomplete',
          message: 'Claude session evidence could not be normalized safely.',
        },
      });
    });
  }

  it('accepts explicitly supported metadata records without adding steps', async () => {
    const metadataTypes = [
      'agent-name',
      'ai-title',
      'custom-title',
      'file-history-snapshot',
      'last-prompt',
      'mode',
      'permission-mode',
      'pr-link',
      'queue-operation',
      'summary',
    ];

    const evidence = await nativeEvidence(
      [
        ...metadataTypes.map((type) => JSON.stringify({ type })),
        JSON.stringify({
          type: 'atis-latch',
          atis: '',
          sessionId: 'session-1',
        }),
        JSON.stringify({ type: 'system', subtype: 'stop_hook_summary' }),
        JSON.stringify({ type: 'system', subtype: 'turn_duration' }),
        JSON.stringify({
          type: 'system',
          subtype: 'informational',
          level: 'notice',
          content: 'Auto mode lets Claude handle permission prompts.',
        }),
        JSON.stringify({
          type: 'user',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: 'Done' },
        }),
      ].join('\n'),
    );

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    const trajectory = parseAtifTrajectory(evidence.trajectory);
    assert.deepEqual(
      trajectory.steps.map(({ source, message }) => ({ source, message })),
      [
        { source: 'user', message: 'Do the task' },
        { source: 'agent', message: 'Done' },
      ],
    );
    assert.deepEqual(evidence.warnings, []);
  });

  it('accepts Claude Code API-request bookkeeping records without adding steps', async () => {
    const evidence = await conversationEvidence(
      [
        'api-request-route',
        'api-request-shape',
        'api-request-blob',
        'api-request',
        'tools-used',
      ].map((type) => ({ type, sessionId: 'session-1' })),
    );

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    const trajectory = parseAtifTrajectory(evidence.trajectory);
    assert.deepEqual(
      trajectory.steps.map(({ source, message }) => ({ source, message })),
      [
        { source: 'user', message: 'Do the task' },
        { source: 'agent', message: 'Done' },
      ],
    );
    assert.deepEqual(evidence.warnings, []);
  });

  describe('session cost', () => {
    const costEvidence = async (records: readonly unknown[]) => {
      const evidence = await conversationEvidence(records);
      if (evidence.kind !== 'available') {
        throw new Error('Expected available Claude evidence.');
      }
      const trajectory = parseAtifTrajectory(evidence.trajectory);
      assert.deepEqual(
        trajectory.steps.map(({ source, message }) => ({ source, message })),
        [
          { source: 'user', message: 'Do the task' },
          { source: 'agent', message: 'Done' },
        ],
      );
      return { trajectory, warnings: evidence.warnings };
    };

    it("fills the trajectory's total cost from Claude Code 2.1.347's cost-state", async () => {
      const { trajectory, warnings } = await costEvidence([COST_STATE]);

      assert.deepEqual(trajectory.final_metrics, {
        total_cost_usd: 0.052477050000000004,
      });
      assert.deepEqual(warnings, []);
    });

    it('fills the total cost from the 2.1.273 cost-state shape', async () => {
      const { trajectory, warnings } = await costEvidence([
        {
          ...COST_STATE,
          totalCostUSD: 0.12914025,
          modelUsage: {
            'claude-sonnet-4-6': {
              inputTokens: 3,
              outputTokens: 12,
              thinkingTokens: 0,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 34387,
              webSearchRequests: 0,
              costUSD: 0.12914025,
            },
          },
        },
      ]);

      assert.deepEqual(trajectory.final_metrics, {
        total_cost_usd: 0.12914025,
      });
      assert.deepEqual(warnings, []);
    });

    it('takes the session total from the last of several cost-state records', async () => {
      const { trajectory } = await costEvidence([
        { ...COST_STATE, totalCostUSD: 0.01 },
        { ...COST_STATE, totalCostUSD: 0.03 },
      ]);

      assert.deepEqual(trajectory.final_metrics, { total_cost_usd: 0.03 });
    });

    it('leaves final_metrics out when the session wrote no cost-state', async () => {
      const { trajectory, warnings } = await costEvidence([]);

      assert.equal(Object.hasOwn(trajectory, 'final_metrics'), false);
      assert.deepEqual(warnings, []);
    });

    it('omits a cost Claude Code could not fully price', async () => {
      const { trajectory, warnings } = await costEvidence([
        { ...COST_STATE, hasUnknownModelCost: true },
      ]);

      assert.equal(Object.hasOwn(trajectory, 'final_metrics'), false);
      assert.deepEqual(warnings, [
        {
          code: 'value_omitted',
          message:
            'Claude Code could not price every model call; the session cost was omitted.',
          path: 'line:2',
        },
      ]);
    });

    it("reads the cost-state Claude Code writes as the session's last line", async () => {
      const evidence = await nativeEvidence(
        [
          { type: 'user', sessionId: 'session-1', message: { content: 'Hi' } },
          {
            type: 'assistant',
            sessionId: 'session-1',
            message: { content: 'Hello' },
          },
          COST_STATE,
        ]
          .map((record) => JSON.stringify(record))
          .join('\n'),
      );

      if (evidence.kind !== 'available') {
        throw new Error('Expected available Claude evidence.');
      }
      assert.deepEqual(parseAtifTrajectory(evidence.trajectory).final_metrics, {
        total_cost_usd: 0.052477050000000004,
      });
      assert.deepEqual(evidence.warnings, []);
    });

    it('takes the cost from a known last cost-state after one in an unknown shape', async () => {
      const { trajectory, warnings } = await costEvidence([
        { ...COST_STATE, newTotal: 1 },
        COST_STATE,
      ]);

      assert.deepEqual(trajectory.final_metrics, {
        total_cost_usd: 0.052477050000000004,
      });
      assert.deepEqual(warnings, []);
    });

    it('omits the cost when only the last cost-state has an unknown shape', async () => {
      const { trajectory, warnings } = await costEvidence([
        COST_STATE,
        { ...COST_STATE, newTotal: 1 },
      ]);

      assert.equal(Object.hasOwn(trajectory, 'final_metrics'), false);
      assert.deepEqual(warnings, [
        { ...UNKNOWN_COST_STATE_WARNING, path: 'line:3' },
      ]);
    });

    const usage = COST_STATE.modelUsage['claude-sonnet-4-6'];
    for (const { description, record } of [
      {
        description: 'an extra top-level key',
        record: { ...COST_STATE, newTotal: 1 },
      },
      {
        description: 'an unknown modelUsage key',
        record: {
          ...COST_STATE,
          modelUsage: { 'claude-sonnet-4-6': { ...usage, newTokens: 1 } },
        },
      },
      {
        description: 'a modelUsage entry missing a key',
        record: {
          ...COST_STATE,
          modelUsage: {
            'claude-sonnet-4-6': {
              inputTokens: 1,
              outputTokens: 1,
              costUSD: 0.1,
            },
          },
        },
      },
      {
        description: 'a string totalCostUSD',
        record: { ...COST_STATE, totalCostUSD: '0.05' },
      },
      {
        description: 'a negative totalDuration',
        record: { ...COST_STATE, totalDuration: -1 },
      },
      {
        description: 'a missing sessionId',
        record: { ...COST_STATE, sessionId: undefined },
      },
      {
        description: 'a non-object modelUsage',
        record: { ...COST_STATE, modelUsage: 'claude-sonnet-4-6' },
      },
    ]) {
      it(`omits the cost and still converts a cost-state with ${description}`, async () => {
        const { trajectory, warnings } = await costEvidence([record]);

        assert.equal(Object.hasOwn(trajectory, 'final_metrics'), false);
        assert.deepEqual(warnings, [UNKNOWN_COST_STATE_WARNING]);
      });
    }
  });

  it('maps rendered Claude attachments to ATIF system steps', async () => {
    const rendered =
      '<system-reminder>\n# Environment\nPrimary working directory: /workspace\n</system-reminder>';

    const evidence = await nativeEvidence(
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        }),
        JSON.stringify({
          type: 'attachment',
          sessionId: 'session-1',
          timestamp: '2026-09-17T16:02:51.921Z',
          attachment: {
            type: 'environment',
            snapshot: { workingDirectory: '/workspace' },
          },
          rendered: [{ content: rendered }],
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: 'Done' },
        }),
      ].join('\n'),
    );

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    const trajectory = parseAtifTrajectory(evidence.trajectory);
    assert.deepEqual(
      trajectory.steps.map(({ step_id, source, message }) => ({
        step_id,
        source,
        message,
      })),
      [
        { step_id: 1, source: 'user', message: 'Do the task' },
        {
          step_id: 2,
          source: 'system',
          message: rendered,
        },
        { step_id: 3, source: 'agent', message: 'Done' },
      ],
    );
    {
      const actual = trajectory.steps[1];
      assert.ok(actual);
      assert.equal(actual.timestamp, '2026-09-17T16:02:51.921Z');
      assert.equal(actual.extra!.native_record_type, 'attachment');
      assert.equal(actual.extra!.attachment_type, 'environment');
    }
    assert.deepEqual(evidence.warnings, []);
  });

  it('maps Claude local commands to ATIF system steps in order', async () => {
    const invocation =
      '<command-name>/mcp</command-name>\n            <command-message>mcp</command-message>\n            <command-args></command-args>';
    const output =
      '<local-command-stdout>MCP dialog dismissed</local-command-stdout>';

    const evidence = await conversationEvidence([
      {
        type: 'system',
        subtype: 'local_command',
        content: invocation,
        timestamp: '2026-11-27T17:17:46.995Z',
        sessionId: 'session-1',
      },
      {
        type: 'system',
        subtype: 'local_command',
        content: output,
        timestamp: '2026-11-27T17:17:46.995Z',
        sessionId: 'session-1',
        commandRun: { command: 'mcp', args: '' },
      },
    ]);

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    const trajectory = parseAtifTrajectory(evidence.trajectory);
    assert.deepEqual(
      trajectory.steps.map(({ step_id, source, message }) => ({
        step_id,
        source,
        message,
      })),
      [
        { step_id: 1, source: 'user', message: 'Do the task' },
        { step_id: 2, source: 'system', message: invocation },
        { step_id: 3, source: 'system', message: output },
        { step_id: 4, source: 'agent', message: 'Done' },
      ],
    );
    for (const step of trajectory.steps.slice(1, 3)) {
      assert.equal(step.timestamp, '2026-11-27T17:17:46.995Z');
      assert.deepEqual(step.extra, {
        native_record_type: 'system',
        system_subtype: 'local_command',
      });
    }
    assert.deepEqual(evidence.warnings, []);
  });

  it('accepts a hook success only when its context is in the next rendered attachment', async () => {
    const context = 'Use the installed plugin for this task.';

    const evidence = await nativeEvidence(
      [
        hookSuccessRecord(context),
        hookAdditionalContextRecord(context),
        {
          type: 'user',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        },
        {
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: 'Done' },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n'),
    );

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    assert.deepEqual(
      parseAtifTrajectory(evidence.trajectory).steps.map(
        ({ source, message }) => ({
          source,
          message,
        }),
      ),
      [
        {
          source: 'system',
          message: `<system-reminder>\n${context}\n</system-reminder>`,
        },
        { source: 'user', message: 'Do the task' },
        { source: 'agent', message: 'Done' },
      ],
    );
    assert.deepEqual(evidence.warnings, []);
  });

  for (const { description, hookRecords } of [
    {
      description: 'missing context attachment',
      hookRecords: [hookSuccessRecord('plugin context')],
    },
    {
      description: 'nonmatching context attachment',
      hookRecords: [
        hookSuccessRecord('plugin context'),
        hookAdditionalContextRecord('different context'),
      ],
    },
    {
      description: 'unrendered context attachment',
      hookRecords: [
        hookSuccessRecord('plugin context'),
        { ...hookAdditionalContextRecord('plugin context'), rendered: [] },
      ],
    },
    {
      description: 'intervening metadata record',
      hookRecords: [
        hookSuccessRecord('plugin context'),
        { type: 'summary' },
        hookAdditionalContextRecord('plugin context'),
      ],
    },
    {
      description: 'new hook-success payload field',
      hookRecords: [
        {
          ...hookSuccessRecord('plugin context'),
          attachment: {
            ...hookSuccessRecord('plugin context').attachment,
            futureContent: 'unrepresented context',
          },
        },
        hookAdditionalContextRecord('plugin context'),
      ],
    },
    {
      description: 'nonempty hook-success stderr',
      hookRecords: [
        {
          ...hookSuccessRecord('plugin context'),
          attachment: {
            ...hookSuccessRecord('plugin context').attachment,
            stderr: 'unrepresented error',
          },
        },
        hookAdditionalContextRecord('plugin context'),
      ],
    },
  ]) {
    it(`reports incomplete native evidence for ${description}`, async () => {
      const evidence = await nativeEvidence(
        [
          ...hookRecords,
          {
            type: 'user',
            sessionId: 'session-1',
            message: { content: 'Do the task' },
          },
          {
            type: 'assistant',
            sessionId: 'session-1',
            message: { content: 'Done' },
          },
        ]
          .map((record) => JSON.stringify(record))
          .join('\n'),
      );

      assert.deepEqual(evidence, {
        kind: 'unavailable',
        reason: {
          code: 'source_incomplete',
          message:
            'Claude session evidence could not be normalized safely (attachment/hook_success at line 1).',
        },
      });
    });
  }

  it('drops empty session context and retains prompt snapshots as partial native detail', async () => {
    const evidence = await nativeEvidence(
      [
        JSON.stringify({
          type: 'attachment',
          attachment: { type: 'session_context', context: {} },
        }),
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'prompt_snapshot',
            systemPrompt: ['System prompt'],
          },
        }),
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'prompt_snapshot',
            systemPrompt: ['System prompt'],
            cliPrefix: 'CLI prefix',
            tools: [{ name: 'Read' }],
          },
        }),
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'prompt_snapshot',
            systemPrompt: ['System prompt'],
            contextRendering: 'announced',
          },
        }),
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'prompt_snapshot',
            systemPrompt: ['System prompt'],
            cliPrefix: 'CLI prefix',
            tools: [{ name: 'Read' }],
            ...PROMPT_SNAPSHOT_RENDERING_FLAGS,
            contextRendering: 'announced',
          },
        }),
        JSON.stringify({
          type: 'user',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: 'Done' },
        }),
      ].join('\n'),
    );

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    assert.deepEqual(
      evidence.warnings,
      [2, 3, 4, 5].map((line) => ({
        code: 'unsupported_native_event',
        message:
          'Claude prompt snapshot detail was retained only in native evidence.',
        path: `line:${line}`,
      })),
    );
  });

  it('marks known Claude attachment context as omitted optional detail', async () => {
    const evidence = await nativeEvidence(
      [
        JSON.stringify({
          type: 'attachment',
          attachment: { type: 'nested_memory' },
        }),
        JSON.stringify({
          type: 'attachment',
          attachment: { type: 'deferred_tools_record', entries: [] },
        }),
        JSON.stringify({
          type: 'user',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: 'Done' },
        }),
      ].join('\n'),
    );

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    assert.deepEqual(
      evidence.warnings,
      [1, 2].map((line) => ({
        code: 'unsupported_native_event',
        message: 'Known Claude attachment context was omitted from ATIF.',
        path: `line:${line}`,
      })),
    );
  });

  it('omits batching reminder bookkeeping with an explicit warning', async () => {
    const evidence = await conversationEvidence([
      {
        type: 'attachment',
        attachment: {
          type: 'batching_reminder_sent',
          model: 'claude-test',
          text: 'Synthetic bookkeeping marker',
        },
        rendered: [],
      },
    ]);
    assert.equal(evidence.kind, 'available');
    if (evidence.kind !== 'available') return;
    assert.deepEqual(
      parseAtifTrajectory(evidence.trajectory).steps.map(
        ({ source }) => source,
      ),
      ['user', 'agent'],
    );
    assert.deepEqual(evidence.warnings, [
      {
        code: 'unsupported_native_event',
        message:
          'Claude batching reminder bookkeeping was omitted from ATIF (records: 1).',
        path: 'line:2',
      },
    ]);
    assert.doesNotMatch(
      JSON.stringify(evidence),
      /Synthetic bookkeeping marker/,
    );
  });

  it('retains queued task notifications as system context without adding a driver turn', async () => {
    const record = queuedCommandRecord();
    const evidence = await conversationEvidence([record]);
    assert.equal(evidence.kind, 'available');
    if (evidence.kind !== 'available') return;
    const trajectory = parseAtifTrajectory(evidence.trajectory);
    assert.deepEqual(trajectory.steps[1], {
      step_id: 2,
      source: 'system',
      message: record.rendered[0]!.content,
      timestamp: record.timestamp,
      extra: {
        native_record_type: 'attachment',
        attachment_type: 'queued_command',
      },
    });
    assert.equal(
      trajectoryCoversCompletedTurns(
        trajectory,
        [{ user: 'Do the task', assistant: 'Done', toolCalls: [] }],
        evidence.source,
      ),
      true,
    );
    assert.deepEqual(
      JSON.parse(createJudgeTranscriptProjection(trajectory).transcriptJson),
      [
        { step_id: 1, source: 'user', message: 'Do the task' },
        { step_id: 3, source: 'agent', message: 'Done' },
      ],
    );
    assert.deepEqual(evidence.warnings, []);
  });

  for (const { description, delivery } of [
    {
      description: 'the delivery keys Claude Code 2.1.332 adds',
      delivery: QUEUED_COMMAND_DELIVERY,
    },
    {
      description:
        'the delivery keys and the usage a subagent notification adds',
      delivery: { ...QUEUED_COMMAND_DELIVERY, usage: QUEUED_AGENT_USAGE },
    },
  ]) {
    it(`retains a queued task notification with ${description}`, async () => {
      const record = queuedCommandRecord();
      const evidence = await conversationEvidence([
        {
          ...record,
          attachment: { ...record.attachment, ...delivery },
          renderedInHumanTurn: [
            {
              content:
                '<system-reminder>\nSynthetic same-turn header.\n<task-notification>Background task finished.</task-notification>\n</system-reminder>',
            },
          ],
          renderedRole: 'system',
        },
      ]);
      assert.equal(evidence.kind, 'available');
      if (evidence.kind !== 'available') return;
      assert.deepEqual(parseAtifTrajectory(evidence.trajectory).steps[1], {
        step_id: 2,
        source: 'system',
        message: record.rendered[0]!.content,
        timestamp: record.timestamp,
        extra: {
          native_record_type: 'attachment',
          attachment_type: 'queued_command',
        },
      });
      assert.deepEqual(evidence.warnings, []);
    });
  }

  for (const { description, delivery } of [
    {
      description: 'an unknown key beside the delivery keys',
      delivery: { ...QUEUED_COMMAND_DELIVERY, futureKey: 'x' },
    },
    {
      description: 'only some of the delivery keys',
      delivery: {
        source_uuid: QUEUED_COMMAND_DELIVERY.source_uuid,
        delivery_id: QUEUED_COMMAND_DELIVERY.delivery_id,
      },
    },
    {
      description: 'usage without the delivery keys',
      delivery: { usage: QUEUED_AGENT_USAGE },
    },
  ]) {
    it(`rejects a queued task notification with ${description}`, async () => {
      const record = queuedCommandRecord();
      const evidence = await conversationEvidence([
        { ...record, attachment: { ...record.attachment, ...delivery } },
      ]);
      assert.deepEqual(evidence, {
        kind: 'unavailable',
        reason: {
          code: 'source_incomplete',
          message:
            'Claude session evidence could not be normalized safely (attachment/queued_command at line 2).',
        },
      });
    });
  }

  for (const mode of ['prompt', 'future-mode']) {
    it(`rejects queued ${mode} with an otherwise accepted task notification`, async () => {
      const record = queuedCommandRecord();
      const evidence = await conversationEvidence([
        {
          ...record,
          attachment: { ...record.attachment, commandMode: mode },
        },
      ]);
      assert.deepEqual(evidence, {
        kind: 'unavailable',
        reason: {
          code: 'source_incomplete',
          message:
            'Claude session evidence could not be normalized safely (attachment/queued_command at line 2).',
        },
      });
    });
  }

  it('retains a short notification only when its whole delimited payload matches', async () => {
    const evidence = await conversationEvidence([
      queuedCommandRecord(
        'task-notification',
        '<task-notification>a</task-notification>',
      ),
    ]);
    assert.equal(evidence.kind, 'available');
    if (evidence.kind !== 'available') return;
    assert.equal(
      parseAtifTrajectory(evidence.trajectory).steps[1]?.message,
      '<system-reminder>\nSynthetic background event.\n<task-notification>a</task-notification>\n</system-reminder>',
    );
    assert.deepEqual(evidence.warnings, []);
  });

  it('silently ignores API retry metadata without copying error bodies into evidence', async () => {
    const evidence = await conversationEvidence([
      {
        type: 'system',
        subtype: 'api_error',
        source: 'request_retry',
        level: 'error',
        retryAttempt: 1,
        maxRetries: 3,
        retryInMs: 1000,
        error: { message: 'Synthetic response body' },
      },
    ]);
    assert.equal(evidence.kind, 'available');
    if (evidence.kind !== 'available') return;
    assert.equal(parseAtifTrajectory(evidence.trajectory).steps.length, 2);
    assert.deepEqual(evidence.warnings, []);
    assert.doesNotMatch(JSON.stringify(evidence), /Synthetic response body/);
  });

  it('summarizes repeated bookkeeping with counts and first locations under normalization bounds', async () => {
    const evidence = await conversationEvidence(
      Array.from({ length: 300 }, () => [
        {
          type: 'attachment',
          attachment: {
            type: 'batching_reminder_sent',
            model: 'claude-test',
            text: 'Synthetic bookkeeping',
          },
        },
        {
          type: 'system',
          subtype: 'api_error',
          source: 'request_retry',
          error: { message: 'Synthetic error body' },
        },
      ]).flat(),
    );
    assert.equal(evidence.kind, 'available');
    if (evidence.kind !== 'available') return;
    const normalized = createNormalizedTrajectory({
      trajectory: evidence.trajectory,
      provenance: {
        source: evidence.source,
        adapter: { id: 'claude-code', version: 'test' },
      },
      completeness: 'partial',
      warnings: evidence.warnings,
    });
    assert.deepEqual(normalized.warnings, [
      {
        code: 'unsupported_native_event',
        message:
          'Claude batching reminder bookkeeping was omitted from ATIF (records: 300).',
        path: 'line:2',
      },
    ]);
    assert.equal(normalized.trajectory.steps.length, 2);
    assert.doesNotMatch(
      JSON.stringify(normalized),
      /Synthetic bookkeeping|Synthetic error body/,
    );
  });

  for (const mode of ['task-notification', 'prompt']) {
    for (const parts of [0, 2, 3]) {
      it(`rejects ${parts} rendered parts for queued ${mode} with its type and line`, async () => {
        const record = queuedCommandRecord(mode);
        const evidence = await conversationEvidence([
          {
            ...record,
            rendered: Array.from({ length: parts }, () => record.rendered[0]),
          },
        ]);
        assert.deepEqual(evidence, {
          kind: 'unavailable',
          reason: {
            code: 'source_incomplete',
            message:
              'Claude session evidence could not be normalized safely (attachment/queued_command at line 2).',
          },
        });
      });
    }
  }

  for (const { description, record } of [
    {
      description: 'missing queued rendering',
      record: { ...queuedCommandRecord(), rendered: [] },
    },
    {
      description: 'nontext queued rendering',
      record: { ...queuedCommandRecord(), rendered: [{ content: 42 }] },
    },
    {
      description: 'mismatched notification rendering',
      record: {
        ...queuedCommandRecord(),
        rendered: [{ content: 'Different notification' }],
      },
    },
    {
      description: 'mismatched prompt rendering',
      record: {
        ...queuedCommandRecord('prompt'),
        rendered: [{ content: 'Different prompt' }],
      },
    },
    {
      description: 'short prompt embedded in unrelated task text',
      record: {
        ...queuedCommandRecord(),
        attachment: { ...queuedCommandRecord().attachment, prompt: 'a' },
      },
    },
    {
      description: 'extra text after a matching notification payload',
      record: {
        ...queuedCommandRecord(),
        rendered: [
          {
            content: `<system-reminder>\n${queuedCommandRecord().attachment.prompt}\nUnexpected extra text\n</system-reminder>`,
          },
        ],
      },
    },
    {
      description: 'duplicate notification payloads',
      record: {
        ...queuedCommandRecord(),
        rendered: [
          {
            content: `<system-reminder>\n${queuedCommandRecord().attachment.prompt}\n${queuedCommandRecord().attachment.prompt}\n</system-reminder>`,
          },
        ],
      },
    },
    {
      description: 'notification without its outer system reminder',
      record: {
        ...queuedCommandRecord(),
        rendered: [{ content: queuedCommandRecord().attachment.prompt }],
      },
    },
    {
      description: 'unknown queued mode',
      record: queuedCommandRecord('future-mode'),
    },
    {
      description: 'empty queued prompt',
      record: {
        ...queuedCommandRecord(),
        attachment: { ...queuedCommandRecord().attachment, prompt: '' },
      },
    },
    {
      description: 'new queued field',
      record: {
        ...queuedCommandRecord(),
        attachment: {
          ...queuedCommandRecord().attachment,
          futureContent: 'Unknown',
        },
      },
    },
    {
      description: 'missing batching model',
      record: {
        type: 'attachment',
        attachment: { type: 'batching_reminder_sent', text: 'Unknown' },
      },
    },
    {
      description: 'new batching field',
      record: {
        type: 'attachment',
        attachment: {
          type: 'batching_reminder_sent',
          model: 'claude-test',
          text: 'Bookkeeping',
          futureContent: 'Unknown',
        },
      },
    },
    {
      description: 'unexpected batching rendering',
      record: {
        type: 'attachment',
        attachment: {
          type: 'batching_reminder_sent',
          model: 'claude-test',
          text: 'Bookkeeping',
        },
        rendered: [{ content: 'Unrepresented reminder' }],
      },
    },
    {
      description: 'unknown API error source',
      record: { type: 'system', subtype: 'api_error', source: 'future-source' },
    },
  ]) {
    it(`rejects ${description} without discarding the diagnostic location`, async () => {
      const evidence = await conversationEvidence([record]);
      assert.equal(evidence.kind, 'unavailable');
      if (evidence.kind !== 'unavailable') return;
      assert.equal(evidence.reason.code, 'source_incomplete');
      assert.match(evidence.reason.message, /at line 2/);
    });
  }

  for (const { description, record, diagnosticKind } of [
    {
      description: 'queued command attachment',
      diagnosticKind: 'attachment/queued_command',
      record: {
        type: 'attachment',
        attachment: { type: 'queued_command' },
        rendered: [{ content: 'Queued user command' }],
      },
    },
    {
      description: 'malformed rendered attachment',
      diagnosticKind: 'attachment',
      record: {
        type: 'attachment',
        attachment: { type: 'environment' },
        rendered: [{ content: 42 }],
      },
    },
    {
      description: 'nonempty session context attachment',
      diagnosticKind: 'attachment/session_context',
      record: {
        type: 'attachment',
        attachment: { type: 'session_context', context: { mode: 'future' } },
      },
    },
    {
      description: 'malformed prompt snapshot attachment',
      diagnosticKind: 'attachment/prompt_snapshot',
      record: {
        type: 'attachment',
        attachment: { type: 'prompt_snapshot', systemPrompt: 'not-an-array' },
      },
    },
    {
      description: 'prompt snapshot with an unknown context rendering',
      diagnosticKind: 'attachment/prompt_snapshot',
      record: {
        type: 'attachment',
        attachment: {
          type: 'prompt_snapshot',
          systemPrompt: ['System prompt'],
          contextRendering: 'future',
        },
      },
    },
    {
      description: 'prompt snapshot with only some rendering flags',
      diagnosticKind: 'attachment/prompt_snapshot',
      record: {
        type: 'attachment',
        attachment: {
          type: 'prompt_snapshot',
          systemPrompt: ['System prompt'],
          cliPrefix: 'CLI prefix',
          tools: [],
          systemTurns: true,
        },
      },
    },
    {
      description: 'prompt snapshot with a non-boolean rendering flag',
      diagnosticKind: 'attachment/prompt_snapshot',
      record: {
        type: 'attachment',
        attachment: {
          type: 'prompt_snapshot',
          systemPrompt: ['System prompt'],
          cliPrefix: 'CLI prefix',
          tools: [],
          ...PROMPT_SNAPSHOT_RENDERING_FLAGS,
          inlineTools: 'future',
        },
      },
    },
    {
      description: 'unclassified unrendered attachment',
      diagnosticKind: 'attachment',
      record: {
        type: 'attachment',
        attachment: { type: 'future_attachment', content: 'unknown content' },
      },
    },
    {
      description: 'nonempty ATIS latch',
      diagnosticKind: 'atis-latch',
      record: {
        type: 'atis-latch',
        atis: 'future-state',
        sessionId: 'session-1',
      },
    },
    {
      description: 'local command without content',
      diagnosticKind: 'system',
      record: { type: 'system', subtype: 'local_command' },
    },
    {
      description: 'local command with empty content',
      diagnosticKind: 'system',
      record: { type: 'system', subtype: 'local_command', content: '' },
    },
    {
      description: 'unclassified system event',
      diagnosticKind: 'system',
      record: { type: 'system', subtype: 'future_event', content: 'text' },
    },
    {
      description: 'unclassified progress event',
      diagnosticKind: 'unrecognized record',
      record: { type: 'progress' },
    },
    {
      description: 'record whose type only shares an ignored prefix',
      diagnosticKind: 'unrecognized record',
      record: { type: 'api-request-foo', sessionId: 'session-1' },
    },
    {
      description: 'record with a null type',
      diagnosticKind: 'unrecognized record',
      record: { type: null },
    },
    {
      description: 'record typed as an inherited Object property',
      diagnosticKind: 'unrecognized record',
      record: { type: 'constructor' },
    },
    {
      description: 'record typed as the prototype property name',
      diagnosticKind: 'unrecognized record',
      record: { type: '__proto__' },
    },
    {
      description: 'malformed ATIS latch with an extra field',
      diagnosticKind: 'atis-latch',
      record: {
        type: 'atis-latch',
        atis: '',
        sessionId: 'session-1',
        extra: true,
      },
    },
    {
      description: 'malformed ATIS latch without a session',
      diagnosticKind: 'atis-latch',
      record: { type: 'atis-latch', atis: '' },
    },
    {
      description: 'malformed ATIS latch with a non-string session',
      diagnosticKind: 'atis-latch',
      record: { type: 'atis-latch', atis: '', sessionId: 42 },
    },
    {
      description: 'system event without a subtype',
      diagnosticKind: 'system',
      record: { type: 'system' },
    },
    {
      description: 'record with a non-object attachment',
      diagnosticKind: 'attachment',
      record: { type: 'attachment', attachment: 'environment' },
    },
    {
      description: 'rendered record with an unsafe attachment type',
      diagnosticKind: 'attachment',
      record: {
        type: 'attachment',
        attachment: { type: 'Bad Type' },
        rendered: [{ content: 'Rendered context' }],
      },
    },
  ]) {
    it(`classifies a ${description} as incomplete`, async () => {
      const evidence = await nativeEvidence(
        [
          JSON.stringify(record),
          JSON.stringify({
            type: 'user',
            sessionId: 'session-1',
            message: { content: 'Do the task' },
          }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'session-1',
            message: { content: 'Done' },
          }),
        ].join('\n'),
      );

      assert.deepEqual(evidence, {
        kind: 'unavailable',
        reason: {
          code: 'source_incomplete',
          message: `Claude session evidence could not be normalized safely (${diagnosticKind} at line 1).`,
        },
      });
    });
  }

  it('ignores meta user records before validating their conversation blocks', async () => {
    const evidence = await nativeEvidence(
      [
        JSON.stringify({
          type: 'user',
          isMeta: true,
          sessionId: 'session-1',
          message: { content: [{ type: 'future-meta-block' }] },
        }),
        JSON.stringify({
          type: 'user',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: 'Done' },
        }),
      ].join('\n'),
    );

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    const trajectory = parseAtifTrajectory(evidence.trajectory);
    assert.deepEqual(
      trajectory.steps.map(({ source, message }) => ({ source, message })),
      [
        { source: 'user', message: 'Do the task' },
        { source: 'agent', message: 'Done' },
      ],
    );
    assert.deepEqual(evidence.warnings, []);
  });

  it('classifies sidechain records as incomplete primary-session evidence', async () => {
    const evidence = await nativeEvidence(
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        sessionId: 'session-1',
        message: { content: 'Subagent response' },
      }),
    );

    assert.deepEqual(evidence, {
      kind: 'unavailable',
      reason: {
        code: 'source_incomplete',
        message: 'Claude session evidence could not be normalized safely.',
      },
    });
  });

  for (const { description, records, reason } of [
    {
      description: 'a record without a type',
      records: [{ sessionId: 'session-1' }],
      reason: {
        code: 'source_incomplete',
        message: 'Claude session evidence could not be normalized safely.',
      },
    },
    {
      description: 'compaction before a sidechain',
      records: [
        {
          type: 'system',
          subtype: 'compact_boundary',
          isSidechain: true,
          sessionId: 'session-1',
        },
      ],
      reason: {
        code: 'source_incomplete',
        message:
          'Claude compaction may replace earlier turns; complete conversation coverage cannot be established (system/compact_boundary at line 1).',
      },
    },
    {
      description: 'a sidechain before another session',
      records: [
        { type: 'assistant', isSidechain: true, sessionId: 'other-session' },
      ],
      reason: {
        code: 'source_incomplete',
        message: 'Claude session evidence could not be normalized safely.',
      },
    },
    {
      description: 'another session before an unknown type',
      records: [{ type: 'progress', sessionId: 'other-session' }],
      reason: {
        code: 'source_invalid',
        message:
          'Claude session evidence could not be normalized safely (session identity mismatch at line 1).',
      },
    },
    {
      description: 'an ignored record from another session',
      records: [{ type: 'tools-used', sessionId: 'other-session' }],
      reason: {
        code: 'source_invalid',
        message:
          'Claude session evidence could not be normalized safely (session identity mismatch at line 1).',
      },
    },
    {
      description: 'an earlier unsupported block before a later unknown type',
      records: [
        {
          type: 'user',
          sessionId: 'session-1',
          message: { content: [{ type: 'future-block' }] },
        },
        { type: 'progress', sessionId: 'session-1' },
      ],
      reason: {
        code: 'source_incomplete',
        message: 'Claude session evidence could not be normalized safely.',
      },
    },
  ]) {
    it(`reports ${description} as the reason a session fails`, async () => {
      assert.deepEqual(
        await nativeEvidence(
          records.map((record) => JSON.stringify(record)).join('\n'),
        ),
        { kind: 'unavailable', reason },
      );
    });
  }

  it('preserves multiple tool-result records on their preceding agent step', async () => {
    const evidence = await nativeEvidence(
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'session-1',
          message: {
            content: [
              { type: 'thinking', thinking: 'Use both tools.' },
              {
                type: 'tool_use',
                id: 'call-1',
                name: 'Read',
                input: { path: 'a.txt' },
              },
              {
                type: 'tool_use',
                id: 'call-2',
                name: 'Write',
                input: { path: 'b.txt' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'session-1',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'unrelated-call',
                name: 'Edit',
                input: { path: 'unrelated.txt' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          isMeta: true,
          sessionId: 'session-1',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call-1',
                content: 'read output',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          sessionId: 'session-1',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call-2',
                content: 'write output',
                is_error: true,
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'session-1',
          message: { content: 'Done' },
        }),
      ].join('\n'),
    );

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    const trajectory = parseAtifTrajectory(evidence.trajectory);
    const toolStep = trajectory.steps[1];
    assert.ok(toolStep?.source === 'agent');
    assert.equal(toolStep.reasoning_content, 'Use both tools.');
    assert.deepEqual(toolStep.tool_calls, [
      {
        tool_call_id: 'call-1',
        function_name: 'Read',
        arguments: { path: 'a.txt' },
      },
      {
        tool_call_id: 'call-2',
        function_name: 'Write',
        arguments: { path: 'b.txt' },
      },
    ]);
    assert.equal(trajectory.session_id, 'session-1');
    assert.deepEqual(toolStep?.observation?.results, [
      { source_call_id: 'call-1', content: 'read output' },
      {
        source_call_id: 'call-2',
        content: 'write output',
        extra: { is_error: true },
      },
    ]);
    assert.equal(trajectory.steps[2]?.observation, undefined);
    assert.equal(trajectory.steps[3]?.message, 'Done');
    assert.deepEqual(evidence.warnings, []);
  });

  it('omits impossible native timestamps without discarding the session', async () => {
    const evidence = await nativeEvidence(
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2025-02-30T00:00:00Z',
          sessionId: 'session-1',
          message: { content: 'Do the task' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2025-03-01T00:00:00Z',
          sessionId: 'session-1',
          message: { content: 'Done' },
        }),
      ].join('\n'),
    );

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    const trajectory = parseAtifTrajectory(evidence.trajectory);
    assert.equal(trajectory.steps[0]?.timestamp, undefined);
    assert.equal(trajectory.steps[1]?.timestamp, '2025-03-01T00:00:00Z');
    assert.deepEqual(evidence.warnings, [
      {
        code: 'value_omitted',
        message: 'An invalid Claude timestamp was omitted.',
        path: 'line:1',
      },
    ]);
  });

  it('warns when a native record lacks a field the conversion fills in', async () => {
    const evidence = await conversationEvidence([
      { type: 'assistant', sessionId: 'session-1', message: {} },
      {
        type: 'assistant',
        sessionId: 'session-1',
        message: { content: [{ type: 'tool_use', name: 'Read' }] },
      },
      {
        type: 'user',
        sessionId: 'session-1',
        message: { content: [{ type: 'tool_result' }] },
      },
    ]);

    if (evidence.kind !== 'available') {
      throw new Error('Expected available Claude evidence.');
    }
    assert.deepEqual(evidence.warnings, [
      {
        code: 'value_omitted',
        message: 'A Claude assistant record had no content.',
        path: 'line:2',
      },
      {
        code: 'value_omitted',
        message:
          'A Claude tool call had no identity; a synthetic one was assigned.',
        path: 'line:3',
      },
      {
        code: 'value_omitted',
        message: 'A Claude tool call had no input.',
        path: 'line:3',
      },
      {
        code: 'value_omitted',
        message: 'A Claude tool result did not identify its tool call.',
        path: 'line:4',
      },
      {
        code: 'value_omitted',
        message: 'A Claude tool result had no content.',
        path: 'line:4',
      },
    ]);
  });
});
