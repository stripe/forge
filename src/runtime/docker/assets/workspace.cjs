'use strict';

// Executed with a clean environment inside Linux containers, never on the host.
// Only the trusted program is in argv; requests and file bytes arrive on stdin.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_HEADER = 64 * 1024;
const MAX_ENTRIES = 100_000;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const descriptor = (handle, name = '.') => `/proc/self/fd/${handle.fd}/${name}`;

function safePath(value, allowRoot = false) {
  if (allowRoot && value === '.') return;
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 4096 ||
      /[\x00-\x1f\x7f\\]/.test(value) || /^[A-Za-z]:/.test(value) ||
      value.split('/').some(p => !p || p === '.' || p === '..' || Buffer.byteLength(p) > 255)) {
    throw new Error('path');
  }
}

function bound(value, fallback, maximum) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0 || result > maximum) throw new Error('bound');
  return result;
}

async function openDirectory(file) {
  return fs.open(file, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

// Pin every component, including ancestors of the declared mount root.
async function openRoot(root) {
  if (typeof root !== 'string' || !root.startsWith('/')) throw new Error('root');
  safePath(root.slice(1));
  let handle = await openDirectory('/');
  try {
    for (const component of root.slice(1).split('/')) {
      const next = await openDirectory(descriptor(handle, component));
      await handle.close();
      handle = next;
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function withParent(root, relative, createParents, operation) {
  const parts = relative.split('/');
  let parent = root;
  try {
    for (const component of parts.slice(0, -1)) {
      const file = descriptor(parent, component);
      if (createParents) {
        await fs.mkdir(file, { mode: 0o755 }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      }
      const next = await openDirectory(file);
      if (parent !== root) await parent.close();
      parent = next;
    }
    return await operation(parent, parts.at(-1));
  } finally {
    if (parent !== root) await parent.close();
  }
}

function entry(relative, stat) {
  const kind = stat.isSymbolicLink() ? 'symlink' : stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other';
  return { path: relative, kind, ...(kind === 'file' ? { size: stat.size } : {}) };
}

async function inspect(root, relative) {
  try {
    return await withParent(root, relative, false, async (parent, name) => entry(relative, await fs.lstat(descriptor(parent, name))));
  } catch (error) {
    if (error.code === 'ENOENT') return { path: relative, kind: 'absent' };
    throw error;
  }
}

async function read(root, relative, limit) {
  return withParent(root, relative, false, async (parent, name) => {
    const handle = await fs.open(descriptor(parent, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error('file');
      if (stat.size > limit) throw new Error('byte_limit');
      const chunks = [];
      let size = 0;
      while (size <= limit) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, limit - size + 1));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        size += bytesRead;
        if (size > limit) throw new Error('byte_limit');
        chunks.push(chunk.subarray(0, bytesRead));
      }
      return Buffer.concat(chunks).toString('base64');
    } finally {
      await handle.close();
    }
  });
}

async function write(root, relative, body, mode) {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new Error('mode');
  return withParent(root, relative, true, async (parent, name) => {
    const destination = descriptor(parent, name);
    const existing = await fs.lstat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing && !existing.isFile()) throw new Error('destination');
    const temporary = descriptor(parent, `.forge-write-${randomUUID()}`);
    const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(body);
      await handle.chmod(mode);
      await fs.rename(temporary, destination);
    } finally {
      await handle.close();
      await fs.unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    return null;
  });
}

async function list(root, request) {
  const under = request.path;
  const limit = bound(request.limit, MAX_ENTRIES, MAX_ENTRIES);
  const excluded = new Set(request.exclude ?? []);
  for (const name of excluded) {
    safePath(name);
    if (name.includes('/')) throw new Error('exclusion');
  }
  // Check the starting directory even if its name is excluded.
  const check = await withParent(root, under, false, (parent, name) => openDirectory(descriptor(parent, name)));
  await check.close();
  if (under !== '.' && under.split('/').some(name => excluded.has(name))) return [];
  const entries = [];
  let pending = [under];
  while (pending.length) {
    pending.sort((a, b) => a.split('/').length - b.split('/').length || compare(`${a}/`, `${b}/`));
    const next = [];
    for (const directory of pending) {
      await withParent(root, directory, false, async (parent, name) => {
        const handle = await openDirectory(descriptor(parent, name));
        try {
          const children = (await fs.readdir(descriptor(handle))).sort(compare);
          for (const child of children) {
            const relative = directory === '.' ? child : `${directory}/${child}`;
            safePath(relative);
            const value = entry(relative, await fs.lstat(descriptor(handle, child)));
            if (value.kind === 'directory' && excluded.has(child)) continue;
            if (entries.length === limit) {
              const error = new Error('entry_limit');
              error.entries = entries.sort((a, b) => compare(a.path, b.path));
              throw error;
            }
            entries.push(value);
            if (value.kind === 'directory') next.push(relative);
          }
        } finally {
          await handle.close();
        }
      });
    }
    pending = next;
  }
  return entries.sort((a, b) => compare(a.path, b.path));
}

async function main() {
  const chunks = [];
  let size = 0;
  let headerLength;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_BYTES + MAX_HEADER) throw new Error('input_limit');
    chunks.push(chunk);
    if (headerLength === undefined) {
      const prefix = Buffer.concat(chunks);
      const newline = prefix.indexOf(10);
      if (newline >= 0) headerLength = newline;
      if ((headerLength ?? prefix.length) > MAX_HEADER) throw new Error('input_limit');
    }
  }
  if (headerLength === undefined) throw new Error('protocol');
  const input = Buffer.concat(chunks);
  const request = JSON.parse(input.subarray(0, headerLength).toString('utf8'));
  const body = input.subarray(headerLength + 1);
  if (request.operation === 'probe') return request.nonce;
  safePath(request.path, request.operation === 'inspect' || request.operation === 'list');
  const root = await openRoot(request.root);
  try {
    switch (request.operation) {
      case 'inspect': return await inspect(root, request.path);
      case 'read': return await read(root, request.path, bound(request.limit, MAX_BYTES, MAX_BYTES));
      case 'write':
        if (body.length !== request.bytes || body.length > MAX_BYTES) throw new Error('input_limit');
        return await write(root, request.path, body, request.mode);
      case 'list': return await list(root, request);
      default: throw new Error('operation');
    }
  } finally {
    await root.close();
  }
}

main().then(
  value => process.stdout.write(JSON.stringify({ ok: true, value })),
  error => {
    // Never serialize filesystem errors, stacks or file contents.
    const code = error.message === 'entry_limit' ? 'entry_limit' : error.message === 'byte_limit' ? 'byte_limit' : 'filesystem';
    process.stdout.write(JSON.stringify({ ok: false, code, ...(code === 'entry_limit' ? { entries: error.entries } : {}) }));
  },
);
