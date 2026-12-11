import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { reportPluginInstallations } from '../../../test/fixtures/pluginReport.ts';
import type { CommandResult, CommandRunner } from '../../contracts/command.ts';
import type { PluginSelectionV1 } from '../../model/types.ts';
import {
  createMemoryWorkspace,
  type MemoryWorkspaceFixture,
} from '../../testing/memoryWorkspace.ts';
import type { ClaudeCodeLayout } from './layout.ts';
import {
  CLAUDE_PLUGIN_STATE_ID,
  CLAUDE_PLUGIN_STATE_PATH,
  createClaudePluginInstaller,
} from './plugins.ts';

const relay = { url: 'http://127.0.0.1:12345/mcp', token: 'a'.repeat(64) };

const CATALOG_COMMIT = 'a'.repeat(40);
const PLUGIN_COMMIT = 'b'.repeat(40);
const MARKETPLACE_REPOSITORY =
  'https://github.com/anthropics/claude-plugins-official.git';
const PLUGIN_REPOSITORY = 'https://github.com/stripe/ai.git';
const LATEST_VERSION = '0.9.2';
const DEFAULT_CATALOG_SOURCE = {
  source: 'git-subdir',
  url: PLUGIN_REPOSITORY,
  path: 'providers/claude/plugin',
  ref: 'main',
  sha: PLUGIN_COMMIT,
} as const;

const distribution: PluginSelectionV1 = {
  plugin: 'stripe@claude-plugins-official',
  marketplace: 'anthropics/claude-plugins-official',
};

// Native `plugin list --json` rows from Claude Code 2.1.337. These bundled
// plugins are absent from installed_plugins.json and have no cache directory.
const bundledPluginRows = [
  'cc-plugin-agents-md@builtin',
  'cc-plugin-plugin-authoring@builtin',
  'cc-plugin-privacy@builtin',
  'cc-plugin-telemetry@builtin',
  'cc-plugin-verbs@builtin',
].map((id) => ({ id, version: 'unknown', scope: 'user', enabled: true }));

