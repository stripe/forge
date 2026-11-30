import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it, vi } from 'vitest';
import { criterionJudgment } from '../../test/fixtures/criterionJudgment.ts';
import type {
  AgentAdapter,
  AgentNativeEvidenceResult,
} from '../contracts/agent.ts';
import type {
  RunArtifact,
  RunArtifactStore,
  RunArtifactTransaction,
} from '../contracts/artifacts.ts';
import type { ForgeComposition } from '../contracts/composition.ts';
import { credentialReference } from '../contracts/credentials.ts';
import type { RunInputProvider } from '../contracts/inputs.ts';
import type { RunEvent } from '../contracts/observability.ts';
import type {
  PreparedRuntime,
  RuntimeAdapter,
  SealedRuntime,
} from '../contracts/runtime.ts';
import { createAttemptDiagnosticsStore } from '../diagnostics/localStore.ts';
import { attemptDiagnosticsIdentity } from '../diagnostics/model.ts';
import type { ResolvedRunPlanV1 } from '../model/types.ts';
import {
  createArtifactStore,
  parseRunResult,
  verifyCompletedRun,
} from '../results/index.ts';
import { createOwnedWorkspace } from '../runtime/workspace.ts';
import { createSetupExecutorWithHandlers } from '../setup/executor.ts';
import type {
  SetupExecutionContext,
  SetupStepHandler,
} from '../setup/types.ts';
import { createScriptedCompletionProvider } from '../testing/completionProvider.ts';
import { FORGE_BUILD_IDENTITY, FORGE_VERSION } from '../version.ts';
import { ForgeExecutionError } from './errors.ts';
import {
  executeEval,
  executeEvalWithTestHooks,
  preflightEval,
} from './execute.ts';

