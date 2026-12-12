import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  type MutableWorkspace,
  type ReadonlyWorkspace,
  type WorkspaceEntry,
  WorkspaceEntryLimitError,
} from '../../contracts/runtime.ts';
import { isSafeWorkspaceRelativePath } from '../../model/paths.ts';
import type { HostCommandRunner } from '../processCommandRunner.ts';
import { workspaceDirectoryExclusions } from '../workspaceListing.ts';

export const FILESYSTEM_BYTE_LIMIT = 64 * 1024 * 1024;
const ENTRY_LIMIT = 100_000;
const HEADER_LIMIT = 64 * 1024;
// Includes base64 expansion of the maximum read and bounded JSON metadata.
const RESPONSE_LIMIT = 96 * 1024 * 1024;
export const FILESYSTEM_HELPER_SHA256 =
  '6e9d139d714a049f1711461dbc0ae5cf8c7ebbe8450342b15d710aba54dea178';

export async function readFilesystemHelper(): Promise<string> {
  const source = await readFile(
    new URL('./assets/workspace.cjs', import.meta.url),
    'utf8',
  );
  if (
    createHash('sha256').update(source).digest('hex') !==
    FILESYSTEM_HELPER_SHA256
  ) {
    throw new Error(
      'Packaged Docker filesystem helper does not match its digest.',
    );
  }
  return source;
}

