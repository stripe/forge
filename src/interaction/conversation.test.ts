import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { AgentSession, AgentTurn } from '../contracts/agent.ts';
import { AvaRolePlayer } from './ava.ts';
import type {
  InteractionCompletionInvoker,
  InteractionCompletionRequest,
} from './completion.ts';
import {
  type ConversationTurn,
  runConversation,
  snapshotAgentToolCalls,
} from './conversation.ts';
import { AVA_STOP_SENTINEL } from './prompt.ts';

it('snapshots tool results so later adapter mutation cannot rewrite evidence', () => {
  const result = { content: 'original', isError: false };
  const calls = snapshotAgentToolCalls([{ name: 'Read', result }]);
  result.content = 'changed';
  result.isError = true;
  assert.deepEqual(calls[0]?.result, { content: 'original', isError: false });
  assert.ok(Object.isFrozen(calls[0]?.result));
});

it('bounds snapshotted results without splitting an emoji', () => {
  const prefixLength = 1_048_576;
  const original = `${'x'.repeat(prefixLength - 1)}😀${'x'.repeat(100)}`;
  const [call] = snapshotAgentToolCalls([
    {
      name: 'Read',
      result: { content: original, isError: true },
    },
  ]);
  assert.equal(call!.result!.content, 'x'.repeat(prefixLength - 1));
  assert.equal(call!.result!.truncated, true);
  assert.equal(call!.result!.isError, true);
  const exact = 'x'.repeat(1_048_576);
  assert.deepEqual(
    snapshotAgentToolCalls([{ name: 'Read', result: { content: exact } }])[0]!
      .result,
    { content: exact },
  );
});

function initialResponse(
  descriptions: readonly string[],
  message: string,
): string {
  return JSON.stringify({
    user_needs: descriptions.map((description) => ({
      description,
      acceptance: 'The requested outcome is complete.',
    })),
    message,
  });
}

function continuationResponse(
  remainingNeedIds: readonly string[],
  message: string,
): string {
  return JSON.stringify({ remaining_need_ids: remainingNeedIds, message });
}

function completions(...steps: Array<string | Error>): {
  readonly calls: InteractionCompletionRequest[];
  readonly invoke: InteractionCompletionInvoker;
} {
  const calls: InteractionCompletionRequest[] = [];
  let index = 0;
  return {
    calls,
    async invoke(request) {
      calls.push(request);
      const step = steps[Math.min(index, steps.length - 1)];
      index += 1;
      if (step instanceof Error) throw step;
      if (step === undefined) throw new Error('No completion was scripted.');
      return {
        content: step,
        stopReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      };
    },
  };
}

function session(turns: readonly AgentTurn[]): {
  readonly sent: Array<{ message: string; signal: AbortSignal }>;
  readonly value: AgentSession;
} {
  const pending = [...turns];
  const sent: Array<{ message: string; signal: AbortSignal }> = [];
  return {
    sent,
    value: {
      async send(message, options) {
        sent.push({ message, signal: options.signal });
        const turn = pending.shift();
        if (!turn) throw new Error('No agent turn was scripted.');
        return turn;
      },
      sessionId: () => 'persistent-session',
    },
  };
}

const noRetryWait = {
  waitBeforeRetry: async (): Promise<void> => undefined,
};