const roots: string[] = [];
const SECRET = 'sk-ant-test-secret-value';
const RAW_NATIVE_SESSION = `{"type":"system","credential":"${SECRET}"}\n`;

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe('executeEval', () => {
  it('commits the transcript when a third-party adapter returns malformed usage', async () => {
    const fixture = await executionFixture();
    const store = createArtifactStore({
      root: path.join(fixture.root, 'artifacts'),
    });
    const composition = fixture.composition(store);
    const agent = composition.agents.get('claude-code')!;
    const observed: RunEvent[] = [];
    const completed = await executeEval({
      runId: 'malformed-usage',
      plan: fixture.plan,
      composition: {
        ...composition,
        observer: {
          observe(event) {
            observed.push(event);
          },
        },
        agents: new Map([
          [
            agent.id,
            {
              ...agent,
              async openSession(context) {
                const session = await agent.openSession(context);
                return {
                  ...session,
                  async send(message, options) {
                    const turn = await session.send(message, options);
                    return {
                      ...turn,
                      usage: {
                        input_tokens: 1.5,
                        cached_input_tokens: 0,
                        output_tokens: 3,
                        reasoning_tokens: null,
                      },
                    };
                  },
                };
              },
            },
          ],
        ]),
      },
    });
    const verified = await verifyCompletedRun(completed.location);
    assert.deepEqual(verified.result.agent.usage, {
      input_tokens: null,
      cached_input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
    });
    assert.equal(verified.result.agent.estimated_cost_usd, null);
    assert.match(
      verified.result.agent.pricing_version!,
      /^sha256:[0-9a-f]{64}$/,
    );
    assert.equal(verified.result.agent.session_id, 'canonical-session');
    assert.equal(
      observed.filter((event) => event.type === 'agent_usage').length,
      1,
    );
    assert.equal(
      verified.result.evaluation.status,
      completed.result.evaluation.status,
    );
  });

  it('commits refusal warnings through native-evidence fallback without changing scores', async () => {
    const fixture = await executionFixture();
    const composition = fixture.composition(
      createArtifactStore({ root: path.join(fixture.root, 'refusals') }),
    );
    const original = composition.agents.get('claude-code')!;
    for (const [index, observation] of [
      { state: 'available', count: 2 },
      { state: 'unavailable', reason: 'source_invalid' },
      { state: 'available', count: -1 },
    ].entries()) {
      const completed = await executeEval({
        runId: `refusals-${index}`,
        plan: fixture.plan,
        composition: {
          ...composition,
          agents: new Map([
            [
              original.id,
              {
                ...original,
                async collectEvidence() {
                  return {
                    kind: 'unavailable',
                    reason: {
                      code: 'source_incomplete',
                      message: 'Synthetic normalization gap.',
                    },
                    mcpToolRefusals: observation,
                  } as AgentNativeEvidenceResult;
                },
              },
            ],
          ]),
        },
      });
      const expected =
        index === 0
          ? { state: 'available', count: 2 }
          : { state: 'unavailable', reason: 'source_invalid' };
      assert.deepEqual(
        completed.result.warnings[0]?.mcp_tool_refusals,
        expected,
      );
      assert.equal(
        completed.result.evidence.provenance.source.kind,
        'driver_fallback',
      );
      assert.equal(completed.result.evaluation.status, 'passed');
      assert.deepEqual(
        (await verifyCompletedRun(completed.location)).result.warnings,
        completed.result.warnings,
      );
      for (const invalid of [
        { state: 'available', count: -1 },
        { state: 'unavailable', reason: 'unknown' },
        { state: 'available', count: 1, extra: true },
      ]) {
        const changed = structuredClone(completed.result);
        Object.assign(changed.warnings[0]!, { mcp_tool_refusals: invalid });
        assert.throws(() => parseRunResult(changed));
      }
    }
  });

  it.each([false, true])(
    'gives evidence and judging a fresh allowance only in split-budget plans (%s)',
    async (split) => {
      const fixture = await executionFixture();
      const composition = fixture.composition(
        createArtifactStore({ root: fixture.root }),
      );
      const agent = composition.agents.get('claude-code')!;
      const plan = judgedPlan(fixture.plan, split);
      const delayedPhases = new Set<string>();
      let runSignal: AbortSignal | undefined;
      const judge = createScriptedCompletionProvider({
        responses: [
          async (request) => {
            await vi.advanceTimersByTimeAsync(400);
            assert.equal(request.signal.aborted, !split);
            return judgment();
          },
        ],
      });
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });
      try {
        const execution = executeEval({
          runId: 'budget-boundary',
          plan,
          composition: {
            ...composition,
            artifactStore: {
              async begin(runId) {
                await vi.advanceTimersByTimeAsync(10);
                assert.equal(runSignal!.aborted, false);
                return composition.artifactStore.begin(runId);
              },
            },
            completionProviders: new Map([[judge.provider.id, judge.provider]]),
            attemptDiagnosticsStore: {
              async read() {
                return undefined;
              },
              async write(snapshot) {
                const phase = snapshot.location?.phase;
                if (phase !== undefined && !delayedPhases.has(phase)) {
                  delayedPhases.add(phase);
                  await vi.advanceTimersByTimeAsync(750);
                }
                return { ...snapshot, revision: 1 };
              },
            },
            runtime: {
              ...composition.runtime,
              async prepare(context) {
                runSignal = context.signal;
                const runtime = await composition.runtime.prepare(context);
                return {
                  ...runtime,
                  async quiesce() {
                    await vi.advanceTimersByTimeAsync(50);
                    return runtime.quiesce();
                  },
                };
              },
            },
            agents: new Map([
              [
                agent.id,
                {
                  ...agent,
                  async openSession(context) {
                    const session = await agent.openSession(context);
                    return {
                      ...session,
                      async send(message, options) {
                        await vi.advanceTimersByTimeAsync(900);
                        return session.send(message, options);
                      },
                    };
                  },
                  async collectEvidence(context) {
                    await vi.advanceTimersByTimeAsync(80);
                    assert.equal(context.signal.aborted, !split);
                    return agent.collectEvidence(context);
                  },
                },
              ],
            ]),
          },
        });
        if (split) {
          const completed = await execution;
          assert.equal(completed.result.evaluation.status, 'passed');
          assert.equal(judge.calls.length, 1);
          await verifyCompletedRun(completed.location);
          const savedPlan = JSON.parse(
            await fs.readFile(
              path.join(completed.location, 'plan.json'),
              'utf8',
            ),
          );
          assert.equal(savedPlan.limits.evaluation_timeout_ms, 500);
        } else {
          await assert.rejects(execution, (error: unknown) => {
            assert.ok(error instanceof ForgeExecutionError);
            assert.equal(error.phase, 'evidence');
            assert.match(
              error.diagnostic!.message,
              /Run timeout of 1000ms exceeded during evidence/,
            );
            return true;
          });
          assert.equal(judge.calls.length, 0);
        }
        assert.equal(fixture.calls.at(-1), 'runtime:dispose');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['evidence', 'evaluation', 'checks', 'contributor'] as const)(
    'bounds stalled %s work and retains timeout or caller cancellation through cleanup',
    async (phase) => {
      const failurePhase =
        phase === 'checks'
          ? 'evaluation'
          : phase === 'contributor'
            ? 'artifact_stage'
            : phase;
      for (const cancelled of [false, true]) {
        const fixture = await executionFixture();
        const composition = fixture.composition(inertStore());
        const agent = composition.agents.get('claude-code')!;
        const controller = new AbortController();
        const plan = judgedPlan(fixture.plan, true);
        const snapshots: import('../diagnostics/model.ts').AttemptDiagnosticsSnapshot[] =
          [];
        let operationSignal: AbortSignal | undefined;
        const stall = async (signal: AbortSignal) => {
          operationSignal = signal;
          await vi.advanceTimersByTimeAsync(cancelled ? 10 : 500);
          if (cancelled) controller.abort('private caller detail');
          return new Promise<never>(() => undefined);
        };
        const judge = createScriptedCompletionProvider({
          responses: [
            (request) =>
              phase === 'evaluation' ? stall(request.signal) : judgment(),
          ],
        });
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        });
        try {
          await assert.rejects(
            executeEval({
              runId: 'stalled-phase',
              plan,
              signal: controller.signal,
              composition: {
                ...composition,
                completionProviders: new Map([
                  [judge.provider.id, judge.provider],
                ]),
                contributors:
                  phase === 'contributor'
                    ? [
                        {
                          id: 'stalled',
                          contribute: ({ signal }) => stall(signal),
                        },
                        {
                          id: 'unreachable',
                          async contribute() {
                            assert.fail('Later contributors must not run.');
                          },
                        },
                      ]
                    : [],
                attemptDiagnosticsStore: {
                  async read() {
                    return undefined;
                  },
                  async write(snapshot) {
                    snapshots.push(snapshot);
                    return { ...snapshot, revision: snapshots.length };
                  },
                },
                runtime: {
                  ...composition.runtime,
                  async prepare(context) {
                    const runtime = await composition.runtime.prepare(context);
                    return {
                      ...runtime,
                      async quiesce() {
                        const sealed = await runtime.quiesce();
                        if (phase !== 'checks') return sealed;
                        return {
                          ...sealed,
                          workspace: {
                            ...sealed.workspace,
                            inspect: () => stall(context.signal),
                            listFiles: () => Promise.resolve([]),
                          },
                        };
                      },
                      async dispose() {
                        assert.equal(operationSignal!.aborted, true);
                        await vi.advanceTimersByTimeAsync(2000);
                        controller.abort('late cancellation');
                        await runtime.dispose();
                        throw new Error('private cleanup detail');
                      },
                    };
                  },
                },
                agents: new Map([
                  [
                    agent.id,
                    {
                      ...agent,
                      collectEvidence: (context) =>
                        phase === 'evidence'
                          ? stall(context.signal)
                          : agent.collectEvidence(context),
                    },
                  ],
                ]),
              },
            }),
            (error: unknown) => {
              assert.ok(error instanceof ForgeExecutionError);
              assert.equal(error.code, 'aborted');
              assert.equal(error.phase, failurePhase);
              assert.equal(
                error.diagnostic!.reason,
                cancelled ? 'cancelled' : 'timeout',
              );
              assert.match(
                error.diagnostic!.message,
                cancelled
                  ? /Caller cancellation/
                  : /Evaluation timeout of 500ms exceeded during/,
              );
              assert.doesNotMatch(
                error.diagnostic!.message,
                /private|late cancellation/,
              );
              return true;
            },
          );
          const saved = snapshots.at(-1)!;
          assert.equal(saved.primary_failure!.phase, failurePhase);
          assert.equal(
            saved.primary_failure!.reason,
            cancelled ? 'cancelled' : 'timeout',
          );
          assert.deepEqual(saved.cleanup_failures, ['runtime_dispose_failed']);
          assert.ok(saved.timing.finished_at);
          assert.equal(fixture.calls.at(-1), 'runtime:dispose');
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  it.each(['begin', 'write', 'runtime_dispose', 'result_commit'] as const)(
    'does not commit when the evaluation budget expires during %s',
    async (stage) => {
      const fixture = await executionFixture();
      const composition = fixture.composition(inertStore());
      let writes = 0;
      let commits = 0;
      let rollbacks = 0;
      let disposals = 0;
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });
      try {
        await assert.rejects(
          executeEval({
            runId: 'finalization-timeout',
            plan: {
              ...fixture.plan,
              limits: { run_timeout_ms: 1000, evaluation_timeout_ms: 500 },
            },
            composition: {
              ...composition,
              observer: {
                async observe(event) {
                  if (
                    stage === 'result_commit' &&
                    event.type === 'phase_started' &&
                    event.phase === stage
                  )
                    await vi.advanceTimersByTimeAsync(500);
                },
              },
              artifactStore: {
                async begin() {
                  if (stage === 'begin') await vi.advanceTimersByTimeAsync(500);
                  return {
                    async write() {
                      writes++;
                      if (stage === 'write')
                        await vi.advanceTimersByTimeAsync(500);
                    },
                    async commit() {
                      commits++;
                      assert.fail('An expired budget must prevent commit.');
                    },
                    async rollback() {
                      rollbacks++;
                    },
                  };
                },
              },
              runtime: {
                ...composition.runtime,
                async prepare(context) {
                  const runtime = await composition.runtime.prepare(context);
                  return {
                    ...runtime,
                    async dispose() {
                      disposals++;
                      if (stage === 'runtime_dispose')
                        await vi.advanceTimersByTimeAsync(500);
                      await runtime.dispose();
                    },
                  };
                },
              },
            },
          }),
          (error: unknown) => {
            assert.ok(error instanceof ForgeExecutionError);
            const phase =
              stage === 'begin' || stage === 'write' ? 'artifact_stage' : stage;
            assert.equal(error.phase, phase);
            assert.equal(error.diagnostic!.reason, 'timeout');
            assert.match(
              error.diagnostic!.message,
              new RegExp(
                `Evaluation timeout of 500ms exceeded during ${phase}`,
              ),
            );
            return true;
          },
        );
        assert.equal(commits, 0);
        assert.equal(rollbacks, 1);
        assert.equal(disposals, 1);
        if (stage === 'begin') assert.equal(writes, 0);
        if (stage === 'write') assert.equal(writes, 1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('awaits an atomic commit already in progress when the budget expires', async () => {
    const fixture = await executionFixture();
    const store = createArtifactStore({ root: fixture.root });
    let rollbacks = 0;
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    try {
      const completed = await executeEval({
        runId: 'atomic-commit',
        plan: {
          ...fixture.plan,
          limits: { run_timeout_ms: 1000, evaluation_timeout_ms: 500 },
        },
        composition: fixture.composition({
          async begin(runId) {
            const transaction = await store.begin(runId);
            return {
              write: (artifact) => transaction.write(artifact),
              async commit(result) {
                await vi.advanceTimersByTimeAsync(600);
                return transaction.commit(result);
              },
              async rollback() {
                rollbacks++;
                await transaction.rollback();
              },
            };
          },
        }),
      });
      assert.equal(completed.result.evaluation.status, 'passed');
      assert.equal(rollbacks, 0);
      await verifyCompletedRun(completed.location);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['interaction', 'quiesce'] as const)(
    'does not renew a run budget that expired during %s',
    async (phase) => {
      const fixture = await executionFixture();
      const composition = fixture.composition(inertStore());
      const agent = composition.agents.get('claude-code')!;
      const judge = createScriptedCompletionProvider({
        responses: [judgment()],
      });
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });
      try {
        await assert.rejects(
          executeEval({
            runId: 'expired-before-switch',
            plan: judgedPlan(fixture.plan, true),
            composition: {
              ...composition,
              completionProviders: new Map([
                [judge.provider.id, judge.provider],
              ]),
              runtime: {
                ...composition.runtime,
                async prepare(context) {
                  const runtime = await composition.runtime.prepare(context);
                  return {
                    ...runtime,
                    async quiesce() {
                      if (phase === 'quiesce')
                        await vi.advanceTimersByTimeAsync(1000);
                      return runtime.quiesce();
                    },
                  };
                },
              },
              agents: new Map([
                [
                  agent.id,
                  {
                    ...agent,
                    async openSession(context) {
                      const session = await agent.openSession(context);
                      if (phase === 'interaction')
                        await vi.advanceTimersByTimeAsync(1000);
                      return session;
                    },
                  },
                ],
              ]),
            },
          }),
          (error: unknown) => {
            assert.ok(error instanceof ForgeExecutionError);
            assert.equal(error.phase, phase);
            assert.match(
              error.diagnostic!.message,
              new RegExp(`Run timeout of 1000ms exceeded during ${phase}`),
            );
            return true;
          },
        );
        assert.equal(judge.calls.length, 0);
        assert.equal(fixture.calls.at(-1), 'runtime:dispose');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('flushes a failed attempt before cleanup and retains its first failure when disposal also fails', async () => {
    const fixture = await executionFixture({ openSessionFailure: true });
    const artifactsRoot = path.join(fixture.root, 'artifacts');
    const store = createAttemptDiagnosticsStore({ root: fixture.root });
    const composition = fixture.composition(
      createArtifactStore({ root: artifactsRoot }),
    );
    const identity = attemptDiagnosticsIdentity('failed-attempt', fixture.plan);
    await assert.rejects(
      executeEval({
        runId: identity.run_id,
        plan: fixture.plan,
        composition: {
          ...composition,
          attemptDiagnosticsStore: store,
          runtime: {
            ...composition.runtime,
            async prepare(context) {
              const runtime = await composition.runtime.prepare(context);
              return {
                ...runtime,
                async dispose() {
                  const beforeCleanup = await store.read(
                    identity,
                    new AbortController().signal,
                  );
                  assert.equal(
                    beforeCleanup!.primary_failure!.error_code,
                    'agent_failed',
                  );
                  assert.equal(beforeCleanup!.timing.finished_at, undefined);
                  await runtime.dispose();
                  throw new Error('private cleanup detail');
                },
              };
            },
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ForgeExecutionError);
        assert.equal(error.code, 'agent_failed');
        assert.equal(error.diagnostic!.message, 'could not start agent');
        return true;
      },
    );
    const saved = (await store.read(identity, new AbortController().signal))!;
    assert.equal(saved.state, 'errored');
    assert.ok(saved.timing.started_at);
    assert.ok(saved.timing.failure_observed_at);
    assert.ok(saved.timing.cleanup_completed_at);
    assert.ok(saved.timing.finished_at);
    assert.deepEqual(saved.cleanup_failures, ['runtime_dispose_failed']);
    assert.doesNotMatch(JSON.stringify(saved), /private cleanup detail/);
    await assert.rejects(
      fs.stat(path.join(artifactsRoot, 'runs', identity.run_id)),
      { code: 'ENOENT' },
    );
  });

  it('commits identical artifacts and scores with recording disabled, enabled, or failing', async () => {
    const fixture = await executionFixture();
    const committed = [];
    for (const mode of [
      'disabled',
      'enabled',
      'disk-failure',
      'stalled-warning',
    ]) {
      const composition = fixture.composition(
        createArtifactStore({ root: path.join(fixture.root, mode) }),
      );
      const recording =
        mode === 'disabled'
          ? {}
          : {
              attemptDiagnosticsStore:
                mode === 'enabled'
                  ? createAttemptDiagnosticsStore({ root: fixture.root })
                  : {
                      async read() {
                        throw new Error('disk unavailable');
                      },
                      async write() {
                        throw new Error('disk unavailable');
                      },
                    },
            };
      const run = await executeEval({
        runId: 'same-run',
        plan: fixture.plan,
        composition: {
          ...composition,
          ...recording,
          ...(mode === 'stalled-warning'
            ? {
                observer: {
                  observe(event: RunEvent) {
                    if (event.type === 'warning')
                      return new Promise(() => undefined);
                  },
                },
              }
            : {}),
        },
        now: monotonicClock(),
      });
      committed.push(run);
    }
    for (const run of committed.slice(1)) {
      assert.deepEqual(run.result, committed[0]!.result);
      for (const filename of [
        'result.json',
        ...run.result.artifacts.map(({ path }) => path),
      ])
        assert.deepEqual(
          await fs.readFile(path.join(run.location, filename)),
          await fs.readFile(path.join(committed[0]!.location, filename)),
        );
    }
  });

  it.each(['start', 'interaction', 'hung'] as const)(
    'keeps %s diagnostic I/O outside the execution timeout',
    async (mode) => {
      const fixture = await executionFixture();
      const plan = { ...fixture.plan, limits: { run_timeout_ms: 500 } };
      const baseline = await executeEval({
        runId: 'same-run',
        plan,
        composition: fixture.composition(
          createArtifactStore({ root: path.join(fixture.root, 'baseline') }),
        ),
        now: monotonicClock(),
      });
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      let delayed = false;
      let writeSignal: AbortSignal | undefined;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // Node's native timeout signal does not use the fake timer queue.
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => {
        const controller = new AbortController();
        setTimeout(
          () => controller.abort(new DOMException('Timeout', 'TimeoutError')),
          delay,
        );
        return controller.signal;
      });
      try {
        const outcome = executeEval({
          runId: 'same-run',
          plan,
          composition: {
            ...fixture.composition(
              createArtifactStore({
                root: path.join(fixture.root, 'recorded'),
              }),
            ),
            attemptDiagnosticsStore: {
              async read() {
                return undefined;
              },
              async write(snapshot, signal) {
                if (
                  !delayed &&
                  (mode !== 'interaction' ||
                    snapshot.location?.phase === 'interaction')
                ) {
                  delayed = true;
                  writeSignal = signal;
                  enter();
                  if (mode === 'hung') await new Promise(() => undefined);
                  else await new Promise((resolve) => setTimeout(resolve, 750));
                }
                return { ...snapshot, revision: 1 };
              },
            },
          },
          now: monotonicClock(),
        }).then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        );
        await entered;
        await vi.advanceTimersByTimeAsync(mode === 'hung' ? 1000 : 750);
        const settled = await outcome;
        assert.ok(
          'result' in settled,
          'diagnostic latency must not fail execution',
        );
        assert.equal(writeSignal!.aborted, mode === 'hung');
        assert.deepEqual(settled.result.result, baseline.result);
        for (const filename of [
          'result.json',
          ...baseline.result.artifacts.map(({ path }) => path),
        ]) {
          assert.deepEqual(
            await fs.readFile(path.join(settled.result.location, filename)),
            await fs.readFile(path.join(baseline.location, filename)),
          );
        }
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    },
  );

  it.each(['static', 'selection'] as const)(
    'persists a %s preflight metadata snapshot without replacing custom adapter versions',
    async (source) => {
      const fixture = await executionFixture();
      const store = createArtifactStore({
        root: path.join(fixture.root, 'artifacts'),
      });
      const composition = fixture.composition(store);
      const agent = composition.agents.get('claude-code')!;
      const metadata = {
        endpoint_mode: 'custom' as const,
        layout_mode: 'custom' as 'default' | 'custom',
      };
      const configuredAgent: AgentAdapter = {
        ...agent,
        ...(source === 'static'
          ? { metadata }
          : {
              metadata: {
                endpoint_mode: 'default' as const,
                layout_mode: 'default' as const,
              },
              metadataForSelection(selection) {
                assert.deepEqual(selection, fixture.plan.agent);
                assert.deepEqual(fixture.calls, []);
                return metadata;
              },
            }),
        async prepare(context) {
          metadata.layout_mode = 'default';
          await agent.prepare(context);
        },
      };
      const completed = await executeEval({
        runId: 'metadata-snapshot',
        plan: fixture.plan,
        composition: {
          ...composition,
          agents: new Map([[agent.id, configuredAgent]]),
        },
      });
      assert.equal(completed.result.agent.adapter_version, 'test-adapter');
      assert.deepEqual(completed.result.agent.metadata, {
        endpoint_mode: 'custom',
        layout_mode: 'custom',
      });
      assert.equal(
        Object.hasOwn(completed.result.evidence, 'normalization_version'),
        false,
      );
      assert.deepEqual(
        (await verifyCompletedRun(completed.location)).result.agent.metadata,
        completed.result.agent.metadata,
      );
    },
  );

  it.each(['static', 'selection'] as const)(
    'rejects undeclared %s adapter metadata before resolving credentials or allocating a runtime',
    async (source) => {
      const fixture = await executionFixture();
      const composition = fixture.composition(inertStore());
      const agent = composition.agents.get('claude-code')!;
      const metadata = {
        endpoint_mode: 'custom',
        layout_mode: 'default',
        endpoint: 'https://private.example.com',
      };
      const configuredAgent = {
        ...agent,
        ...(source === 'static'
          ? { metadata }
          : { metadataForSelection: () => metadata }),
      } as AgentAdapter;
      assert.throws(
        () =>
          preflightEval({
            plan: fixture.plan,
            composition: {
              ...composition,
              agents: new Map([[agent.id, configuredAgent]]),
            },
          }),
        ForgeExecutionError,
      );
      assert.deepEqual(fixture.calls, []);
    },
  );

  it('runs the shared lifecycle, redacts credentials, and atomically commits', async () => {
    const fixture = await executionFixture({ nativeArtifact: true });
    const localStore = createArtifactStore({
      root: path.join(fixture.root, 'artifacts'),
    });
    const composition = fixture.composition(
      recordingStore(localStore, fixture.calls),
    );

    const completed = await executeEval({
      runId: 'run-1',
      plan: fixture.plan,
      composition,
      now: monotonicClock(),
    });

    {
      const actual = completed.result;
      assert.ok(actual);
      assert.ok(actual.evidence.provenance.source.kind === 'native_log');
      assert.ok(!('schema_version' in actual));
      assert.equal(actual.run_id, 'run-1');
      assert.deepEqual(actual.forge, FORGE_BUILD_IDENTITY);
      assert.equal(actual.agent.session_id, 'canonical-session');
      assert.equal(actual.evidence.redaction_count, 1);
      assert.equal(actual.evidence.completeness, 'complete');
      assert.equal(
        actual.evidence.provenance.source.format,
        'claude-code-jsonl',
      );
      assert.equal(
        actual.evidence.provenance.source.session_id,
        'canonical-session',
      );
      assert.equal(actual.evidence.provenance.adapter.id, 'claude-code');
      assert.equal(actual.evidence.provenance.adapter.version, 'test-adapter');
      assert.deepEqual(
        actual.supplemental_artifacts.map((item) => ({
          path: item.path,
          media_type: item.media_type,
          sensitivity: item.sensitivity,
        })),
        [
          {
            path: 'native/claude-code/session.jsonl',
            media_type: 'application/x-ndjson',
            sensitivity: 'restricted',
          },
        ],
      );
      assert.equal(actual.evaluation.status, 'passed');
      assert.equal(actual.evaluation.score, 0);
    }
    assert.deepEqual(fixture.calls, [
      'credential:anthropic.api-key',
      'runtime:prepare',
      'agent:prepare',
      'runtime:finalize-setup',
      'agent:open',
      'agent:send',
      'runtime:quiesce',
      'agent:native:canonical-session',
      'agent:evidence:canonical-session',
      'artifact:begin',
      'artifact:write:plan.json',
      'artifact:write:setup.json',
      'artifact:write:trajectory.json',
      'artifact:write:interaction.json',
      'artifact:write:workspace-evidence.json',
      'artifact:write:native/claude-code/session.jsonl',
      'runtime:dispose',
      'artifact:commit',
    ]);

    const verified = await verifyCompletedRun(completed.location);
    {
      const actual = verified.result;
      assert.ok(actual);
      assert.ok(!('schema_version' in actual));
      assert.equal(actual.evidence.provenance.source.kind, 'native_log');
      assert.equal(
        actual.evidence.provenance.source.format,
        'claude-code-jsonl',
      );
      assert.equal(actual.evidence.provenance.adapter.id, 'claude-code');
      assert.equal(actual.evidence.provenance.adapter.version, 'test-adapter');
    }
    assert.deepEqual(verified.result.evaluation.checks, [
      { name: 'file_created: greeting.txt', passed: true },
      { name: 'file_exists: greeting.txt', passed: true },
      { name: 'file_contains: greeting.txt /hello/', passed: true },
    ]);
    const trajectory = await fs.readFile(
      path.join(completed.location, 'trajectory.json'),
      'utf8',
    );
    assert.ok(trajectory.includes('[REDACTED]'));
    assert.ok(!trajectory.includes(SECRET));
    const nativePath = path.join(
      completed.location,
      'native/claude-code/session.jsonl',
    );
    assert.equal(await fs.readFile(nativePath, 'utf8'), RAW_NATIVE_SESSION);
    assert.equal((await fs.stat(nativePath)).mode & 0o777, 0o600);
    assert.ok(!('plan_sha256' in completed.result));
    const workspaceEvidence = JSON.parse(
      await fs.readFile(
        path.join(completed.location, 'workspace-evidence.json'),
        'utf8',
      ),
    ) as { entries: Array<Record<string, unknown>> };
    assert.ok(!('schema_version' in workspaceEvidence));
    assert.ok(!('sha256' in workspaceEvidence.entries[0]!));
  });

  it('commits completed scoring with a safe warning when runtime cleanup fails', async () => {
    const fixture = await executionFixture();
    const store = createArtifactStore({
      root: path.join(fixture.root, 'cleanup-warning'),
    });
    const composition = fixture.composition(
      recordingStore(store, fixture.calls),
    );
    const observed: RunEvent[] = [];
    const warning = {
      code: 'runtime_cleanup_failed',
      message: 'Runtime cleanup failed after canonical artifacts were staged.',
    };
    const completed = await executeEval({
      runId: 'run-cleanup-warning',
      plan: fixture.plan,
      composition: {
        ...composition,
        runtime: {
          ...composition.runtime,
          async prepare(input) {
            const prepared = await composition.runtime.prepare(input);
            return {
              ...prepared,
              async dispose() {
                await prepared.dispose();
                throw new Error(`private cleanup detail: ${SECRET}`);
              },
            };
          },
        },
        observer: {
          observe(event) {
            observed.push(event);
            throw new Error('synchronous observation failure');
          },
        },
      },
      now: monotonicClock(),
    });

    {
      const actual = completed.result.evaluation;
      assert.ok(actual);
      assert.equal(actual.status, 'passed');
      assert.equal(actual.score, 0);
    }
    assert.deepEqual(completed.result.warnings, [warning]);
    const observedWarnings = observed.filter(
      (event): event is Extract<RunEvent, { type: 'warning' }> =>
        event.type === 'warning',
    );
    assert.equal(observedWarnings.length, 1);
    {
      const actual = observedWarnings[0];
      assert.ok(actual);
      assert.equal(actual.runId, 'run-cleanup-warning');
      assert.equal(actual.type, 'warning');
      assert.equal(actual.phase, 'runtime_dispose');
      assert.deepEqual(actual.message, warning.message);
    }
    assert.ok(!JSON.stringify(observed).includes(SECRET));
    assert.deepEqual(fixture.calls.slice(-2), [
      'runtime:dispose',
      'artifact:commit',
    ]);
    assert.deepEqual(
      fixture.calls.filter((call) => call === 'runtime:dispose'),
      ['runtime:dispose'],
    );
    const verified = await verifyCompletedRun(completed.location);
    assert.deepEqual(verified.result.warnings, [warning]);
    assert.deepEqual(verified.result.evaluation, completed.result.evaluation);
  });

  it('isolates contributor result snapshots and captures returned artifact bytes', async () => {
    const nativeBody = Buffer.from(RAW_NATIVE_SESSION);
    const fixture = await executionFixture({
      nativeArtifact: true,
      nativeArtifactBody: nativeBody,
    });
    const contributionBody = Buffer.from('first contribution\n');
    const contributed = {
      path: 'extensions/first/report.txt',
      body: contributionBody,
      mediaType: 'text/plain',
    } satisfies RunArtifact;
    let nativeDigest: unknown;
    const composition: ForgeComposition = {
      ...fixture.composition(
        createArtifactStore({
          root: path.join(fixture.root, 'snapshot-artifacts'),
        }),
      ),
      contributors: [
        {
          id: 'first',
          async contribute({ result }) {
            const descriptors = result.supplemental_artifacts as Array<{
              sha256: string;
            }>;
            nativeDigest = descriptors[0]!.sha256;
            descriptors[0]!.sha256 = `sha256:${'f'.repeat(64)}`;
            (result.evaluation as { status: string }).status = 'failed';
            return [contributed];
          },
        },
        {
          id: 'second',
          async contribute({ result }) {
            assert.equal(
              (result.supplemental_artifacts as Array<{ sha256: string }>)[0]
                ?.sha256,
              nativeDigest,
            );
            {
              const actual = result.evaluation as { status: string };
              assert.ok(actual);
              assert.equal(actual.status, 'passed');
            }
            nativeBody.fill(0);
            contributionBody.fill(0);
            contributed.path = 'extensions/second/replaced.txt';
            return [];
          },
        },
      ],
    };

    const completed = await executeEval({
      runId: 'run-contributor-snapshots',
      plan: fixture.plan,
      composition,
      now: monotonicClock(),
    });
    assert.equal(completed.result.evaluation.status, 'passed');
    assert.equal(
      completed.result.supplemental_artifacts[0]?.sha256,
      nativeDigest,
    );
    assert.equal(
      await fs.readFile(
        path.join(completed.location, 'native/claude-code/session.jsonl'),
        'utf8',
      ),
      RAW_NATIVE_SESSION,
    );
    assert.equal(
      await fs.readFile(
        path.join(completed.location, 'extensions/first/report.txt'),
        'utf8',
      ),
      'first contribution\n',
    );
    {
      const actual = await verifyCompletedRun(completed.location);
      assert.ok(actual);
      assert.equal(actual.runId, 'run-contributor-snapshots');
    }
  });

  it('omits standalone evaluation and empty workspace evidence artifacts', async () => {
    const emptyCheckVariants: Array<
      readonly [string, ResolvedRunPlanV1['evaluation']['checks']]
    > = [
      ['omitted', undefined],
      ['empty', { files_created: [], file_checks: [] }],
    ];
    for (const [suffix, emptyChecks] of emptyCheckVariants) {
      const fixture = await executionFixture();
      const caseWithoutChecks = { ...fixture.plan.case };
      delete caseWithoutChecks.checks;
      const evalCase =
        emptyChecks === undefined
          ? caseWithoutChecks
          : { ...caseWithoutChecks, checks: emptyChecks };
      const plan: ResolvedRunPlanV1 = {
        ...fixture.plan,
        case: evalCase,
        evaluation: {
          judging_criteria: [],
          ...(emptyChecks === undefined ? {} : { checks: emptyChecks }),
        },
      };
      const completed = await executeEval({
        runId: `run-minimal-artifacts-${suffix}`,
        plan,
        composition: fixture.composition(
          createArtifactStore({
            root: path.join(fixture.root, `minimal-artifacts-${suffix}`),
          }),
        ),
        now: monotonicClock(),
      });

      {
        const actual = completed.result.evaluation;
        assert.ok(actual);
        assert.equal(actual.status, 'passed');
        assert.equal(actual.score, 0);
      }
      assert.deepEqual(
        completed.result.artifacts.map(
          ({ path: artifactPath }) => artifactPath,
        ),
        ['plan.json', 'setup.json', 'trajectory.json', 'interaction.json'],
      );
      {
        const actual = await verifyCompletedRun(completed.location);
        assert.ok(actual);
        assert.deepEqual(actual.runId, `run-minimal-artifacts-${suffix}`);
      }
    }
  });

  it('rejects adapter-produced fallback evidence', async () => {
    const fixture = await executionFixture({ adapterFallbackEvidence: true });

    await assert.rejects(
      executeEval({
        runId: 'run-bad-evidence',
        plan: fixture.plan,
        composition: fixture.composition(inertStore()),
        now: monotonicClock(),
      }),
      { code: 'evidence_failed', phase: 'evidence' },
    );
    assert.ok(!fixture.calls.includes('artifact:begin'));
    assert.equal(fixture.calls.at(-1), 'runtime:dispose');
  });

  it('rejects completed evidence without exact session provenance', async () => {
    const fixture = await executionFixture({ omitEvidenceSession: true });

    await assert.rejects(
      executeEval({
        runId: 'run-unowned-evidence',
        plan: fixture.plan,
        composition: fixture.composition(inertStore()),
        now: monotonicClock(),
      }),
      { code: 'evidence_failed', phase: 'evidence' },
    );
    assert.ok(!fixture.calls.includes('artifact:begin'));
    assert.equal(fixture.calls.at(-1), 'runtime:dispose');
  });

  it('rejects a native artifact for a different session before staging', async () => {
    const fixture = await executionFixture({
      nativeArtifact: true,
      nativeArtifactSessionId: 'other-session',
    });

    await assert.rejects(
      executeEval({
        runId: 'run-mismatched-native-artifact',
        plan: fixture.plan,
        composition: fixture.composition(inertStore()),
        now: monotonicClock(),
      }),
      { code: 'evidence_failed', phase: 'evidence' },
    );
    assert.ok(!fixture.calls.includes('artifact:begin'));
    assert.equal(fixture.calls.at(-1), 'runtime:dispose');
  });

  it('retains exact native bytes when normalization uses driver fallback', async () => {
    const fixture = await executionFixture({
      nativeArtifact: true,
      nativeEvidenceUnavailable: true,
    });
    const completed = await executeEval({
      runId: 'run-native-fallback',
      plan: fixture.plan,
      composition: fixture.composition(
        createArtifactStore({
          root: path.join(fixture.root, 'native-fallback'),
        }),
      ),
      now: monotonicClock(),
    });

    {
      const actual = completed.result.evidence;
      assert.ok(actual);
      assert.equal(actual.completeness, 'fallback');
      assert.equal(actual.provenance.source.kind, 'driver_fallback');
    }
    assert.equal(
      await fs.readFile(
        path.join(completed.location, 'native/claude-code/session.jsonl'),
        'utf8',
      ),
      RAW_NATIVE_SESSION,
    );
    {
      const actual = await verifyCompletedRun(completed.location);
      assert.ok(actual);
      assert.equal(actual.runId, 'run-native-fallback');
    }
  });

  it('rolls back an opened artifact transaction when staging fails', async () => {
    const fixture = await executionFixture();
    let rollbacks = 0;
    const failingStore: RunArtifactStore = {
      async begin(): Promise<RunArtifactTransaction> {
        fixture.calls.push('artifact:begin');
        return {
          async write() {
            fixture.calls.push('artifact:write:failed');
            throw new Error('storage unavailable');
          },
          async commit() {
            throw new Error('commit must not run');
          },
          async rollback() {
            rollbacks += 1;
            fixture.calls.push('artifact:rollback');
          },
        };
      },
    };

    const rejected = executeEval({
      runId: 'run-rollback',
      plan: fixture.plan,
      composition: fixture.composition(failingStore),
      now: monotonicClock(),
    });
    await assert.rejects(rejected, {
      code: 'artifact_failed',
      phase: 'artifact_stage',
    });
    assert.equal(rollbacks, 1);
    assert.deepEqual(fixture.calls.slice(-2), [
      'artifact:rollback',
      'runtime:dispose',
    ]);
  });

  it('preserves a commit failure through failed rollback without disposing twice', async () => {
    const fixture = await executionFixture();
    const commitFailure = new Error('primary commit failure');
    const failingStore: RunArtifactStore = {
      async begin() {
        fixture.calls.push('artifact:begin');
        return {
          async write(artifact) {
            fixture.calls.push(`artifact:write:${artifact.path}`);
          },
          async commit() {
            fixture.calls.push('artifact:commit');
            throw commitFailure;
          },
          async rollback() {
            fixture.calls.push('artifact:rollback');
            throw new Error('secondary rollback failure');
          },
        };
      },
    };

    await assert.rejects(
      executeEval({
        runId: 'run-commit-failure',
        plan: fixture.plan,
        composition: fixture.composition(failingStore),
        now: monotonicClock(),
      }),
      {
        code: 'artifact_failed',
        phase: 'result_commit',
        message: 'Forge failed during result_commit.',
        cause: commitFailure,
      },
    );
    assert.deepEqual(fixture.calls.slice(-3), [
      'runtime:dispose',
      'artifact:commit',
      'artifact:rollback',
    ]);
    assert.deepEqual(
      fixture.calls.filter((call) => call === 'runtime:dispose'),
      ['runtime:dispose'],
    );
    assert.deepEqual(
      fixture.calls.filter((call) => call === 'artifact:rollback'),
      ['artifact:rollback'],
    );
  });

  it('classifies session startup failures as agent failures', async () => {
    const fixture = await executionFixture({ openSessionFailure: true });

    let captured: unknown;
    try {
      await executeEval({
        runId: 'run-agent-failure',
        plan: fixture.plan,
        composition: fixture.composition(inertStore()),
        now: monotonicClock(),
      });
    } catch (error) {
      captured = error;
    }
    assert.ok(captured instanceof ForgeExecutionError);
    {
      const actual = captured;
      assert.ok(actual);
      assert.equal(actual.code, 'agent_failed');
      assert.equal(actual.phase, 'interaction');
    }
    assert.equal(fixture.calls.at(-1), 'runtime:dispose');
  });

  it('bounds and redacts fatal diagnostics while retaining the phase and original cause', async () => {
    const fixture = await executionFixture();
    const composition = fixture.composition(inertStore());
    const agent = composition.agents.get('claude-code')!;
    const failure = Object.assign(
      new Error(`Agent rejected ${SECRET}: ${'x'.repeat(5000)}`),
      { cause: new Error('private cause') },
    );
    await assert.rejects(
      executeEval({
        runId: 'diagnostic-redaction',
        plan: fixture.plan,
        composition: {
          ...composition,
          agents: new Map([
            [
              agent.id,
              {
                ...agent,
                async openSession() {
                  throw failure;
                },
              },
            ],
          ]),
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ForgeExecutionError);
        assert.equal(error.code, 'agent_failed');
        assert.equal(error.phase, 'interaction');
        assert.equal(error.cause, failure);
        assert.equal(error.diagnostic?.reason, 'failure');
        assert.equal(error.diagnostic?.message.length, 4096);
        assert.match(
          error.diagnostic!.message,
          /^Agent rejected \[REDACTED\]: x+…$/,
        );
        assert.doesNotMatch(
          JSON.stringify(error.diagnostic),
          /private cause|sk-ant-test-secret/,
        );
        return true;
      },
    );
    assert.equal(fixture.calls.at(-1), 'runtime:dispose');
  });

  it('distinguishes plan timeout from caller cancellation even if cleanup outlasts the timeout', async () => {
    for (const cancellation of [false, true]) {
      const fixture = await executionFixture();
      const composition = fixture.composition(inertStore());
      const agent = composition.agents.get('claude-code')!;
      const controller = new AbortController();
      const plan = { ...fixture.plan, limits: { run_timeout_ms: 30 } };
      const diagnostics: import('../diagnostics/model.ts').AttemptDiagnosticsSnapshot[] =
        [];
      await assert.rejects(
        executeEval({
          runId: cancellation ? 'cancelled' : 'timed-out',
          plan,
          signal: controller.signal,
          composition: {
            ...composition,
            attemptDiagnosticsStore: {
              async read() {
                return undefined;
              },
              async write(snapshot) {
                diagnostics.push(snapshot);
                return { ...snapshot, revision: diagnostics.length };
              },
            },
            runtime: {
              ...composition.runtime,
              async prepare(context) {
                const runtime = await composition.runtime.prepare(context);
                return {
                  ...runtime,
                  async dispose() {
                    if (cancellation)
                      await new Promise((resolve) => setTimeout(resolve, 40));
                    await runtime.dispose();
                  },
                };
              },
            },
            agents: new Map([
              [
                agent.id,
                {
                  ...agent,
                  async openSession(context) {
                    if (cancellation)
                      controller.abort(
                        new DOMException(
                          'private caller detail',
                          'TimeoutError',
                        ),
                      );
                    await new Promise<never>((_resolve, reject) => {
                      if (context.signal.aborted) reject(context.signal.reason);
                      else
                        context.signal.addEventListener(
                          'abort',
                          () => reject(context.signal.reason),
                          { once: true },
                        );
                    });
                    throw new Error('unreachable');
                  },
                },
              ],
            ]),
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof ForgeExecutionError);
          assert.equal(error.code, 'aborted');
          assert.equal(error.phase, 'interaction');
          assert.equal(
            error.diagnostic?.reason,
            cancellation ? 'cancelled' : 'timeout',
          );
          assert.match(
            error.diagnostic!.message,
            cancellation ? /Caller cancellation/ : /30ms/,
          );
          assert.doesNotMatch(
            JSON.stringify(error.diagnostic),
            /private caller detail/,
          );
          return true;
        },
      );
      assert.equal(fixture.calls.at(-1), 'runtime:dispose');
      assert.equal(
        diagnostics.at(-1)!.primary_failure!.reason,
        cancellation ? 'cancelled' : 'timeout',
      );
      assert.ok(diagnostics.at(-1)!.timing.finished_at);
    }
  });

  it('does not replace an agent failure with a timeout which fires during cleanup', async () => {
    const fixture = await executionFixture({ openSessionFailure: true });
    const composition = fixture.composition(inertStore());
    await assert.rejects(
      executeEval({
        runId: 'failure-before-timeout',
        plan: { ...fixture.plan, limits: { run_timeout_ms: 30 } },
        composition: {
          ...composition,
          runtime: {
            ...composition.runtime,
            async prepare(context) {
              const runtime = await composition.runtime.prepare(context);
              return {
                ...runtime,
                async dispose() {
                  await new Promise((resolve) => setTimeout(resolve, 40));
                  await runtime.dispose();
                },
              };
            },
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ForgeExecutionError);
        assert.equal(error.code, 'agent_failed');
        assert.equal(error.diagnostic?.reason, 'failure');
        assert.equal(error.diagnostic?.message, 'could not start agent');
        return true;
      },
    );
  });

  it('assigns credential scope from a first-party setup capability', async () => {
    const fixture = await executionFixture();
    const step: ResolvedRunPlanV1['setup'][number] = {
      uses: 'forge/command',
      with: { argv: ['true'] },
    };
    const plan: ResolvedRunPlanV1 = {
      ...fixture.plan,
      treatment: { id: fixture.plan.treatment.id, setup: [step] },
      setup: [step],
    };
    const handler: SetupStepHandler = {
      uses: step.uses,
      preflight() {
        return Object.freeze({
          requirements: Object.freeze({
            credentials: Object.freeze({
              setup: Object.freeze({
                SETUP_TOKEN: Object.freeze({
                  reference: credentialReference('setup.token'),
                }),
                SHARED_TOKEN: Object.freeze({
                  reference: credentialReference('shared.token'),
                }),
              }),
              agent: Object.freeze({
                SERVICE_TOKEN: Object.freeze({
                  reference: credentialReference('service.token'),
                }),
                SHARED_TOKEN: Object.freeze({
                  reference: credentialReference('shared.token'),
                }),
              }),
            }),
          }),
          async apply(context: SetupExecutionContext) {
            assert.equal(context.stepIndex, 0);
            assert.equal(context.selection.adapter, 'claude-code');
            assert.equal(context.paths.workspace, '/workspace');
          },
        });
      },
    };
    const localStore = createArtifactStore({
      root: path.join(fixture.root, 'scoped-artifacts'),
    });
    const composition = fixture.composition(localStore);
    const runtime = composition.runtime;

    await executeEvalWithTestHooks(
      {
        runId: 'run-scoped-credentials',
        plan,
        composition: {
          ...composition,
          runtime: {
            ...runtime,
            async prepare(input) {
              assert.deepEqual(
                input.environment.credentials.ANTHROPIC_API_KEY?.scopes,
                ['agent'],
              );
              assert.deepEqual(
                input.environment.credentials.SETUP_TOKEN?.scopes,
                ['setup'],
              );
              assert.deepEqual(
                input.environment.credentials.SERVICE_TOKEN?.scopes,
                ['agent'],
              );
              assert.deepEqual(
                input.environment.credentials.SHARED_TOKEN?.scopes,
                ['setup', 'agent'],
              );
              return runtime.prepare(input);
            },
          },
        },
        now: monotonicClock(),
      },
      {
        setupExecutor: createSetupExecutorWithHandlers(
          new Map([[handler.uses, handler]]),
        ),
      },
    );
  });

  for (const [description, credential] of [
    ['an unescaped credential', SECRET],
    ['a JSON-escaped credential', 'sk-ant-test-"quoted"\\value'],
  ] as const) {
    it(`rejects a setup resolution containing ${description} before interaction`, async () => {
      const fixture = await executionFixture({ credentialValue: credential });
      const step: ResolvedRunPlanV1['setup'][number] = {
        uses: 'forge/command',
        with: { argv: ['true'] },
      };
      const plan: ResolvedRunPlanV1 = {
        ...fixture.plan,
        treatment: { id: fixture.plan.treatment.id, setup: [step] },
        setup: [step],
      };
      const handler: SetupStepHandler = {
        uses: step.uses,
        preflight() {
          return {
            requirements: {},
            async apply() {
              return { leaked: credential };
            },
          };
        },
      };

      await assert.rejects(
        executeEvalWithTestHooks(
          {
            runId: 'run-secret-setup-resolution',
            plan,
            composition: fixture.composition(inertStore()),
            now: monotonicClock(),
          },
          {
            setupExecutor: createSetupExecutorWithHandlers(
              new Map([[handler.uses, handler]]),
            ),
          },
        ),
        { code: 'setup_failed', phase: 'setup' },
      );
      assert.ok(!fixture.calls.includes('agent:open'));
      assert.equal(fixture.calls.at(-1), 'runtime:dispose');
    });
  }

  it('preflights every first-party setup operation before resolving credentials or allocating', async () => {
    const fixture = await executionFixture();
    const step: ResolvedRunPlanV1['setup'][number] = {
      uses: 'forge/command',
      with: { argv: ['true'] },
    };
    const plan: ResolvedRunPlanV1 = {
      ...fixture.plan,
      treatment: { id: fixture.plan.treatment.id, setup: [step] },
      setup: [step],
    };
    const handler: SetupStepHandler = {
      uses: step.uses,
      preflight() {
        throw new TypeError('invalid first-party payload');
      },
    };
    const composition = fixture.composition(inertStore());
    let credentialResolved = false;
    let runtimePrepared = false;

    await assert.rejects(
      executeEvalWithTestHooks(
        {
          runId: 'run-invalid-setup-preflight',
          plan,
          composition: {
            ...composition,
            credentialResolver: {
              async resolve() {
                credentialResolved = true;
                return 'must-not-resolve';
              },
            },
            runtime: {
              ...composition.runtime,
              async prepare(input) {
                runtimePrepared = true;
                return composition.runtime.prepare(input);
              },
            },
          },
        },
        {
          setupExecutor: createSetupExecutorWithHandlers(
            new Map([[handler.uses, handler]]),
          ),
        },
      ),
      { code: 'invalid_plan', phase: 'preflight' },
    );
    assert.equal(credentialResolved, false);
    assert.equal(runtimePrepared, false);
  });

  it('rejects a plan stamped by another package version', async () => {
    const fixture = await executionFixture();
    const plan: ResolvedRunPlanV1 = {
      ...fixture.plan,
      provenance: {
        ...fixture.plan.provenance,
        forge: { ...fixture.plan.provenance.forge, version: '0.0.0' },
      },
    };
    assert.throws(
      () =>
        preflightEval({ plan, composition: fixture.composition(inertStore()) }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { code?: string }).code, 'invalid_plan');
        assert.equal((error as { phase?: string }).phase, 'preflight');
        assert.ok(error.cause instanceof Error);
        assert.ok(error.cause.cause instanceof Error);
        assert.equal(
          error.cause.cause.message,
          `Forge 0.0.0 is incompatible with installed Forge ${FORGE_VERSION}; official releases require an exact version match.`,
        );
        return true;
      },
    );
  });

  it('preflights source provenance and applies the reader release policy to development plans', async () => {
    const fixture = await executionFixture();
    const plan: ResolvedRunPlanV1 = {
      ...fixture.plan,
      provenance: {
        ...fixture.plan.provenance,
        forge: {
          version: FORGE_VERSION,
          commit_sha: 'a'.repeat(40),
          dirty: true,
        },
      },
    };
    assert.doesNotThrow(() =>
      preflightEval({ plan, composition: fixture.composition(inertStore()) }),
    );
    const developmentPlan = {
      ...plan,
      provenance: {
        ...plan.provenance,
        forge: { ...plan.provenance.forge, version: '0.0.0-dev.42' },
      },
    };
    if (FORGE_VERSION.includes('-dev.')) {
      assert.doesNotThrow(() =>
        preflightEval({
          plan: developmentPlan,
          composition: fixture.composition(inertStore()),
        }),
      );
    } else {
      assert.throws(
        () =>
          preflightEval({
            plan: developmentPlan,
            composition: fixture.composition(inertStore()),
          }),
        { code: 'invalid_plan', phase: 'preflight' },
      );
    }
  });

  it('rejects malformed agent environment declarations during pure preflight', async () => {
    const fixture = await executionFixture();
    const composition = fixture.composition(inertStore());
    const selected = composition.agents.get('claude-code')!;

    for (const environment of [
      [],
      { credential: { TOKEN: { reference: 'unsafe.token' } } },
      { variables: [] },
      { variables: null },
      { variables: { 'BAD-NAME': 'value' } },
      { variables: { VALID_NAME: 'line-one\nline-two' } },
      { credentials: [] },
      { credentials: null },
      { credentials: { TOKEN: { reference: 'unsafe.token', extra: true } } },
    ]) {
      const unsafeAgent: AgentAdapter = {
        ...selected,
        requirements(selection) {
          return {
            ...selected.requirements(selection),
            environment,
          } as unknown as ReturnType<AgentAdapter['requirements']>;
        },
      };
      assert.throws(
        () =>
          preflightEval({
            plan: fixture.plan,
            composition: {
              ...composition,
              agents: new Map([[unsafeAgent.id, unsafeAgent]]),
            },
          }),
        ForgeExecutionError,
      );
    }

    let credentialResolved = false;
    let runtimePrepared = false;
    const unsafeAgent: AgentAdapter = {
      ...selected,
      requirements(selection) {
        return {
          ...selected.requirements(selection),
          environment: {
            credential: { TOKEN: { reference: 'unsafe.token' } },
          },
        } as unknown as ReturnType<AgentAdapter['requirements']>;
      },
    };
    await assert.rejects(
      executeEval({
        runId: 'run-invalid-agent-environment',
        plan: fixture.plan,
        composition: {
          ...composition,
          agents: new Map([[unsafeAgent.id, unsafeAgent]]),
          credentialResolver: {
            async resolve() {
              credentialResolved = true;
              return 'must-not-resolve';
            },
          },
          runtime: {
            ...composition.runtime,
            async prepare(input) {
              runtimePrepared = true;
              return composition.runtime.prepare(input);
            },
          },
        },
      }),
      { code: 'invalid_plan', phase: 'preflight' },
    );
    assert.equal(credentialResolved, false);
    assert.equal(runtimePrepared, false);
  });

  it('rejects capability-assigned credential scopes before resolving authority', async () => {
    const fixture = await executionFixture();
    const composition = fixture.composition(inertStore());
    const selected = composition.agents.get('claude-code')!;
    let credentialResolved = false;
    let runtimePrepared = false;
    const unsafeAgent: AgentAdapter = {
      ...selected,
      requirements(selection) {
        const requirements = selected.requirements(selection);
        return {
          ...requirements,
          environment: {
            credentials: {
              TOKEN: {
                reference: credentialReference('unsafe.token'),
                scopes: ['setup'],
              },
            },
          },
        } as unknown as ReturnType<AgentAdapter['requirements']>;
      },
    };

    await assert.rejects(
      executeEval({
        runId: 'run-unsafe-scope',
        plan: fixture.plan,
        composition: {
          ...composition,
          agents: new Map([[unsafeAgent.id, unsafeAgent]]),
          credentialResolver: {
            async resolve() {
              credentialResolved = true;
              return 'must-not-resolve';
            },
          },
          runtime: {
            ...composition.runtime,
            async prepare(input) {
              runtimePrepared = true;
              return composition.runtime.prepare(input);
            },
          },
        },
      }),
      { code: 'invalid_plan', phase: 'preflight' },
    );
    assert.equal(credentialResolved, false);
    assert.equal(runtimePrepared, false);
  });

  it('validates the fallback agent identity before resolving authority', async () => {
    const fixture = await executionFixture();
    const composition = fixture.composition(inertStore());
    const selected = composition.agents.get('claude-code')!;
    let credentialResolved = false;
    let runtimePrepared = false;
    const unsafeAgent: AgentAdapter = {
      ...selected,
      evidenceIdentity() {
        return { name: 'claude-code\nforged', version: 'test' };
      },
    };

    await assert.rejects(
      executeEval({
        runId: 'run-unsafe-evidence-identity',
        plan: fixture.plan,
        composition: {
          ...composition,
          agents: new Map([[unsafeAgent.id, unsafeAgent]]),
          credentialResolver: {
            async resolve() {
              credentialResolved = true;
              return 'must-not-resolve';
            },
          },
          runtime: {
            ...composition.runtime,
            async prepare(input) {
              runtimePrepared = true;
              return composition.runtime.prepare(input);
            },
          },
        },
      }),
      { code: 'invalid_plan', phase: 'preflight' },
    );
    assert.equal(credentialResolved, false);
    assert.equal(runtimePrepared, false);
  });
});

async function executionFixture(
  options: {
    openSessionFailure?: boolean;
    adapterFallbackEvidence?: boolean;
    omitEvidenceSession?: boolean;
    nativeArtifact?: boolean;
    nativeArtifactBody?: Uint8Array;
    nativeArtifactSessionId?: string;
    nativeEvidenceUnavailable?: boolean;
    credentialValue?: string;
  } = {},
): Promise<{
  root: string;
  plan: ResolvedRunPlanV1;
  calls: string[];
  composition: (store: RunArtifactStore) => ForgeComposition;
}> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'forge-execution-test-'),
  );
  roots.push(root);
  const workspaceRoot = path.join(root, 'workspace');
  await fs.mkdir(workspaceRoot);
  const workspace = await createOwnedWorkspace(workspaceRoot);
  await workspace.writeFile('greeting.txt', Buffer.from('hello from forge\n'));
  const calls: string[] = [];
  const credentialValue = options.credentialValue ?? SECRET;

  const sealed: SealedRuntime = {
    runtimeId: 'runtime-1',
    workspace,
    paths: { workspace: '/workspace', home: '/home/forge' },
    stateDirectories: new Map(),
    metadata: { image: 'sha256:test-image' },
  };
  const dispose = async () => {
    calls.push('runtime:dispose');
  };
  const prepared: PreparedRuntime = {
    ...sealed,
    workspace,
    stateDirectories: new Map(),
    commands: {
      uncredentialed: inertCommandRunner(),
      setup: () => inertCommandRunner(),
      agent: inertCommandRunner(),
    },
    async finalizeSetup() {
      calls.push('runtime:finalize-setup');
    },
    async quiesce() {
      calls.push('runtime:quiesce');
      return sealed;
    },
    dispose,
  };
  const runtime: RuntimeAdapter = {
    id: 'forge/docker',
    preflight() {},
    async prepare(input) {
      calls.push('runtime:prepare');
      assert.equal(
        input.environment.credentials.ANTHROPIC_API_KEY?.value,
        credentialValue,
      );
      assert.deepEqual(
        input.environment.credentials.ANTHROPIC_API_KEY?.scopes,
        ['agent'],
      );
      assert.deepEqual(input.requirements.executables, ['claude']);
      return prepared;
    },
  };
  const agent: AgentAdapter = {
    id: 'claude-code',
    version: 'test-adapter',
    requirements() {
      return {
        executables: ['claude'],
        environment: {
          credentials: {
            ANTHROPIC_API_KEY: {
              reference: credentialReference('anthropic.api-key'),
            },
          },
        },
        stateDirectories: [],
      };
    },
    evidenceIdentity() {
      return { name: 'claude-code', version: 'test' };
    },
    async prepare(context) {
      assert.deepEqual(Object.keys(context.runtime.commands), [
        'uncredentialed',
      ]);
      assert.equal('quiesce' in context.runtime, false);
      assert.equal('dispose' in context.runtime, false);
      assert.equal('setup' in context.runtime.commands, false);
      assert.equal('set' in context.runtime.stateDirectories, false);
      await context.runtime.commands.uncredentialed.run([
        'agent-version-check',
      ]);
      calls.push('agent:prepare');
    },
    async openSession(context) {
      assert.deepEqual(Object.keys(context.runtime.commands), ['agent']);
      assert.equal('quiesce' in context.runtime, false);
      assert.equal('dispose' in context.runtime, false);
      assert.equal('setup' in context.runtime.commands, false);
      assert.equal('set' in context.runtime.stateDirectories, false);
      calls.push('agent:open');
      if (options.openSessionFailure) throw new Error('could not start agent');
      return {
        async send() {
          await context.runtime.commands.agent.run(['agent-interaction']);
          calls.push('agent:send');
          return {
            text: 'done',
            sessionId: 'canonical-session',
            toolCalls: [],
          };
        },
        sessionId() {
          return 'canonical-session';
        },
      };
    },
    ...(options.nativeArtifact === true
      ? {
          async collectNativeArtifact(context) {
            assert.equal('commands' in context.runtime, false);
            assert.equal('writeFile' in context.runtime.workspace, false);
            calls.push(`agent:native:${context.sessionId}`);
            return {
              format: 'claude-code-jsonl',
              sessionId: options.nativeArtifactSessionId ?? context.sessionId,
              mediaType: 'application/x-ndjson',
              extension: 'jsonl',
              body:
                options.nativeArtifactBody ??
                Buffer.from(RAW_NATIVE_SESSION, 'utf8'),
            };
          },
        }
      : {}),
    async collectEvidence(context) {
      assert.equal('commands' in context.runtime, false);
      assert.equal('dispose' in context.runtime, false);
      assert.equal('writeFile' in context.runtime.workspace, false);
      assert.equal('set' in context.runtime.stateDirectories, false);
      calls.push(`agent:evidence:${context.sessionId}`);
      if (options.nativeEvidenceUnavailable === true) {
        return {
          kind: 'unavailable',
          reason: {
            code: 'source_incomplete',
            message: 'The native source contains an unsupported record.',
          },
        };
      }
      return nativeEvidence({
        ...(options.adapterFallbackEvidence === undefined
          ? {}
          : { adapterFallback: options.adapterFallbackEvidence }),
        ...(options.omitEvidenceSession === undefined
          ? {}
          : { omitSession: options.omitEvidenceSession }),
      });
    },
  };
  const plan = resolvedPlan();

  return {
    root,
    plan,
    calls,
    composition: (artifactStore) => ({
      runtime,
      agents: new Map([[agent.id, agent]]),
      credentialResolver: {
        async resolve(reference) {
          calls.push(`credential:${reference}`);
          return credentialValue;
        },
      },
      inputProvider: inertInputProvider(),
      artifactStore,
    }),
  };
}

function nativeEvidence(
  options: { adapterFallback?: boolean; omitSession?: boolean } = {},
): AgentNativeEvidenceResult {
  return {
    kind: 'available',
    trajectory: {
      schema_version: 'ATIF-v1.8',
      ...(options.omitSession === true
        ? {}
        : { session_id: 'canonical-session' }),
      agent: { name: 'claude-code', version: 'test', model_name: 'sonnet' },
      steps: [
        { step_id: 1, source: 'user', message: 'Create greeting.txt' },
        { step_id: 2, source: 'agent', message: `done with ${SECRET}` },
      ],
    },
    source: {
      kind: options.adapterFallback === true ? 'driver_fallback' : 'native_log',
      format:
        options.adapterFallback === true
          ? 'forge-driver-turns'
          : 'claude-code-jsonl',
      ...(options.omitSession === true
        ? {}
        : { sessionId: 'canonical-session' }),
    },
    warnings: [],
  } as AgentNativeEvidenceResult;
}

function judgedPlan(
  plan: ResolvedRunPlanV1,
  split: boolean,
): ResolvedRunPlanV1 {
  const criteria = [
    { requirement_level: 'SHOULD' as const, value: 'Creates the greeting.' },
  ];
  return {
    ...plan,
    case: { ...plan.case, judging_criteria: criteria },
    evaluation: {
      ...plan.evaluation,
      judging_criteria: criteria,
      judge: { provider: 'test-provider', model: 'judge-model' },
    },
    limits: {
      run_timeout_ms: 1000,
      ...(split ? { evaluation_timeout_ms: 500 } : {}),
    },
  };
}

function judgment(): string {
  return JSON.stringify(criterionJudgment(true, 'The greeting exists.'));
}

function resolvedPlan(): ResolvedRunPlanV1 {
  const agent = {
    adapter: 'claude-code',
    provider: 'anthropic',
    model: 'sonnet',
  };
  const checks = {
    files_created: ['greeting.txt'],
    file_checks: [{ file: 'greeting.txt', exists: true, contains: 'hello' }],
  };
  return {
    selection: {
      case_id: 'sample/case',
      treatment: 'baseline',
      agent,
      repetition: 0,
    },
    provenance: {
      dataset: { id: 'sample', version: '1' },
      experiment: { id: 'local', version: '1' },
      case: { id: 'sample/case', path: 'cases/case.yaml' },
      forge: { ...FORGE_BUILD_IDENTITY },
    },
    case: {
      id: 'sample/case',
      version: '0.1.0',
      initial_prompt: 'Create greeting.txt',
      execution_mode: 'one_shot',
      setup: [],
      judging_criteria: [],
      checks,
    },
    treatment: { id: 'baseline', setup: [] },
    setup: [],
    interaction: {
      mode: 'one_shot',
      initial_prompt: 'Create greeting.txt',
      initial_prompt_source: 'case.initial_prompt',
      effective_prompt: 'Create greeting.txt',
      max_turns: 1,
    },
    evaluation: { judging_criteria: [], checks },
    agent,
    runtime: {
      adapter: 'docker',
      image: { kind: 'forge' },
      platform: 'linux/amd64',
      resources: {
        memory_bytes: 4 * 1024 * 1024 * 1024,
        cpu_count: 2,
        process_count: 512,
      },
    },
    limits: { run_timeout_ms: 30_000 },
  };
}

function recordingStore(
  delegate: RunArtifactStore,
  calls: string[],
): RunArtifactStore {
  return {
    async begin(runId) {
      calls.push('artifact:begin');
      const transaction = await delegate.begin(runId);
      return {
        async write(artifact) {
          calls.push(`artifact:write:${artifact.path}`);
          await transaction.write(artifact);
        },
        async commit(result) {
          calls.push('artifact:commit');
          return transaction.commit(result);
        },
        rollback: () => transaction.rollback(),
      };
    },
  };
}

function inertStore(): RunArtifactStore {
  return {
    async begin() {
      throw new Error('artifact store must not be reached');
    },
  };
}

function inertCommandRunner() {
  const runner = {
    async run() {
      if (this !== runner)
        throw new Error('Command runner receiver was not preserved.');
      return {
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        durationMs: 0,
      };
    },
  };
  return runner;
}

function inertInputProvider(): RunInputProvider {
  return {
    async inspect() {
      throw new Error('input provider must not be reached');
    },
    async read() {
      throw new Error('input provider must not be reached');
    },
    async listFiles() {
      throw new Error('input provider must not be reached');
    },
  };
}

function monotonicClock(): () => Date {
  let milliseconds = Date.parse('2026-09-15T00:00:00.000Z');
  return () => new Date(milliseconds++);
}