/** Runtime-private authority: independent of setup/agent command credentials. */
export function createDockerFilesystem(options: {
  dockerExecutable: string;
  containerName: string;
  hostCommands: HostCommandRunner;
  helper: string;
  signal: AbortSignal;
  timeoutMs: number;
}) {
  let phase: 'active' | 'paused' | 'sealed' | 'closed' = 'active';
  const active = new Set<Promise<unknown>>();

  async function request(
    header: Record<string, unknown>,
    body: Uint8Array = new Uint8Array(),
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (phase !== 'active')
      throw new Error('Runtime filesystem operations are closed.');
    options.signal.throwIfAborted();
    const prefix = Buffer.from(`${JSON.stringify(header)}\n`);
    if (
      prefix.length > HEADER_LIMIT ||
      body.byteLength > FILESYSTEM_BYTE_LIMIT
    ) {
      throw new Error('Runtime filesystem request exceeds its byte limit.');
    }
    const result = await options.hostCommands.run(
      [
        options.dockerExecutable,
        'exec',
        '--interactive',
        '--workdir',
        '/',
        options.containerName,
        '/usr/bin/env',
        '-i',
        'PATH=/usr/local/bin:/usr/bin:/bin',
        '/usr/local/bin/node',
        '--input-type=commonjs',
        '-e',
        options.helper,
        'forge-workspace-helper',
      ],
      {
        stdin: Buffer.concat([prefix, body]),
        timeoutMs: options.timeoutMs,
        maxOutputBytes: RESPONSE_LIMIT,
        signal: signal
          ? AbortSignal.any([options.signal, signal])
          : options.signal,
      },
    );
    if (
      result.exitCode !== 0 ||
      Buffer.byteLength(result.stdout) > RESPONSE_LIMIT
    ) {
      throw new Error('Docker filesystem helper failed.');
    }
    let response: unknown;
    try {
      response = JSON.parse(result.stdout);
    } catch {
      throw new Error(
        'Docker filesystem helper returned an invalid response; custom host command runners must forward stdin.',
      );
    }
    if (!isRecord(response))
      throw new Error('Invalid Docker filesystem response.');
    if (
      response.ok === true &&
      Object.keys(response).sort().join(',') === 'ok,value'
    )
      return response.value;
    if (
      response.ok === false &&
      response.code === 'entry_limit' &&
      Object.keys(response).sort().join(',') === 'code,entries,ok'
    ) {
      throw new WorkspaceEntryLimitError(
        header.limit as number,
        parseEntries(response.entries, header.limit as number),
      );
    }
    if (response.ok === false && response.code === 'byte_limit')
      throw new Error('Workspace file exceeds its byte limit.');
    throw new Error(
      'Runtime filesystem operation refused an unsafe, missing, or inaccessible path.',
    );
  }

  function track<T>(operation: () => Promise<T>): Promise<T> {
    const running = operation();
    active.add(running);
    void running.then(
      () => active.delete(running),
      () => active.delete(running),
    );
    return running;
  }

  async function pause() {
    if (phase === 'active') phase = 'paused';
    const results = await Promise.allSettled([...active]);
    const errors = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length)
      throw new AggregateError(
        errors,
        'Active runtime filesystem operations failed.',
      );
  }

  return {
    async probe() {
      const nonce = randomUUID();
      try {
        if (
          (await track(() => request({ operation: 'probe', nonce }))) !== nonce
        )
          throw new Error('Unexpected probe response.');
      } catch (cause) {
        throw new Error(
          'Docker filesystem helper transport is unavailable; custom host command runners must forward stdin.',
          { cause },
        );
      }
    },
    pause,
    resume() {
      if (phase !== 'paused')
        throw new Error('Runtime filesystem cannot resume.');
      phase = 'active';
    },
    seal() {
      phase = 'sealed';
    },
    async close() {
      phase = 'closed';
      await Promise.allSettled([...active]);
    },
    workspace(
      root: string,
      host: ReadonlyWorkspace,
      canWrite: () => boolean,
    ): MutableWorkspace {
      function read<T>(
        operation: () => Promise<T>,
        sealed: () => Promise<T>,
      ): Promise<T> {
        if (phase === 'sealed') return sealed();
        return track(operation);
      }
      const workspace: MutableWorkspace = {
        inspect(relativePath) {
          assertPath(relativePath, true);
          return read(
            async () =>
              parseEntry(
                await request({
                  operation: 'inspect',
                  root,
                  path: relativePath,
                }),
                relativePath,
              ),
            () => host.inspect(relativePath),
          );
        },
        readFile(relativePath, readOptions = {}) {
          assertPath(relativePath, false);
          return read(
            async () => {
              const limit = bound(
                readOptions.maxBytes,
                FILESYSTEM_BYTE_LIMIT,
                'maxBytes',
              );
              const value = await request({
                operation: 'read',
                root,
                path: relativePath,
                limit,
              });
              if (
                typeof value !== 'string' ||
                value.length > Math.ceil(limit / 3) * 4 ||
                value.length % 4 !== 0
              )
                throw new Error('Invalid Docker filesystem bytes.');
              const bytes = Buffer.from(value, 'base64');
              if (bytes.length > limit || bytes.toString('base64') !== value)
                throw new Error('Workspace file exceeds its byte limit.');
              return bytes;
            },
            () => host.readFile(relativePath, readOptions),
          );
        },
        listFiles(listOptions = {}) {
          listOptions.signal?.throwIfAborted();
          const under = listOptions.under ?? '.';
          assertPath(under, true);
          const exclude = [
            ...workspaceDirectoryExclusions(listOptions.excludeDirectoryNames),
          ];
          return read(
            async () => {
              const limit = bound(
                listOptions.maxEntries,
                ENTRY_LIMIT,
                'maxEntries',
              );
              const entries = parseEntries(
                await request(
                  {
                    operation: 'list',
                    root,
                    path: under,
                    limit,
                    exclude,
                  },
                  undefined,
                  listOptions.signal,
                ),
                limit,
              );
              listOptions.signal?.throwIfAborted();
              return entries;
            },
            () => host.listFiles(listOptions),
          );
        },
        async writeFile(relativePath, body, writeOptions = {}) {
          assertPath(relativePath, false);
          if (!canWrite())
            throw new Error('Runtime workspace has been quiesced.');
          const mode = writeOptions.mode ?? 0o644;
          if (!Number.isInteger(mode) || mode < 0 || mode > 0o777)
            throw new TypeError(
              'Workspace file mode must be between 0000 and 0777.',
            );
          await track(() =>
            request(
              {
                operation: 'write',
                root,
                path: relativePath,
                mode,
                bytes: body.byteLength,
              },
              body,
            ),
          );
        },
      };
      return Object.freeze(workspace);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEntry(value: unknown, expectedPath?: string): WorkspaceEntry {
  if (
    !isRecord(value) ||
    typeof value.path !== 'string' ||
    !isSafeWorkspaceRelativePath(value.path, { allowRoot: true }) ||
    (expectedPath !== undefined && value.path !== expectedPath) ||
    !['absent', 'file', 'directory', 'symlink', 'other'].includes(
      value.kind as string,
    ) ||
    Object.keys(value).sort().join(',') !==
      (value.kind === 'file' ? 'kind,path,size' : 'kind,path') ||
    (value.kind === 'file' &&
      (!Number.isSafeInteger(value.size) || (value.size as number) < 0))
  ) {
    throw new Error('Invalid Docker filesystem entry.');
  }
  return Object.freeze({
    path: value.path,
    kind: value.kind,
    ...(value.kind === 'file' ? { size: value.size } : {}),
  }) as WorkspaceEntry;
}

function parseEntries(
  value: unknown,
  limit: number,
): readonly WorkspaceEntry[] {
  if (!Array.isArray(value) || value.length > limit)
    throw new Error('Invalid Docker filesystem inventory.');
  return Object.freeze(value.map((entry) => parseEntry(entry)));
}

function assertPath(value: string, allowRoot: boolean) {
  if (!isSafeWorkspaceRelativePath(value, { allowRoot }))
    throw new TypeError('Invalid workspace-relative path.');
}

function bound(value: number | undefined, maximum: number, name: string) {
  const result = value ?? maximum;
  if (!Number.isSafeInteger(result) || result <= 0 || result > maximum)
    throw new TypeError(`${name} must be between 1 and ${maximum}.`);
  return result;
}