describe('runConversation', () => {
  it('uses one persistent session, aggregates cost, and returns stable completed turns', async () => {
    const needs = [
      'Understand the desired checkout experience',
      'Confirm the implementation was verified',
    ];
    const completion = completions(
      initialResponse(needs, 'How should checkout work?'),
      continuationResponse(['need_2'], 'How did you verify it?'),
      continuationResponse([], 'Closing prose is discarded.'),
    );
    const controller = new AbortController();
    const toolInput = { path: 'answer.txt', details: { labels: ['original'] } };
    const agent = session([
      {
        text: 'I implemented Checkout.',
        sessionId: 'persistent-session',
        toolCalls: [{ id: 'call-1', name: 'Write', input: toolInput }],
        costUsd: 1,
      },
      {
        text: 'I ran the verification.',
        sessionId: 'persistent-session',
        toolCalls: [],
        costUsd: 2,
      },
    ]);
    const ava = new AvaRolePlayer(
      { task: 'Add Checkout', signal: controller.signal },
      completion.invoke,
    );
    const events: string[] = [];
    const validatedSnapshots: Array<readonly ConversationTurn[]> = [];

    const result = await runConversation({
      session: agent.value,
      ava,
      maxTurns: 4,
      signal: controller.signal,
      onAvaStart: (turn) => events.push(`ava-start:${turn}`),
      onAvaResponse: (turn) => events.push(`ava-response:${turn}`),
      onTurn: (turn) => events.push(`agent-start:${turn}`),
      onResponse: (turn) => events.push(`agent-response:${turn}`),
      validateCompletedTurns: (turns) => validatedSnapshots.push(turns),
    });

    assert.equal(result.stopReason, 'task_complete');
    assert.equal(result.totalCostUsd, 3);
    assert.equal(result.failure, null);
    assert.equal(agent.sent.length, 2);
    assert.deepEqual(
      agent.sent.map(({ message }) => message),
      ['How should checkout work?', 'How did you verify it?'],
    );
    assert.ok(agent.sent.every(({ signal }) => signal === controller.signal));
    assert.deepEqual(events, [
      'ava-start:1',
      'ava-response:1',
      'agent-start:1',
      'agent-response:1',
      'ava-start:2',
      'ava-response:2',
      'agent-start:2',
      'agent-response:2',
      'ava-start:3',
      'ava-response:3',
    ]);
    assert.deepEqual(result.avaAudit, {
      needs: [
        {
          id: 'need_1',
          description: needs[0],
          acceptance: 'The requested outcome is complete.',
        },
        {
          id: 'need_2',
          description: needs[1],
          acceptance: 'The requested outcome is complete.',
        },
      ],
      decisions: [
        {
          sequence: 1,
          afterAgentTurn: null,
          message: 'How should checkout work?',
          stop: false,
          remainingNeedIds: ['need_1', 'need_2'],
          focusNeedId: 'need_1',
          codingAgentInvoked: true,
          source: 'generated',
        },
        {
          sequence: 2,
          afterAgentTurn: 1,
          message: 'How did you verify it?',
          stop: false,
          remainingNeedIds: ['need_2'],
          focusNeedId: 'need_2',
          codingAgentInvoked: true,
          source: 'generated',
        },
        {
          sequence: 3,
          afterAgentTurn: 2,
          message: '',
          stop: true,
          remainingNeedIds: [],
          focusNeedId: null,
          codingAgentInvoked: false,
          source: 'generated',
        },
      ],
    });
    assert.deepEqual(result.turns, [
      {
        turn: 1,
        user: 'How should checkout work?',
        assistant: 'I implemented Checkout.',
        toolCalls: [
          {
            id: 'call-1',
            name: 'Write',
            input: { path: 'answer.txt', details: { labels: ['original'] } },
          },
        ],
      },
      {
        turn: 2,
        user: 'How did you verify it?',
        assistant: 'I ran the verification.',
        toolCalls: [],
      },
    ]);
    toolInput.path = 'mutated-after-completion.txt';
    toolInput.details.labels.push('adapter mutation');
    assert.deepEqual(result.turns[0]!.toolCalls[0]!.input, {
      path: 'answer.txt',
      details: { labels: ['original'] },
    });
    assert.deepEqual(
      validatedSnapshots.map((turns) => turns.length),
      [1, 2],
    );
    assert.deepEqual(validatedSnapshots[0], [result.turns[0]]);
    assert.ok(validatedSnapshots.every((turns) => Object.isFrozen(turns)));
    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.turns), true);
    assert.equal(Object.isFrozen(result.turns[0]!.toolCalls), true);
    assert.throws(() => {
      const input = result.turns[0]!.toolCalls[0]!.input as typeof toolInput;
      input.details.labels.push('observer mutation');
    }, TypeError);
    assert.equal(Object.isFrozen(result.avaAudit.needs), true);
    assert.equal(Object.isFrozen(result.avaAudit.needs![0]), true);
    assert.equal(Object.isFrozen(result.avaAudit.decisions), true);
    assert.equal(Object.isFrozen(result.avaAudit.decisions[0]), true);
    assert.equal(
      Object.isFrozen(result.avaAudit.decisions[0]!.remainingNeedIds),
      true,
    );
  });

  it('keeps actions private and retries only the decision after an observation', async () => {
    const signal = new AbortController().signal;
    const agent = session([
      {
        text: 'Here is your report.',
        sessionId: 'persistent-session',
        toolCalls: [],
      },
      {
        text: 'I fixed the dates.',
        sessionId: 'persistent-session',
        toolCalls: [],
      },
    ]);
    const completion = completions(
      initialResponse(['Get the June report'], 'Can I have the June report?'),
      continuationResponse([], ''),
    );
    const followUp = completions(
      'invalid',
      continuationResponse(['need_1'], 'Could you check the dates?'),
    );
    let actions = 0;
    const ava = new AvaRolePlayer(
      { task: 'Get the June report', signal },
      async (request, attempt, observations) => {
        if (observations[0]?.result === 'private: July') {
          return followUp.invoke(request, attempt);
        }
        if (request.messages.at(-1)?.content === 'Here is your report.') {
          return { toolCall: { name: 'readReport', input: 'dates' } };
        }
        return completion.invoke(request, attempt);
      },
      {
        ...noRetryWait,
        tools: [
          {
            name: 'readReport',
            async execute(input, actionSignal) {
              actions++;
              assert.equal(input, 'dates');
              assert.equal(actionSignal, signal);
              return 'private: July';
            },
          },
        ],
      },
    );
    const result = await runConversation({
      ava,
      session: agent.value,
      signal,
      maxTurns: 2,
    });

    assert.equal(followUp.calls.length, 2);
    assert.equal(actions, 1);
    assert.equal(result.stopReason, 'task_complete');
    assert.equal(result.avaAudit.decisions.length, 3);
    assert.deepEqual(
      agent.sent.map(({ message }) => message),
      ['Can I have the June report?', 'Could you check the dates?'],
    );
    assert.doesNotMatch(
      JSON.stringify([result, completion.calls, followUp.calls]),
      /readReport|private: July/,
    );
  });

  it('rejects an invalid turn budget before invoking either participant', async () => {
    const completion = completions(new Error('must not be called'));
    const agent = session([]);
    const signal = new AbortController().signal;
    let callbacks = 0;

    await assert.rejects(
      runConversation({
        session: agent.value,
        ava: new AvaRolePlayer(
          { task: 'Do the work', signal },
          completion.invoke,
        ),
        maxTurns: 0,
        signal,
        onAvaStart: () => {
          callbacks += 1;
        },
      }),
      { name: 'TypeError', message: 'maxTurns must be a positive integer.' },
    );
    assert.equal(completion.calls.length, 0);
    assert.equal(agent.sent.length, 0);
    assert.equal(callbacks, 0);
  });

  it('rejects a successful Ava response returned after cancellation before sending', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled during Ava', 'AbortError');
    const completion = completions(
      initialResponse(['Complete the requested work'], 'Please do the work.'),
    );
    const cancelAfterResponse: InteractionCompletionInvoker = async (
      request,
    ) => {
      const response = await completion.invoke(request);
      controller.abort(reason);
      return response;
    };
    const agent = session([]);
    const events: string[] = [];

    await assert.rejects(
      runConversation({
        session: agent.value,
        ava: new AvaRolePlayer(
          { task: 'Do the work', signal: controller.signal },
          cancelAfterResponse,
        ),
        maxTurns: 2,
        signal: controller.signal,
        onAvaStart: () => events.push('ava-start'),
        onAvaResponse: () => events.push('ava-response'),
        onTurn: () => events.push('agent-start'),
      }),
      (error: unknown) => error === reason,
    );
    assert.deepEqual(events, ['ava-start']);
    assert.equal(completion.calls.length, 1);
    assert.equal(completion.calls[0]!.signal, controller.signal);
    assert.equal(agent.sent.length, 0);
  });

  it('rejects a successful agent response returned after cancellation before recording it', async () => {
    const controller = new AbortController();
    const reason = new DOMException(
      'cancelled during agent send',
      'AbortError',
    );
    const completion = completions(
      initialResponse(['Complete the requested work'], 'Please do the work.'),
      continuationResponse([], 'Never assessed.'),
    );
    const agent = session([
      {
        text: 'Returned after cancellation.',
        sessionId: 'persistent-session',
        toolCalls: [],
      },
    ]);
    const cancelAfterSend: AgentSession = {
      sessionId: agent.value.sessionId,
      async send(message, options) {
        const response = await agent.value.send(message, options);
        controller.abort(reason);
        return response;
      },
    };
    const events: string[] = [];

    await assert.rejects(
      runConversation({
        session: cancelAfterSend,
        ava: new AvaRolePlayer(
          { task: 'Do the work', signal: controller.signal },
          completion.invoke,
        ),
        maxTurns: 2,
        signal: controller.signal,
        onAvaStart: () => events.push('ava-start'),
        onAvaResponse: () => events.push('ava-response'),
        onTurn: () => events.push('agent-start'),
        onResponse: () => events.push('agent-response'),
        validateCompletedTurns: () => events.push('validated'),
      }),
      (error: unknown) => error === reason,
    );
    assert.deepEqual(events, ['ava-start', 'ava-response', 'agent-start']);
    assert.equal(agent.sent.length, 1);
    assert.equal(agent.sent[0]!.signal, controller.signal);
    assert.equal(completion.calls.length, 1);
  });

  it('performs a final Ava assessment without exceeding maxTurns', async () => {
    const completion = completions(
      initialResponse(['Complete the requested work'], 'Please do the work.'),
      continuationResponse(['need_1'], 'This follow-up cannot be sent.'),
    );
    const signal = new AbortController().signal;
    const agent = session([
      {
        text: 'Still incomplete.',
        sessionId: 'persistent-session',
        toolCalls: [],
        costUsd: 0.5,
      },
    ]);

    const result = await runConversation({
      session: agent.value,
      ava: new AvaRolePlayer(
        { task: 'Do the work', signal },
        completion.invoke,
      ),
      maxTurns: 1,
      signal,
    });

    assert.equal(agent.sent.length, 1);
    assert.equal(completion.calls.length, 2);
    assert.equal(result.stopReason, 'max_turns');
    assert.deepEqual(result.avaAudit.decisions[1], {
      sequence: 2,
      afterAgentTurn: 1,
      message: '',
      stop: false,
      remainingNeedIds: ['need_1'],
      focusNeedId: null,
      codingAgentInvoked: false,
      source: 'generated',
    });
  });

  it('rejects a non-finite aggregate cost before returning a result', async () => {
    const completion = completions(
      initialResponse(['Complete the requested work'], 'Please start.'),
      continuationResponse(['need_1'], 'Please continue.'),
    );
    const signal = new AbortController().signal;
    const agent = session([
      {
        text: 'First response.',
        sessionId: 'persistent-session',
        toolCalls: [],
        costUsd: Number.MAX_VALUE,
      },
      {
        text: 'Second response.',
        sessionId: 'persistent-session',
        toolCalls: [],
        costUsd: Number.MAX_VALUE,
      },
    ]);

    await assert.rejects(
      runConversation({
        session: agent.value,
        ava: new AvaRolePlayer(
          { task: 'Do the work', signal },
          completion.invoke,
        ),
        maxTurns: 2,
        signal,
      }),
      /invalid total/,
    );
    assert.equal(agent.sent.length, 2);
  });

  it('records completion from the final assessment without another agent call', async () => {
    const completion = completions(
      initialResponse(['Complete the requested work'], 'Please do the work.'),
      continuationResponse([], 'Done.'),
    );
    const signal = new AbortController().signal;
    const agent = session([
      { text: 'Complete.', sessionId: 'persistent-session', toolCalls: [] },
    ]);

    const result = await runConversation({
      session: agent.value,
      ava: new AvaRolePlayer(
        { task: 'Do the work', signal },
        completion.invoke,
      ),
      maxTurns: 1,
      signal,
    });

    assert.equal(agent.sent.length, 1);
    assert.equal(result.stopReason, 'task_complete');
    assert.equal(result.totalCostUsd, null);
    assert.equal(result.avaAudit.decisions[1]!.stop, true);
    assert.equal(result.avaAudit.decisions[1]!.codingAgentInvoked, false);
  });

  it('keeps total cost unknown when a later completed turn supplies its cost', async () => {
    const completion = completions(
      initialResponse(['Complete the requested work'], 'Please start.'),
      continuationResponse(['need_1'], 'Please finish.'),
      continuationResponse([], ''),
    );
    const signal = new AbortController().signal;
    const agent = session([
      { text: 'Partial work.', sessionId: 'persistent-session', toolCalls: [] },
      {
        text: 'Complete.',
        sessionId: 'persistent-session',
        toolCalls: [],
        costUsd: 0.25,
      },
    ]);

    const result = await runConversation({
      session: agent.value,
      ava: new AvaRolePlayer(
        { task: 'Do the work', signal },
        completion.invoke,
      ),
      maxTurns: 2,
      signal,
    });

    assert.equal(result.stopReason, 'task_complete');
    assert.equal(result.turns.length, 2);
    assert.equal(result.totalCostUsd, null);
  });

  it('returns a classified role-player failure without another agent call', async () => {
    const completion = completions(
      initialResponse(['Complete the requested work'], 'Please do the work.'),
      new Error('gateway HTTP 400 using secret-token'),
    );
    const signal = new AbortController().signal;
    const agent = session([
      { text: 'Partial work.', sessionId: 'persistent-session', toolCalls: [] },
    ]);

    const result = await runConversation({
      session: agent.value,
      ava: new AvaRolePlayer(
        { task: 'Do the work', signal },
        completion.invoke,
        { ...noRetryWait, redactionSecrets: ['secret-token'] },
      ),
      maxTurns: 3,
      signal,
    });

    assert.equal(agent.sent.length, 1);
    assert.equal(result.stopReason, 'role_player_error');
    assert.deepEqual(result.failure, {
      status: 'role_player_error',
      errorType: 'request_error',
      attempts: 4,
      message: 'gateway HTTP 400 using [REDACTED]',
      explanation: 'Ava request failed after 4 attempts.',
    });
    assert.equal(result.avaAudit.decisions.at(-1)!.codingAgentInvoked, false);
    assert.deepEqual(result.avaAudit.decisions.at(-1)!.error, result.failure);
    assert.doesNotMatch(JSON.stringify(result), /secret-token/);
  });

  it('continues when generated messages overlap private text without retrying', async () => {
    const acceptance = 'The requested outcome is complete.';
    const completion = completions(
      initialResponse(
        ['Complete the access flow'],
        `Could you confirm: ${acceptance}`,
      ),
      continuationResponse(['need_1'], `Could you confirm: ${acceptance}`),
      continuationResponse([], ''),
    );
    const agent = session([
      {
        text: 'Here is the first part.',
        sessionId: 'persistent-session',
        toolCalls: [],
      },
      {
        text: 'Here is the rest.',
        sessionId: 'persistent-session',
        toolCalls: [],
      },
    ]);
    const signal = new AbortController().signal;
    const result = await runConversation({
      session: agent.value,
      ava: new AvaRolePlayer(
        { task: 'Explain the access flow.', signal },
        completion.invoke,
        noRetryWait,
      ),
      maxTurns: 3,
      signal,
    });

    assert.equal(result.stopReason, 'task_complete');
    assert.equal(result.failure, null);
    assert.equal(completion.calls.length, 3);
    const message = `Could you confirm: ${acceptance}`;
    assert.deepEqual(
      agent.sent.map(({ message }) => message),
      [message, message],
    );
    assert.deepEqual(completion.calls[1]!.messages, [
      { role: 'assistant', content: message },
      { role: 'user', content: 'Here is the first part.' },
    ]);
    assert.equal(result.turns.length, 2);
  });

  for (const response of [new Error('Completion unavailable.'), '{invalid']) {
    it(`records a zero-turn role-player failure for ${typeof response === 'string' ? 'invalid' : 'failed'} opening initialization`, async () => {
      const completion = completions(response);
      const agent = session([]);
      const signal = new AbortController().signal;
      const result = await runConversation({
        session: agent.value,
        ava: new AvaRolePlayer(
          {
            task: 'Do the work',
            initialPrompt: 'Please inspect the repository.',
            signal,
          },
          completion.invoke,
          noRetryWait,
        ),
        maxTurns: 3,
        signal,
      });

      assert.equal(agent.sent.length, 0);
      assert.deepEqual(result.turns, []);
      assert.equal(result.stopReason, 'role_player_error');
      assert.equal(
        result.failure?.errorType,
        typeof response === 'string' ? 'parse_error' : 'request_error',
      );
      const attempts = typeof response === 'string' ? 3 : 4;
      assert.equal(result.failure?.attempts, attempts);
      assert.equal(completion.calls.length, attempts);
      assert.equal(result.avaAudit.needs, null);
      assert.deepEqual(result.avaAudit.decisions[0], {
        sequence: 1,
        afterAgentTurn: null,
        message: '',
        source: 'configured_initial_prompt',
        stop: true,
        remainingNeedIds: null,
        focusNeedId: null,
        codingAgentInvoked: false,
        error: result.failure,
      });
    });
  }

  it('labels a failed generated opening as generated', async () => {
    const completion = completions(new Error('Completion unavailable.'));
    const signal = new AbortController().signal;
    const result = await runConversation({
      session: session([]).value,
      ava: new AvaRolePlayer(
        { task: 'Do the work', signal },
        completion.invoke,
        noRetryWait,
      ),
      maxTurns: 3,
      signal,
    });

    assert.equal(result.stopReason, 'role_player_error');
    assert.equal(result.avaAudit.decisions[0]!.source, 'generated');
  });

  it('preserves configured stop-sentinel behavior and validates completed turns', async () => {
    const completion = completions(new Error('Ava must not be called.'));
    const signal = new AbortController().signal;
    const agent = session([
      { text: 'Done.', sessionId: 'persistent-session', toolCalls: [] },
    ]);
    const validatedLengths: number[] = [];
    const result = await runConversation({
      session: agent.value,
      ava: new AvaRolePlayer(
        {
          task: 'Do the work',
          initialPrompt: `Finish this request.\n${AVA_STOP_SENTINEL}`,
          signal,
        },
        completion.invoke,
        noRetryWait,
      ),
      maxTurns: 3,
      signal,
      validateCompletedTurns: (turns) => validatedLengths.push(turns.length),
    });

    assert.equal(completion.calls.length, 0);
    assert.equal(agent.sent.length, 1);
    assert.equal(agent.sent[0]!.message, 'Finish this request.');
    assert.equal(result.stopReason, 'task_complete');
    assert.equal(result.avaAudit.needs, null);
    assert.equal(result.avaAudit.decisions[0]!.remainingNeedIds, null);
    assert.deepEqual(validatedLengths, [1]);
  });

  it('stops before another Ava decision when completed-turn validation fails', async () => {
    const completion = completions(
      initialResponse(['Complete the requested work'], 'Please do the work.'),
      continuationResponse([], 'Never reached.'),
    );
    const signal = new AbortController().signal;
    const agent = session([
      { text: 'Response.', sessionId: 'persistent-session', toolCalls: [] },
    ]);

    await assert.rejects(
      runConversation({
        session: agent.value,
        ava: new AvaRolePlayer(
          { task: 'Do the work', signal },
          completion.invoke,
        ),
        maxTurns: 3,
        signal,
        validateCompletedTurns: () => {
          throw new Error('turn limit exceeded');
        },
      }),
      /turn limit exceeded/,
    );
    assert.equal(agent.sent.length, 1);
    assert.equal(completion.calls.length, 1);
  });
});
