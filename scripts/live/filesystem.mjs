import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createDockerRuntimeAdapter } from '../../dist/runtime/docker/index.js';
import { createTestResolvedRunPlan } from '../../dist/testing/index.js';

/** Race only disposable sentinels, never the invoking checkout or user files. */
export async function runFilesystemIsolation({
  dockerExecutable,
  platform,
  signal,
  progress,
}) {
  progress(
    'checking container filesystem confinement under concurrent directory replacement',
  );
  const outside = await fs.mkdtemp(
    path.join(os.tmpdir(), 'forge-live-outside-'),
  );
  const sentinel = path.join(outside, 'sentinel');
  await fs.writeFile(sentinel, 'outside-run-root');
  const base = createTestResolvedRunPlan();
  let prepared;
  try {
    prepared = await createDockerRuntimeAdapter({ dockerExecutable }).prepare({
      runId: `filesystem-${randomUUID()}`,
      plan: createTestResolvedRunPlan({
        runtime: { ...base.runtime, platform },
      }),
      requirements: { executables: ['node'], stateDirectories: [] },
      environment: {
        variables: { NODE_OPTIONS: '--require=/workspace/must-not-load.cjs' },
        credentials: {},
      },
      signal,
    });
    // The helper clears NODE_OPTIONS rather than loading workspace-controlled code.
    await prepared.workspace.writeFile('race/sentinel', Buffer.from('inside'));
    const racer = `
      const fs = require('node:fs');
      process.send('ready');
      for (;;) {
        try { fs.renameSync('/workspace/race', '/workspace/held'); } catch { continue; }
        try {
          fs.symlinkSync(${JSON.stringify(outside)}, '/workspace/race');
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        } finally {
          // A concurrent write may create a new directory while the original is held.
          fs.rmSync('/workspace/race', { recursive: true, force: true });
          fs.renameSync('/workspace/held', '/workspace/race');
        }
      }
    `;
    const started = await prepared.commands.uncredentialed.run(
      [
        '/usr/bin/env',
        '-u',
        'NODE_OPTIONS',
        'node',
        '-e',
        `const child = require('node:child_process').spawn(process.execPath, ['-e', process.argv[1]], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); child.once('message', () => { child.disconnect(); child.unref(); }); child.once('error', () => process.exit(1));`,
        racer,
      ],
      { signal },
    );
    assert.equal(started.exitCode, 0);
    let writes = 0;
    let refused = 0;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        await prepared.workspace.writeFile(
          'race/sentinel',
          Buffer.from('authored-bytes'),
          { mode: 0o600 },
        );
        writes += 1;
      } catch {
        refused += 1;
      }
      try {
        const bytes = await prepared.workspace.readFile('race/sentinel');
        assert.notEqual(Buffer.from(bytes).toString(), 'outside-run-root');
      } catch (error) {
        if (error.code === 'ERR_ASSERTION') throw error;
      }
    }
    assert.equal(writes + refused, 40);
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'outside-run-root');
    const sealed = await prepared.quiesce();
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'outside-run-root');
    assert.equal(typeof sealed.metadata.filesystemHelperSha256, 'string');
    return {
      verified: true,
      attempts: 40,
      writes,
      refused,
      outside_unchanged: true,
      model_calls: 0,
    };
  } finally {
    await prepared?.dispose();
    await fs.rm(outside, { recursive: true, force: true });
  }
}