describe('Claude plugin installer', () => {
  it('verifies installed plugins when Claude 2.1.337 also lists its bundled plugins', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, {
      additionalListRows: bundledPluginRows,
    });
    const receipt = await installerPreflight().install(
      installContext(state, harness.commands),
    );
    assert.equal(receipt.native_plugin_id, distribution.plugin);
    assert.equal(receipt.source.commit, PLUGIN_COMMIT);
    assert.equal(receipt.installed_tree.file_count, 1);
    assert.deepEqual(Object.keys(readInstalledState(state)), [
      distribution.plugin,
    ]);
  });

  it('rejects unexpected or malformed rows alongside the bundled plugins', async () => {
    for (const row of [
      { ...bundledPluginRows[0], id: 'unexpected@builtin' },
      { ...bundledPluginRows[0], id: 'cc-plugin-agents-md@unexpected' },
      { ...bundledPluginRows[0], installPath: '/outside/plugin' },
      { ...bundledPluginRows[0], version: '1.0.0' },
      { ...bundledPluginRows[0], enabled: false },
      { ...bundledPluginRows[0], errors: ['load failed'] },
      { ...bundledPluginRows[0], errorDetails: ['load failed'] },
    ]) {
      const state = createMemoryWorkspace();
      const harness = nativeCommandHarness(state, {
        additionalListRows: [row],
      });
      await assert.rejects(
        installerPreflight().install(installContext(state, harness.commands)),
        /invalid installed plugin|installed plugin load error|unexpected plugin dependency/,
      );
    }
  });

  it('still rejects undeclared installed records when bundled plugins are listed', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, {
      additionalListRows: bundledPluginRows,
    });
    const commands: CommandRunner = {
      async run(argv, options) {
        const output = await harness.commands.run(argv, options);
        if (argv.includes('list')) {
          const plugins = readInstalledState(state);
          plugins['cc-plugin-agents-md@builtin'] = [
            {
              scope: 'user',
              version: 'unknown',
              installPath: `${CLAUDE_PLUGIN_STATE_PATH}/cache/builtin/cc-plugin-agents-md/unknown`,
            },
          ];
          await state.mutable.writeFile(
            'installed_plugins.json',
            Buffer.from(JSON.stringify({ version: 2, plugins })),
          );
        }
        return output;
      },
    };
    await assert.rejects(
      installerPreflight().install(installContext(state, commands)),
      /installed plugin state contains an unexpected plugin/,
    );
  });

  it('keeps the bundle fingerprint stable across relay connections while configuring each run', async () => {
    let previousTree: unknown;
    for (const connection of [
      relay,
      { url: 'http://127.0.0.1:23456/mcp', token: 'b'.repeat(64) },
    ]) {
      const state = createMemoryWorkspace();
      const harness = nativeCommandHarness(state);
      const root = `cache/claude-plugins-official/stripe/${LATEST_VERSION}`;
      await state.mutable.writeFile(
        `${root}/.mcp.json`,
        Buffer.from(
          JSON.stringify({
            mcpServers: {
              stripe: { type: 'http', url: 'https://mcp.stripe.com' },
            },
          }),
        ),
      );
      const receipt = await installerPreflight(distribution, [
        'stripe',
      ]).install({
        ...installContext(state, harness.commands),
        pluginMcpConnections: { stripe: connection },
      });
      if (previousTree) assert.deepEqual(receipt.installed_tree, previousTree);
      previousTree = receipt.installed_tree;
      const configured = JSON.parse(
        Buffer.from(
          await state.mutable.readFile(`${root}/.mcp.json`),
        ).toString(),
      );
      assert.equal(
        configured.mcpServers.stripe.headers.Authorization,
        `Bearer ${connection.token}`,
      );
      assert.equal(configured.mcpServers.stripe.url, connection.url);
      assert.equal(Object.hasOwn(receipt, 'mcp_servers'), false);
      assert.ok(!JSON.stringify(harness.calls).includes('STRIPE_API_KEY'));
    }
  });

  it('installs and verifies receipts against the explicit separate configuration root', async () => {
    const layout: ClaudeCodeLayout = {
      workspace: '/tmp/run-123/workspace',
      home: '/tmp/run-123/home',
      configDirectory: '/tmp/run-123/session',
    };
    const pluginStatePath = `${layout.configDirectory}/plugins`;
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, { pluginStatePath });
    const prepared = createClaudePluginInstaller({
      adapterId: 'claude-code',
      executable: 'claude',
      layout,
    }).preflight(distribution, {
      selection: {
        adapter: 'claude-code',
        provider: 'anthropic',
        model: 'claude-test',
      },
      runtime: runtimeSelection(),
    });
    assert.equal(
      prepared.requirements.stateDirectories[0]?.containerPath,
      pluginStatePath,
    );
    const receipt = await prepared.install({
      ...installContext(state, harness.commands),
      paths: layout,
    });
    assert.equal(receipt.native_plugin_id, distribution.plugin);
    assert.equal(
      readInstalledState(state)[distribution.plugin]?.[0]?.installPath,
      `${pluginStatePath}/cache/claude-plugins-official/stripe/${LATEST_VERSION}`,
    );

    const otherState = createMemoryWorkspace();
    const otherHarness = nativeCommandHarness(otherState, {
      pluginStatePath,
      listedInstallPath: `${CLAUDE_PLUGIN_STATE_PATH}/cache/claude-plugins-official/stripe/${LATEST_VERSION}`,
    });
    await assert.rejects(
      prepared.install({
        ...installContext(otherState, otherHarness.commands),
        paths: layout,
      }),
      /invalid installed plugin/,
    );
  });

  it('rejects a mismatched runtime layout before reading or installing plugin state', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state);
    await assert.rejects(
      installerPreflight().install({
        ...installContext(state, harness.commands),
        paths: { workspace: '/another/workspace', home: '/home/forge' },
      }),
      /do not match the declared layout/,
    );
    assert.equal(harness.calls.length, 0);
    assert.equal(state.snapshot().size, 0);
  });

  it('records the observed source identities and initial installed content snapshot', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, { requireSafeDirectory: true });
    const prepared = createClaudePluginInstaller({
      adapterId: 'claude-code',
      executable: 'claude',
    }).preflight(distribution, {
      selection: {
        adapter: 'claude-code',
        provider: 'anthropic',
        model: 'claude-test',
      },
      runtime: runtimeSelection(),
    });

    assert.deepEqual(prepared.requirements, {
      executables: ['claude', 'env', 'git'],
      stateDirectories: [
        {
          id: CLAUDE_PLUGIN_STATE_ID,
          containerPath: '/home/forge/.claude/plugins',
          sealAfterSetup: false,
        },
      ],
    });
    const receipt = await prepared.install(
      installContext(state, harness.commands),
    );

    assert.equal(
      harness.calls.some((argv) => argv.includes('update')),
      false,
    );
    const add = harness.calls.find(
      (argv) => argv.includes('marketplace') && argv.includes('add'),
    )!;
    assert.equal(add[add.indexOf('add') + 1], distribution.marketplace);
    const marketplacePath = `${CLAUDE_PLUGIN_STATE_PATH}/marketplaces/claude-plugins-official`;
    for (const argv of harness.calls.filter((command) =>
      command.includes('git'),
    )) {
      assert.deepEqual(
        argv.filter((argument) => argument.startsWith('safe.directory=')),
        [`safe.directory=${marketplacePath}`],
      );
    }
    assert.equal(
      harness.calls.some((argv) => argv.includes('ln')),
      false,
    );
    assert.equal(
      harness.calls.some((argv) =>
        argv.some((arg) =>
          /^(HOME|CLAUDE_CODE_PLUGIN_(SEED|CACHE)_DIR)=/.test(arg),
        ),
      ),
      false,
    );

    const install = harness.calls.find(
      (argv) => argv.includes('plugin') && argv.includes('install'),
    )!;
    const nativeId = install[install.indexOf('install') + 1]!;
    assert.equal(nativeId, distribution.plugin);
    assert.equal(state.snapshot().has('session-settings.json'), false);

    const catalog = JSON.parse(
      Buffer.from(
        state
          .snapshot()
          .get(
            'marketplaces/claude-plugins-official/.claude-plugin/marketplace.json',
          )!,
      ).toString('utf8'),
    ) as { name: string; plugins: Array<{ name: string }> };
    assert.equal(catalog.name, 'claude-plugins-official');
    assert.deepEqual(
      catalog.plugins.map(({ name }) => name),
      ['stripe', 'formatter'],
    );
    assert.deepEqual(receipt, {
      adapter: 'claude-code',
      plugin: distribution.plugin,
      marketplace: distribution.marketplace,
      marketplace_commit: CATALOG_COMMIT,
      native_plugin_id: nativeId,
      version: LATEST_VERSION,
      source: {
        kind: 'git-subdir',
        commit: PLUGIN_COMMIT,
        path: 'providers/claude/plugin',
      },
      installed_tree: {
        format: 'forge-plugin-tree-v1',
        sha256: receipt.installed_tree.sha256,
        entry_count: 2,
        file_count: 1,
        size_bytes: Buffer.byteLength(
          JSON.stringify({ name: 'stripe', version: LATEST_VERSION }),
        ),
      },
    });
    assert.match(receipt.installed_tree.sha256, /^sha256:[a-f0-9]{64}$/);
  });

  it('reports identical native installations as the same on their recorded fields', async () => {
    const install = async (installedVersion = LATEST_VERSION) => {
      const state = createMemoryWorkspace();
      const harness = nativeCommandHarness(state, { installedVersion });
      return installerPreflight().install(
        installContext(state, harness.commands),
      );
    };
    const first = await install();
    const second = await install();
    assert.equal(Object.hasOwn(first, 'dropped_parts'), false);
    const comparison = reportPluginInstallations([[first], [second]])
      .plugin_bundle_comparisons![0]!;
    assert.equal(comparison.status, 'same');
    assert.deepEqual(comparison.compared_fields, [
      {
        installation_index: 0,
        fields: [
          'plugin',
          'marketplace',
          'version',
          'source.kind',
          'source.path',
          'source.commit',
          'installed_tree',
        ],
      },
    ]);
    const changed = await install('2.0.0');
    assert.equal(
      reportPluginInstallations([[first], [changed]])
        .plugin_bundle_comparisons![0]!.status,
      'different',
    );
  });

  it('reuses the registered marketplace across repeated plugin setup', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state);
    const context = installContext(state, harness.commands);
    await installerPreflight().install(context);
    await installerPreflight().install(context);
    assert.equal(
      harness.calls.filter((argv) => argv.includes('add')).length,
      1,
    );
    assert.equal(
      harness.calls.some((argv) => argv.includes('update')),
      false,
    );
  });

  it('preserves earlier plugins when installing another entry from the same marketplace', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state);
    const context = installContext(state, harness.commands);
    await installerPreflight().install(context);
    const receipt = await installerPreflight({
      ...distribution,
      plugin: 'formatter@claude-plugins-official',
    }).install(context);
    assert.equal(
      harness.calls.filter((argv) => argv.includes('add')).length,
      1,
    );
    assert.equal(receipt.native_plugin_id, 'formatter@claude-plugins-official');
    assert.deepEqual(Object.keys(readInstalledState(state)).sort(), [
      'formatter@claude-plugins-official',
      distribution.plugin,
    ]);
  });

  it('rejects a registered marketplace pointing at another repository or path', async () => {
    for (const override of [
      { source: { source: 'github', repo: 'other/marketplace' } },
      { installLocation: '/workspace/marketplace' },
    ]) {
      const state = createMemoryWorkspace({
        'known_marketplaces.json': JSON.stringify({
          'claude-plugins-official': {
            source: { source: 'github', repo: distribution.marketplace },
            installLocation: `${CLAUDE_PLUGIN_STATE_PATH}/marketplaces/claude-plugins-official`,
            ...override,
          },
        }),
      });
      const harness = nativeCommandHarness(state);
      await assert.rejects(
        installerPreflight().install(installContext(state, harness.commands)),
        /does not match its repository or path/,
      );
      assert.equal(harness.calls.length, 0);
    }
  });

  it('rejects a fetched checkout whose origin differs from the selected repository', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, {
      origin: 'https://github.com/other/repo.git',
    });
    await assert.rejects(
      installerPreflight().install(installContext(state, harness.commands)),
      /checkout does not match its repository/,
    );
    assert.equal(
      harness.calls.some((argv) => argv.includes('install')),
      false,
    );
  });

  it('accepts a native checkout origin without the optional .git suffix', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, {
      origin: MARKETPLACE_REPOSITORY.replace(/\.git$/, ''),
    });
    await installerPreflight().install(installContext(state, harness.commands));
  });

  it('reads and records the captured marketplace snapshot', async () => {
    const state = createMemoryWorkspace();
    const commit = 'd'.repeat(40);
    const harness = nativeCommandHarness(state, { marketplaceCommit: commit });
    const receipt = await installerPreflight().install(
      installContext(state, harness.commands),
    );
    assert.equal(receipt.marketplace_commit, commit);
    const readCatalog = harness.calls.find((argv) => argv.includes('show'))!;
    assert.equal(
      readCatalog.at(-1),
      `${commit}:.claude-plugin/marketplace.json`,
    );
  });

  it('rejects a marketplace checkout without a full lowercase Git commit', async () => {
    for (const marketplaceCommit of ['not-a-commit', 'A'.repeat(40)]) {
      const state = createMemoryWorkspace();
      const harness = nativeCommandHarness(state, { marketplaceCommit });
      await assert.rejects(
        installerPreflight().install(installContext(state, harness.commands)),
        /did not resolve to a Git commit/,
      );
      assert.equal(
        harness.calls.some((argv) => argv.includes('install')),
        false,
      );
    }
  });

  it('requires its plugin state before running commands', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state);
    const context = installContext(state, harness.commands);
    context.stateDirectories.delete(CLAUDE_PLUGIN_STATE_ID);
    await assert.rejects(
      installerPreflight().install(context),
      /state is unavailable/,
    );
    assert.equal(harness.calls.length, 0);
  });

  it('rejects a catalog whose selected entry has an unsafe source', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, {
      catalogSource: {
        source: 'git-subdir',
        url: PLUGIN_REPOSITORY,
        path: 'providers/claude/plugin',
        sha: 'not-a-commit',
      },
    });
    const prepared = installerPreflight();

    await assert.rejects(
      prepared.install(installContext(state, harness.commands)),
      /source/,
    );
    assert.equal(
      harness.calls.some((argv) => argv.includes('install')),
      false,
    );
  });

  it('rejects paths outside the receipt contract before native installation', async () => {
    for (const pluginPath of ['c:x', 'a'.repeat(256), 'é'.repeat(128)]) {
      for (const catalogSource of [
        `./${pluginPath}`,
        { source: 'git-subdir', url: PLUGIN_REPOSITORY, path: pluginPath },
        { source: 'url', url: PLUGIN_REPOSITORY, path: pluginPath },
      ]) {
        const state = createMemoryWorkspace();
        const harness = nativeCommandHarness(state, { catalogSource });
        await assert.rejects(
          installerPreflight().install(installContext(state, harness.commands)),
          /source|path/,
        );
        assert.equal(
          harness.calls.some((argv) => argv.includes('install')),
          false,
        );
      }
    }
  });

  it('supports latest entries stored in the marketplace or in an archive', async () => {
    for (const candidate of [
      {
        version: '1.0.0',
        source: './plugins/formatter',
      },
      {
        version: '2.0.0',
        source: {
          source: 'archive',
          url: 'https://artifacts.example.test/plugin-2.0.0.zip',
          sha256: 'c'.repeat(64),
        },
      },
    ]) {
      const state = createMemoryWorkspace();
      const harness = nativeCommandHarness(state, {
        catalogSource: candidate.source,
        installedVersion: candidate.version,
      });
      const receipt = await installerPreflight().install(
        installContext(state, harness.commands),
      );
      assert.ok(
        state
          .snapshot()
          .has(
            `cache/claude-plugins-official/stripe/${candidate.version}/.claude-plugin/plugin.json`,
          ),
      );
      assert.deepEqual(
        receipt.source,
        typeof candidate.source === 'string'
          ? {
              kind: 'marketplace-path',
              path: 'plugins/formatter',
              commit: CATALOG_COMMIT,
            }
          : { kind: 'archive', path: '.' },
      );
    }
  });

  it('accepts a commit-pinned url source with an exact plugin subdirectory', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, {
      catalogSource: {
        source: 'url',
        url: PLUGIN_REPOSITORY,
        path: 'providers/claude/plugin',
        sha: PLUGIN_COMMIT,
      },
    });

    await installerPreflight().install(installContext(state, harness.commands));

    assert.ok(state.snapshot().has('installed_plugins.json'));
  });

  it('rejects a native commit which differs from the catalog source assertion', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, {
      installedCommit: 'c'.repeat(40),
    });
    await assert.rejects(
      installerPreflight().install(installContext(state, harness.commands)),
      /does not match the marketplace commit/,
    );
  });

  it('rejects a missing native commit when the catalog supplies an assertion', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, { installedCommit: null });
    await assert.rejects(
      installerPreflight().install(installContext(state, harness.commands)),
      /does not match the marketplace commit/,
    );
  });

  it('accepts an unpinned Git source without requiring observed commit metadata', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, {
      catalogSource: { source: 'github', repo: 'example/plugin', ref: 'main' },
      installedCommit: null,
    });
    const receipt = await installerPreflight().install(
      installContext(state, harness.commands),
    );
    assert.deepEqual(receipt.source, { kind: 'github', path: '.' });
  });

  it('records the native source revision when an unpinned Git source reports one', async () => {
    const state = createMemoryWorkspace();
    const commit = 'd'.repeat(40);
    const harness = nativeCommandHarness(state, {
      catalogSource: { source: 'github', repo: 'example/plugin', ref: 'main' },
      installedCommit: commit,
    });
    const receipt = await installerPreflight().install(
      installContext(state, harness.commands),
    );
    assert.deepEqual(receipt.source, { kind: 'github', commit, path: '.' });
  });

  it('rejects a malformed source revision reported by an unpinned Git installation', async () => {
    for (const installedCommit of ['not-a-commit', 'D'.repeat(40)]) {
      const state = createMemoryWorkspace();
      const harness = nativeCommandHarness(state, {
        catalogSource: {
          source: 'github',
          repo: 'example/plugin',
          ref: 'main',
        },
        installedCommit,
      });
      await assert.rejects(
        installerPreflight().install(installContext(state, harness.commands)),
        /returned an invalid Git commit/,
      );
    }
  });

  it('accepts the version currently resolved by the marketplace', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, { installedVersion: '0.9.3' });
    const prepared = installerPreflight();

    await prepared.install(installContext(state, harness.commands));

    const installed = JSON.parse(
      Buffer.from(state.snapshot().get('installed_plugins.json')!).toString(
        'utf8',
      ),
    ) as { plugins: Record<string, Array<{ version: string }>> };
    assert.equal(Object.values(installed.plugins)[0]?.[0]?.version, '0.9.3');
  });

  it('rejects an unplanned transitive plugin dependency', async () => {
    const state = createMemoryWorkspace();
    const harness = nativeCommandHarness(state, { extraPlugin: true });
    const prepared = installerPreflight();

    await assert.rejects(
      prepared.install(installContext(state, harness.commands)),
      /unexpected plugin dependency/,
    );
  });

  it('rejects a capability invoked for a different adapter', () => {
    assert.throws(
      () =>
        createClaudePluginInstaller({
          adapterId: 'claude-code',
          executable: 'claude',
        }).preflight(distribution, {
          selection: {
            adapter: 'other-agent',
            provider: 'anthropic',
            model: 'model',
          },
          runtime: runtimeSelection(),
        }),
      /does not match/,
    );
  });
});

