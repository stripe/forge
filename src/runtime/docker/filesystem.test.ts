import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { WorkspaceEntryLimitError } from '../../contracts/runtime.ts';
import {
  createHostCommandRunner,
  type HostCommandOptions,
} from '../processCommandRunner.ts';
import { createOwnedWorkspace } from '../workspace.ts';
import { createDockerFilesystem, readFilesystemHelper } from './filesystem.ts';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});
async function root() {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-filesystem-'));
  roots.push(value);
  return value;
}

async function fixture(prefix = '') {
  const directory = await root();
  const helper = await readFilesystemHelper();
  const calls: { argv: readonly string[]; options: HostCommandOptions }[] = [];
  const runner = createHostCommandRunner();
  const host = await createOwnedWorkspace(directory);
  const filesystem = createDockerFilesystem({
    dockerExecutable: 'docker',
    containerName: 'test-container',
    helper,
    signal: new AbortController().signal,
    timeoutMs: 5000,
    hostCommands: {
      run(argv, options) {
        calls.push({ argv, options });
        assert.deepEqual(argv.slice(1, 10), [
          'exec',
          '--interactive',
          '--workdir',
          '/',
          'test-container',
          '/usr/bin/env',
          '-i',
          'PATH=/usr/local/bin:/usr/bin:/bin',
          '/usr/local/bin/node',
        ]);
        assert.equal(options.environment, undefined);
        assert.equal(argv.includes('--env-file'), false);
        return runner.run(
          [process.execPath, '--input-type=commonjs', '-e', prefix + helper],
          options,
        );
      },
    },
  });
  const workspace = filesystem.workspace(directory, host, () => true);
  return { directory, workspace, filesystem, calls };
}

