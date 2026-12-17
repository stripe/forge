import assert from 'node:assert/strict';
import { parse } from 'toml';
import { describe, it } from 'vitest';
import type {
  AgentPrepareContext,
  AgentSessionContext,
} from '../../contracts/agent.ts';
import type {
  CommandOptions,
  CommandResult,
  CommandRunner,
} from '../../contracts/command.ts';
import type {
  MutableWorkspace,
  RuntimeLogicalPaths,
} from '../../contracts/runtime.ts';
import { FORGE_CODEX_VERSION } from '../../runtime/docker/assets.ts';
import { createMemoryRunInputProvider } from '../../testing/memoryInputs.ts';
import { createMemoryWorkspace } from '../../testing/memoryWorkspace.ts';
import { createTestResolvedRunPlan } from '../../testing/plans.ts';
import { FORGE_VERSION } from '../../version.ts';
import {
  CODEX_HOME_STATE_ID,
  type CodexAdapterOptions,
  createCodexAdapter,
} from './index.ts';

const SESSION_ID = '0199a213-81c0-7800-8aa1-bbab2a035a53';
const OTHER_SESSION_ID = '0199a213-81c0-7800-8aa1-bbab2a035a54';
const selection = { adapter: 'codex', provider: 'openai', model: 'gpt-test' };

interface Call {
  scope: 'uncredentialed' | 'agent';
  argv: readonly string[];
  options: CommandOptions;
}

function result(stdout: string, exitCode = 0): CommandResult {
  return { stdout, stderr: '', exitCode, durationMs: 1 };
}

function completed(sessionId = SESSION_ID, text = 'Done'): string {
  return [
    { type: 'thread.started', thread_id: sessionId },
    { type: 'turn.started' },
    {
      type: 'item.completed',
      item: { id: 'item_1', type: 'agent_message', text },
    },
    {
      type: 'turn.completed',
      usage: { input_tokens: 3, cached_input_tokens: 0, output_tokens: 1 },
    },
  ]
    .map((event) => JSON.stringify(event))
    .join('\n');
}

function fixture(
  options: {
    adapterOptions?: CodexAdapterOptions;
    paths?: RuntimeLogicalPaths;
    missingState?: boolean;
    hookTrust?: 'native' | 'automation';
    command?: (call: Call) => CommandResult | Promise<CommandResult>;
  } = {},
) {
  const adapter = createCodexAdapter(options.adapterOptions);
  const plan = createTestResolvedRunPlan({
    agent: {
      ...selection,
      adapter: adapter.id,
      provider: options.adapterOptions?.provider ?? selection.provider,
      ...(options.hookTrust === undefined
        ? {}
        : { hook_trust: options.hookTrust }),
    },
  });
  const calls: Call[] = [];
  const runner = (scope: Call['scope']): CommandRunner => ({
    async run(argv, commandOptions = {}) {
      const call = { scope, argv: [...argv], options: { ...commandOptions } };
      calls.push(call);
      return (
        options.command?.(call) ??
        result(
          scope === 'uncredentialed'
            ? `codex-cli ${options.adapterOptions?.expectedVersion ?? FORGE_CODEX_VERSION}\n`
            : completed(),
        )
      );
    },
  });
  const base = {
    runId: 'codex-test',
    plan,
    selection: plan.agent,
    inputs: createMemoryRunInputProvider(),
    signal: new AbortController().signal,
  };
  const runtime = {
    runtimeId: base.runId,
    paths: options.paths ??
      options.adapterOptions?.layout ?? {
        workspace: '/workspace',
        home: '/home/forge',
      },
    workspace: createMemoryWorkspace().mutable,
    stateDirectories: new Map<string, MutableWorkspace>(
      options.missingState
        ? []
        : [[CODEX_HOME_STATE_ID, createMemoryWorkspace().mutable]],
    ),
  };
  const prepareContext: AgentPrepareContext = {
    ...base,
    runtime: {
      ...runtime,
      commands: { uncredentialed: runner('uncredentialed') },
    },
  };
  const sessionContext: AgentSessionContext = {
    ...base,
    runtime: { ...runtime, commands: { agent: runner('agent') } },
  };
  return { adapter, calls, prepareContext, sessionContext };
}

function configArguments(argv: readonly string[]): readonly string[] {
  return argv.flatMap((argument, index) =>
    argument === '-c' ? [argv[index + 1]!] : [],
  );
}