function installerPreflight(
  selected: PluginSelectionV1 = distribution,
  mcpServers?: readonly import('../../model/types.ts').PluginMcpServerId[],
) {
  return createClaudePluginInstaller({
    adapterId: 'claude-code',
    executable: 'claude',
  }).preflight(selected, {
    selection: {
      adapter: 'claude-code',
      provider: 'anthropic',
      model: 'claude-test',
    },
    runtime: runtimeSelection(),
    ...(mcpServers ? { mcpServers } : {}),
  });
}

function runtimeSelection() {
  return {
    adapter: 'docker' as const,
    image: { kind: 'forge' as const },
    platform: 'linux/amd64' as const,
    resources: {
      memory_bytes: 1024 * 1024 * 1024,
      cpu_count: 1,
      process_count: 128,
    },
  };
}

function installContext(
  state: MemoryWorkspaceFixture,
  commands: CommandRunner,
) {
  return {
    runId: 'run-plugin',
    pluginMcpConnections: { stripe: relay },
    paths: { workspace: '/workspace', home: '/home/forge' },
    stateDirectories: new Map([[CLAUDE_PLUGIN_STATE_ID, state.mutable]]),
    commands,
    signal: new AbortController().signal,
  };
}

function nativeCommandHarness(
  state: MemoryWorkspaceFixture,
  options: {
    readonly catalogSource?: unknown;
    readonly installedVersion?: string;
    readonly marketplaceCommit?: string;
    readonly installedCommit?: string | null;
    readonly extraPlugin?: boolean;
    readonly origin?: string;
    readonly requireSafeDirectory?: boolean;
    readonly pluginStatePath?: string;
    readonly listedInstallPath?: string;
    readonly additionalListRows?: readonly unknown[];
  } = {},
): { readonly commands: CommandRunner; readonly calls: readonly string[][] } {
  const calls: string[][] = [];
  const pluginStatePath = options.pluginStatePath ?? CLAUDE_PLUGIN_STATE_PATH;
  const catalogSource = options.catalogSource ?? DEFAULT_CATALOG_SOURCE;
  const catalog = JSON.stringify({
    name: 'claude-plugins-official',
    owner: { name: 'Anthropic' },
    plugins: [
      {
        name: 'stripe',
        source: catalogSource,
      },
      {
        name: 'formatter',
        source: './plugins/formatter',
      },
    ],
  });

  const commands: CommandRunner = {
    async run(argv): Promise<CommandResult> {
      const command = [...argv];
      calls.push(command);
      const gitIndex = command.indexOf('git');
      if (gitIndex >= 0) {
        const git = command.slice(gitIndex + 1);
        const root = git.includes('-C')
          ? git[git.indexOf('-C') + 1]
          : undefined;
        assert.equal(
          root,
          `${pluginStatePath}/marketplaces/claude-plugins-official`,
        );
        if (
          options.requireSafeDirectory &&
          !git.includes(`safe.directory=${root}`)
        ) {
          return {
            ...result(),
            exitCode: 128,
            stderr: 'fatal: detected dubious ownership',
          };
        }
        if (git.includes('rev-parse'))
          return result(options.marketplaceCommit ?? CATALOG_COMMIT);
        if (git.includes('get-url'))
          return result(options.origin ?? MARKETPLACE_REPOSITORY);
        if (git.includes('show')) return result(catalog);
        assert.fail('Unexpected Git command.');
      }

      const marketplaceIndex = command.indexOf('marketplace');
      if (marketplaceIndex >= 0 && command[marketplaceIndex + 1] === 'add') {
        assert.equal(command[marketplaceIndex + 2], distribution.marketplace);
        const relative = 'marketplaces/claude-plugins-official';
        await state.mutable.writeFile(
          `${relative}/.git/HEAD`,
          Buffer.from('ref'),
        );
        await state.mutable.writeFile(
          `${relative}/.claude-plugin/marketplace.json`,
          Buffer.from(catalog),
        );
        await state.mutable.writeFile(
          'known_marketplaces.json',
          Buffer.from(
            JSON.stringify({
              'claude-plugins-official': {
                source: { source: 'github', repo: distribution.marketplace },
                installLocation: `${pluginStatePath}/${relative}`,
              },
            }),
          ),
        );
        return result('Successfully added marketplace');
      }

      const installIndex = command.indexOf('install');
      if (installIndex >= 0) {
        const nativePluginId = command[installIndex + 1]!;
        const [plugin, marketplace] = nativePluginId.split('@');
        const version = options.installedVersion ?? LATEST_VERSION;
        const installPath = `${pluginStatePath}/cache/${marketplace}/${plugin}/${version}`;
        const relativeInstallPath = stateRelativePath(
          installPath,
          pluginStatePath,
        );
        await state.mutable.writeFile(
          `${relativeInstallPath}/.claude-plugin/plugin.json`,
          Buffer.from(JSON.stringify({ name: plugin, version })),
        );
        const plugins = readInstalledState(state);
        const commit =
          options.installedCommit === null
            ? undefined
            : (options.installedCommit ??
              (plugin === 'stripe'
                ? catalogSourceCommit(catalogSource)
                : undefined));
        plugins[nativePluginId] = [
          {
            scope: 'user',
            installPath,
            version,
            ...(commit === undefined ? {} : { gitCommitSha: commit }),
          },
        ];
        if (options.extraPlugin) {
          plugins['dependency@unexpected'] = [
            {
              scope: 'user',
              installPath: `${pluginStatePath}/cache/unexpected/dependency/1.0.0`,
              version: '1.0.0',
            },
          ];
        }
        await state.mutable.writeFile(
          'installed_plugins.json',
          Buffer.from(JSON.stringify({ version: 2, plugins })),
        );
        return result(
          JSON.stringify({
            command: 'install',
            outcome: 'ok',
            plugin: nativePluginId,
            pluginId: nativePluginId,
            scope: 'user',
            message: 'installed',
          }),
        );
      }

      if (command.includes('list')) {
        const rows = Object.entries(readInstalledState(state)).map(
          ([id, records]) => ({
            ...records[0],
            id,
            enabled: true,
            ...(options.listedInstallPath === undefined
              ? {}
              : { installPath: options.listedInstallPath }),
          }),
        );
        return result(
          JSON.stringify([...rows, ...(options.additionalListRows ?? [])]),
        );
      }
      assert.fail('Unexpected native command.');
    },
  };
  return { commands, calls };
}

interface NativeInstalledRecord {
  scope: 'user';
  installPath: string;
  version: string;
  gitCommitSha?: string;
}

function readInstalledState(
  state: MemoryWorkspaceFixture,
): Record<string, NativeInstalledRecord[]> {
  const file = state.snapshot().get('installed_plugins.json');
  if (file === undefined) return {};
  return (
    JSON.parse(Buffer.from(file).toString('utf8')) as {
      plugins: Record<string, NativeInstalledRecord[]>;
    }
  ).plugins;
}

function stateRelativePath(
  absolutePath: string,
  pluginStatePath: string,
): string {
  assert.ok(absolutePath.startsWith(`${pluginStatePath}/`));
  return absolutePath.slice(pluginStatePath.length + 1);
}

function catalogSourceCommit(source: unknown): string | undefined {
  return source !== null &&
    typeof source === 'object' &&
    'sha' in source &&
    typeof source.sha === 'string'
    ? source.sha
    : undefined;
}

function result(stdout = ''): CommandResult {
  return { stdout, stderr: '', exitCode: 0, durationMs: 1 };
}