describe('container filesystem helper', {
  skip: process.platform !== 'linux',
}, () => {
  it('preserves binary bytes, modes, exclusions, shallow partial inventory, and sealed reads', async () => {
    const { directory, workspace, filesystem, calls } = await fixture();
    await filesystem.probe();
    const bytes = Buffer.from([0, 255, 13, 10, 128, 42]);
    await workspace.writeFile('nested/data.bin', bytes, { mode: 0o600 });
    await workspace.writeFile('node_modules/ignored', Buffer.from('ignored'));
    await workspace.writeFile('z', Buffer.from('last'));
    assert.deepEqual(await workspace.readFile('nested/data.bin'), bytes);
    assert.equal(
      (await fs.stat(path.join(directory, 'nested/data.bin'))).mode & 0o777,
      0o600,
    );
    assert.deepEqual(await workspace.inspect('missing/child'), {
      path: 'missing/child',
      kind: 'absent',
    });
    const listing = { excludeDirectoryNames: ['node_modules'], maxEntries: 3 };
    assert.deepEqual(
      (await workspace.listFiles(listing)).map((entry) => entry.path),
      ['nested', 'nested/data.bin', 'z'],
    );
    await assert.rejects(
      workspace.listFiles({ ...listing, maxEntries: 2 }),
      (error) => {
        assert.ok(error instanceof WorkspaceEntryLimitError);
        assert.deepEqual(
          error.entries.map((entry) => entry.path),
          ['nested', 'z'],
        );
        return true;
      },
    );
    await assert.rejects(
      workspace.readFile('nested/data.bin', { maxBytes: 2 }),
      /byte limit/,
    );
    await filesystem.pause();
    await assert.rejects(workspace.writeFile('closed', bytes), /closed/);
    filesystem.resume();
    await workspace.writeFile('after-finalization', bytes);
    await filesystem.pause();
    filesystem.seal();
    const count = calls.length;
    assert.deepEqual(await workspace.readFile('nested/data.bin'), bytes);
    assert.equal(calls.length, count);
    await filesystem.close();
    await assert.rejects(workspace.inspect('.'), /closed/);
  });

  it.each(['write', 'read', 'list'] as const)(
    'pins parents against replacement during %s',
    async (operation) => {
      const directory = await root();
      const outside = await root();
      await fs.mkdir(path.join(directory, 'parent'));
      await fs.writeFile(path.join(directory, 'parent', 'sentinel'), 'inside');
      await fs.writeFile(path.join(outside, 'sentinel'), 'outside');
      // Replace a directory after the helper opened it, before it uses that handle.
      const prefix = `
      const raceFs = require('node:fs/promises');
      const originalOpen = raceFs.open;
      let replaced = false;
      raceFs.open = async function(file, ...args) {
        const handle = await originalOpen.call(this, file, ...args);
        if (!replaced && String(file).endsWith('/parent')) {
          replaced = true;
          await raceFs.rename(${JSON.stringify(path.join(directory, 'parent'))}, ${JSON.stringify(path.join(directory, 'held'))});
          await raceFs.symlink(${JSON.stringify(outside)}, ${JSON.stringify(path.join(directory, 'parent'))});
        }
        return handle;
      };
    `;
      const helper = await readFilesystemHelper();
      const request = {
        root: directory,
        path: operation === 'list' ? 'parent' : 'parent/sentinel',
        operation,
        bytes: 7,
        mode: 0o600,
      };
      const response = await createHostCommandRunner().run(
        [process.execPath, '--input-type=commonjs', '-e', prefix + helper],
        {
          stdin: Buffer.concat([
            Buffer.from(`${JSON.stringify(request)}\n`),
            Buffer.from('changed'),
          ]),
          timeoutMs: 5000,
          maxOutputBytes: 65536,
        },
      );
      const result = JSON.parse(response.stdout);
      // Listing opens the starting directory again; rejecting its replacement is safe.
      if (operation !== 'list') assert.equal(result.ok, true);
      if (operation === 'read')
        assert.equal(Buffer.from(result.value, 'base64').toString(), 'inside');
      if (operation === 'write')
        assert.equal(
          await fs.readFile(path.join(directory, 'held/sentinel'), 'utf8'),
          'changed',
        );
      if (operation === 'list' && result.ok)
        assert.deepEqual(
          result.value.map((entry: { path: string }) => entry.path),
          ['parent/sentinel'],
        );
      assert.equal(
        await fs.readFile(path.join(outside, 'sentinel'), 'utf8'),
        'outside',
      );
      assert.equal(
        (await fs.stat(path.join(outside, 'sentinel'))).mode & 0o777,
        0o644,
      );
    },
  );

  it('rejects symlinks, traversal, and special files without blocking or exposing filesystem errors', async () => {
    const { directory, workspace } = await fixture();
    const outside = await root();
    await fs.writeFile(path.join(outside, 'secret'), 'must-not-escape');
    await fs.symlink(outside, path.join(directory, 'escape'));
    await fs.symlink(
      path.join(outside, 'secret'),
      path.join(directory, 'link'),
    );
    assert.equal((await workspace.inspect('escape')).kind, 'symlink');
    for (const operation of [
      () => workspace.readFile('escape/secret'),
      () => workspace.readFile('link'),
      () => workspace.listFiles({ under: 'escape' }),
      () => workspace.writeFile('escape/secret', Buffer.from('overwrite')),
    ])
      await assert.rejects(operation(), /unsafe/);
    assert.throws(() => workspace.readFile('../secret'), /Invalid workspace/);
    const fifo = await createHostCommandRunner().run(
      ['mkfifo', path.join(directory, 'pipe')],
      { timeoutMs: 5000, maxOutputBytes: 65536 },
    );
    assert.equal(fifo.exitCode, 0);
    await assert.rejects(workspace.readFile('pipe'), /unsafe/);
    assert.equal(
      await fs.readFile(path.join(outside, 'secret'), 'utf8'),
      'must-not-escape',
    );
  });
});

describe('filesystem transport lifecycle', () => {
  it('drains pending operations before closing admission and rejects a runner that drops stdin', async () => {
    let finish!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const host = await createOwnedWorkspace(await root());
    const filesystem = createDockerFilesystem({
      helper: '',
      dockerExecutable: 'docker',
      containerName: 'test',
      timeoutMs: 5000,
      signal: new AbortController().signal,
      hostCommands: {
        async run() {
          started();
          await pending;
          return {
            stdout: '{"ok":true,"value":null}',
            stderr: '',
            exitCode: 0,
            durationMs: 0,
          };
        },
      },
    });
    const workspace = filesystem.workspace('/workspace', host, () => true);
    const writing = workspace.writeFile('file', Buffer.from('data'));
    await ready;
    let paused = false;
    const pausing = filesystem.pause().then(() => {
      paused = true;
    });
    await assert.rejects(workspace.readFile('file'), /closed/);
    assert.equal(paused, false);
    finish();
    await writing;
    await pausing;
    const broken = createDockerFilesystem({
      helper: '',
      dockerExecutable: 'docker',
      containerName: 'test',
      timeoutMs: 5000,
      signal: new AbortController().signal,
      hostCommands: {
        async run() {
          return { stdout: '', stderr: '', exitCode: 0, durationMs: 0 };
        },
      },
    });
    await assert.rejects(broken.probe(), /forward stdin/);
  });
});