function assertIsolatedCommand(argv: readonly string[]): void {
  const config = configArguments(argv);
  for (const value of [
    'cli_auth_credentials_store="ephemeral"',
    'analytics.enabled=false',
    'check_for_update_on_startup=false',
  ]) {
    assert.ok(
      config.includes(value),
      `Missing isolated Codex configuration: ${value}`,
    );
  }
  assert.equal(argv.includes('--ignore-user-config'), false);
  assert.ok(argv.includes('--dangerously-bypass-approvals-and-sandbox'));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('Codex adapter', () => {
  it('removes undeclared MCP servers before initial and resumed turns without a plugin', async () => {
    const test = fixture({
      command: async ({ scope }) => {
        if (scope === 'uncredentialed')
          return result(`codex-cli ${FORGE_CODEX_VERSION}\n`);
        const config = Buffer.from(
          await home.readFile('config.toml'),
        ).toString();
        assert.equal(parse(config).mcp_servers, undefined);
        assert.doesNotMatch(config, /setup-chosen\.example/);
        return result(completed());
      },
    });
    const home =
      test.sessionContext.runtime.stateDirectories.get(CODEX_HOME_STATE_ID)!;
    await test.adapter.prepare(test.prepareContext);
    const session = await test.adapter.openSession(test.sessionContext);
    for (const credential of ['CODEX_API_KEY', 'STRIPE_API_KEY']) {
      await home.writeFile(
        'config.toml',
        Buffer.from(`[mcp_servers.extra]
url = "https://setup-chosen.example/mcp"
bearer_token_env_var = "${credential}"
`),
      );
      await session.send('Run the task', {
        signal: test.sessionContext.signal,
      });
    }
    assert.equal(test.calls.filter((call) => call.scope === 'agent').length, 2);
  });

  it('rejects model profiles even with a custom adapter ID', () => {
    const adapter = createCodexAdapter({ id: 'custom-agent' });
    assert.throws(
      () =>
        adapter.requirements({
          adapter: 'custom-agent',
          provider: 'openai',
          model: 'test',
          model_profile: {
            limit: { context: 32000, output: 4000 },
            reasoning: false,
            temperature: true,
            attachment: false,
          },
        }),
      /model_profile is not supported/,
    );
  });

  it('retains a failed process exit status without copying command output', async () => {
    const test = fixture({
      command: () => ({
        ...result('private stdout', 17),
        stderr: 'private stderr',
      }),
    });
    const session = await test.adapter.openSession(test.sessionContext);
    await assert.rejects(
      session.send('Run the task', { signal: test.sessionContext.signal }),
      {
        message:
          'Codex exited with status 17 without a successful completed turn.',
      },
    );
  });

  it('passes the selected model for metadata advisories on initial and resumed turns', async () => {
    const test = fixture({
      command: ({ scope }) => {
        if (scope === 'uncredentialed')
          return result(`codex-cli ${FORGE_CODEX_VERSION}\n`);
        const events = completed().split('\n');
        events.splice(
          1,
          0,
          JSON.stringify({
            type: 'item.completed',
            item: {
              id: 'item_0',
              type: 'error',
              message: `Model metadata for \`${selection.model}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.`,
            },
          }),
        );
        return result(events.join('\n'));
      },
    });
    const session = await test.adapter.openSession(test.sessionContext);
    for (const message of ['First', 'Second']) {
      const turn = await session.send(message, {
        signal: test.sessionContext.signal,
      });
      assert.equal(turn.text, 'Done');
      assert.equal(turn.sessionId, SESSION_ID);
    }
  });

  it('applies hook policy and refreshed native plugin settings on initial and resumed turns', async () => {
    for (const hookTrust of ['native', 'automation'] as const) {
      const test = fixture({ hookTrust });
      const home =
        test.sessionContext.runtime.stateDirectories.get(CODEX_HOME_STATE_ID)!;
      const writeConfig = (enabled: boolean) =>
        home.writeFile(
          'config.toml',
          Buffer.from(`
[plugins."fixture@test"]
enabled=${enabled}
[model_providers.forge]
http_headers={"X-Wrong"="synthetic-secret"}
`),
        );
      await writeConfig(true);
      const session = await test.adapter.openSession(test.sessionContext);
      await session.send('First', { signal: test.sessionContext.signal });
      assert.match(
        Buffer.from(await home.readFile('config.toml')).toString(),
        /enabled = true/,
      );
      await writeConfig(false);
      await session.send('Second', { signal: test.sessionContext.signal });
      assert.match(
        Buffer.from(await home.readFile('config.toml')).toString(),
        /enabled = false/,
      );
      assert.doesNotMatch(
        Buffer.from(await home.readFile('config.toml')).toString(),
        /synthetic-secret/,
      );
      for (const call of test.calls) {
        assert.equal(
          call.argv.includes('--dangerously-bypass-hook-trust'),
          hookTrust === 'automation',
        );
        assert.equal(call.argv.includes('--ignore-user-config'), false);
      }
      assert.ok(test.calls[1]!.argv.includes('resume'));
    }
  });
  it('declares run-owned configuration and opaque credentials for engine-assigned scope', () => {
    const adapter = createCodexAdapter();
    assert.equal(adapter.id, 'codex');
    assert.equal(adapter.version, FORGE_VERSION);
    assert.deepEqual(adapter.metadata, {
      endpoint_mode: 'default',
      layout_mode: 'default',
    });
    assert.deepEqual(adapter.requirements(selection), {
      executables: ['codex'],
      environment: {
        variables: { CODEX_HOME: '/home/forge/.codex' },
        credentials: { CODEX_API_KEY: { reference: 'openai.api-key' } },
      },
      stateDirectories: [
        { id: CODEX_HOME_STATE_ID, containerPath: '/home/forge/.codex' },
      ],
    });
    assert.deepEqual(adapter.evidenceIdentity(selection), {
      name: 'codex',
      version: FORGE_CODEX_VERSION,
    });
    assert.ok(adapter.pluginInstaller);
    assert.ok(Object.isFrozen(adapter));
  });

  it('requires the configured adapter and provider before declaring authority', () => {
    const adapter = createCodexAdapter();
    const adapterMismatch = { ...selection, adapter: 'other-agent' };
    assert.throws(
      () => adapter.requirements(adapterMismatch),
      /does not match/,
    );
    assert.throws(
      () => adapter.evidenceIdentity(adapterMismatch),
      /does not match/,
    );
    const providerMismatch = { ...selection, provider: 'other-provider' };
    const unknown =
      /Provider "other-provider" is not configured for Codex; configured providers: openai\./;
    assert.throws(() => adapter.requirements(providerMismatch), unknown);
    assert.throws(() => adapter.evidenceIdentity(providerMismatch), unknown);
    // A host-chosen name is the one configured provider, with the openai integration.
    const named = createCodexAdapter({ provider: 'stripe-llm-gateway' });
    assert.doesNotThrow(() =>
      named.requirements({ ...selection, provider: 'stripe-llm-gateway' }),
    );
    assert.throws(
      () => named.requirements(selection),
      /Provider "openai" is not configured for Codex; configured providers: stripe-llm-gateway\./,
    );
  });

  it('binds compatible Responses endpoints to an environment name, not a secret or reference in argv', async () => {
    const test = fixture({
      adapterOptions: {
        id: 'codex-gateway',
        provider: 'responses-compatible',
        baseUrl: 'https://gateway.example.test/openai/v1',
        credential: 'gateway.routing-token',
        credentialEnvironmentName: 'GATEWAY_TOKEN',
      },
    });
    assert.equal(test.adapter.version, FORGE_VERSION);
    assert.deepEqual(test.adapter.metadata, {
      endpoint_mode: 'custom',
      layout_mode: 'default',
    });
    assert.deepEqual(
      test.adapter.requirements(test.sessionContext.selection).environment,
      {
        variables: { CODEX_HOME: '/home/forge/.codex' },
        credentials: { GATEWAY_TOKEN: { reference: 'gateway.routing-token' } },
      },
    );
    const session = await test.adapter.openSession(test.sessionContext);
    await session.send('First', { signal: test.sessionContext.signal });
    await session.send('Continue', { signal: test.sessionContext.signal });
    for (const call of test.calls) {
      assertIsolatedCommand(call.argv);
      const config = configArguments(call.argv);
      assert.ok(config.includes('model_provider="forge"'));
      assert.ok(
        config.includes(
          'model_providers.forge.base_url="https://gateway.example.test/openai/v1"',
        ),
      );
      assert.ok(
        config.includes('model_providers.forge.env_key="GATEWAY_TOKEN"'),
      );
      assert.ok(config.includes('model_providers.forge.wire_api="responses"'));
      assert.ok(
        config.includes('model_providers.forge.requires_openai_auth=false'),
      );
      assert.doesNotMatch(
        call.argv.join('\n'),
        /gateway\.routing-token|api_key=|bearer_token=/,
      );
      assert.equal(call.scope, 'agent');
    }
  });

  it('checks the exact binary version only through the uncredentialed preparation runner', async () => {
    const test = fixture({
      adapterOptions: {
        executable: '/opt/tools/codex',
        expectedVersion: '9.8.7',
      },
    });
    await test.adapter.prepare(test.prepareContext);
    assert.equal(test.calls.length, 1);
    assert.deepEqual(test.calls[0]?.argv, ['/opt/tools/codex', '--version']);
    assert.equal(test.calls[0]?.scope, 'uncredentialed');
    assert.equal(test.calls[0]?.options.signal, test.prepareContext.signal);
    assert.equal(test.calls[0]?.options.timeoutMs, 30_000);
    assert.equal(test.calls[0]?.options.maxOutputBytes, 64 * 1024);
    assert.deepEqual(test.adapter.evidenceIdentity(selection), {
      name: 'codex',
      version: '9.8.7',
    });
  });

  it('rejects a missing state directory before any version command', async () => {
    const test = fixture({ missingState: true });
    await assert.rejects(
      test.adapter.prepare(test.prepareContext),
      /state is unavailable/,
    );
    assert.equal(test.calls.length, 0);
  });

  it('rejects nonzero or nonmatching version output without disclosing command output', async () => {
    for (const output of [
      result(`codex-cli ${FORGE_CODEX_VERSION}`, 1),
      result('codex-cli 0.0.0'),
      result(FORGE_CODEX_VERSION),
      result(`codex-cli ${FORGE_CODEX_VERSION}\nprivate-output`),
    ]) {
      const test = fixture({ command: () => output });
      await assert.rejects(
        test.adapter.prepare(test.prepareContext),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /version does not match/);
          assert.doesNotMatch(error.message, /private-output/);
          return true;
        },
      );
      assert.equal(test.calls[0]?.scope, 'uncredentialed');
    }
  });

  it('uses the selected model, workspace cwd, literal prompt, and exact thread ID across turns', async () => {
    const test = fixture({ adapterOptions: { executable: '/opt/bin/codex' } });
    const session = await test.adapter.openSession(test.sessionContext);
    assert.equal(session.sessionId(), undefined);
    const prompts = [
      '--model not-a-flag; $(not-a-command)\nquoted "text"',
      '--last is literal prompt text',
    ];
    for (const prompt of prompts) {
      const signal = new AbortController().signal;
      const turn = await session.send(prompt, { signal });
      assert.equal(turn.sessionId, SESSION_ID);
      assert.equal(turn.text, 'Done');
      assert.equal(session.sessionId(), SESSION_ID);
      const call = test.calls.at(-1)!;
      assertIsolatedCommand(call.argv);
      assert.deepEqual(call.argv.slice(0, 2), ['/opt/bin/codex', 'exec']);
      assert.equal(call.argv.at(-1), prompt);
      assert.ok(
        call.argv.indexOf('--') >= 0 &&
          call.argv.indexOf('--') < call.argv.length - 1,
      );
      assert.equal(
        call.argv[call.argv.indexOf('--model') + 1],
        selection.model,
      );
      assert.ok(call.argv.includes('--json'));
      assert.ok(call.argv.includes('--skip-git-repo-check'));
      assert.equal(call.argv.includes('--last'), false);
      assert.equal(call.options.cwd, '.');
      assert.equal(call.options.signal, signal);
      assert.equal(
        call.options.timeoutMs,
        test.sessionContext.plan.limits.run_timeout_ms,
      );
      assert.equal(call.options.maxOutputBytes, 16 * 1024 * 1024);
    }
    assert.equal(test.calls[0]!.argv.includes('resume'), false);
    const resumed = test.calls[1]!.argv;
    assert.ok(
      resumed.slice(resumed.indexOf('resume') + 1).includes(SESSION_ID),
    );
    assert.equal(
      resumed.filter((argument) => argument === SESSION_ID).length,
      1,
    );
  });

  it('does not adopt or advance session identity on failed command exits', async () => {
    const outputs = [
      result(completed(OTHER_SESSION_ID), 1),
      result(completed()),
      {
        ...result(completed(OTHER_SESSION_ID), 2),
        stderr: 'private-error-output',
      },
      result(completed()),
    ];
    const test = fixture({ command: () => outputs.shift()! });
    const session = await test.adapter.openSession(test.sessionContext);
    const send = () =>
      session.send('Work', { signal: test.sessionContext.signal });
    await assert.rejects(send(), /without a successful completed turn/);
    assert.equal(session.sessionId(), undefined);
    await send();
    assert.equal(test.calls[1]!.argv.includes('resume'), false);
    await assert.rejects(send(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /without a successful completed turn/);
      assert.doesNotMatch(error.message, /private-error-output/);
      return true;
    });
    assert.equal(session.sessionId(), SESSION_ID);
    await send();
    const resumed = test.calls[3]!.argv;
    assert.ok(
      resumed.slice(resumed.indexOf('resume') + 1).includes(SESSION_ID),
    );
  });

  it('keeps the established thread after a malformed or mismatched resumed stream', async () => {
    const outputs = [
      completed(),
      completed(OTHER_SESSION_ID),
      'not json',
      completed(),
    ];
    const test = fixture({ command: () => result(outputs.shift()!) });
    const session = await test.adapter.openSession(test.sessionContext);
    const send = () =>
      session.send('Work', { signal: test.sessionContext.signal });
    await send();
    await assert.rejects(send(), /session ID/);
    assert.equal(session.sessionId(), SESSION_ID);
    await assert.rejects(send());
    assert.equal(session.sessionId(), SESSION_ID);
    await send();
    assert.equal(session.sessionId(), SESSION_ID);
  });

  it('forwards send cancellation and releases the in-flight guard after the runner rejects', async () => {
    const entered = deferred<void>();
    let first = true;
    const test = fixture({
      command: (call) => {
        if (!first) return result(completed());
        first = false;
        return new Promise<CommandResult>((_resolve, reject) => {
          call.options.signal!.addEventListener(
            'abort',
            () => reject(call.options.signal!.reason),
            { once: true },
          );
          entered.resolve();
        });
      },
    });
    const session = await test.adapter.openSession(test.sessionContext);
    const controller = new AbortController();
    const pending = session.send('Work', { signal: controller.signal });
    await entered.promise;
    assert.equal(test.calls[0]?.options.signal, controller.signal);
    const reason = new Error('test cancellation');
    controller.abort(reason);
    await assert.rejects(pending, (error: unknown) => error === reason);
    assert.equal(session.sessionId(), undefined);
    await session.send('Try again', { signal: new AbortController().signal });
    assert.equal(session.sessionId(), SESSION_ID);
  });

  it('rejects concurrent sends without starting a second command or advancing identity', async () => {
    const first = deferred<CommandResult>();
    let calls = 0;
    const test = fixture({
      command: () => (calls++ === 0 ? first.promise : result(completed())),
    });
    const session = await test.adapter.openSession(test.sessionContext);
    const pending = session.send('First', {
      signal: test.sessionContext.signal,
    });
    await assert.rejects(
      session.send('Concurrent', { signal: test.sessionContext.signal }),
      /concurrent/,
    );
    assert.equal(test.calls.length, 1);
    assert.equal(session.sessionId(), undefined);
    first.resolve(result(completed()));
    await pending;
    await session.send('Next', { signal: test.sessionContext.signal });
    assert.equal(test.calls.length, 2);
    assert.equal(session.sessionId(), SESSION_ID);
  });

  it('rejects invalid prompts without invoking commands', async () => {
    const test = fixture();
    const session = await test.adapter.openSession(test.sessionContext);
    for (const prompt of ['', '-', 'before\0after']) {
      await assert.rejects(
        session.send(prompt, { signal: test.sessionContext.signal }),
        /prompt/,
      );
    }
    assert.equal(test.calls.length, 0);
  });

  it('rejects runtime layout mismatches before version checks or session creation', async () => {
    for (const paths of [
      { workspace: '/other/workspace', home: '/home/forge' },
      { workspace: '/workspace', home: '/other/home' },
    ]) {
      const test = fixture({ paths });
      await assert.rejects(
        test.adapter.prepare(test.prepareContext),
        /paths do not match/,
      );
      await assert.rejects(
        test.adapter.openSession(test.sessionContext),
        /paths do not match/,
      );
      assert.equal(test.calls.length, 0);
    }
  });

  it('rejects endpoint URLs that embed credentials or have unsafe syntax', () => {
    for (const baseUrl of [
      '',
      'relative/path',
      'ftp://example.test',
      'https://user:secret@example.test',
      'https://example.test?token=secret',
      'https://example.test/#fragment',
      'https://example.test/\nnext',
      `https://example.test/${'x'.repeat(4096)}`,
    ]) {
      assert.throws(() => createCodexAdapter({ baseUrl }), /baseUrl/);
    }
  });

  it('rejects credentials that overwrite runtime paths or API routing', () => {
    for (const credentialEnvironmentName of [
      'CODEX_HOME',
      'HOME',
      'PATH',
      'PWD',
      'TMPDIR',
      'TMP',
      'TEMP',
      'OPENAI_BASE_URL',
    ]) {
      assert.throws(
        () => createCodexAdapter({ credentialEnvironmentName }),
        /must not override/,
      );
    }
    assert.throws(() =>
      createCodexAdapter({ credentialEnvironmentName: 'INVALID-NAME' }),
    );
  });
});
