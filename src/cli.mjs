import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants } from 'node:fs';
import { fail, rootDir, locked, settings, validateSettings, put, operation, organize, list, safePath, digest, readRange, jsonBytes, defaults, replaceText, MAX_REPLACE_BYTES } from './store.mjs';
import { syncConfig, syncPlan, syncAdopt, syncPolicy, syncRun, syncStatus } from './sync.mjs';
import { rclone, environment } from './native.mjs';
import { indexStatus } from './indexer.mjs';
import { embeddingStatus } from './embedding-client.mjs';
import { addLibrary, selectLibrary, sources, searchLibraries } from './libraries.mjs';
import { mirrorAdopt, mirrorStatus, mirrorPolicy } from './git-mirror.mjs';
import { gitKey, gitAdopt, git, remoteReceipt, readSharedRepository, groupUnwritable } from './git-sync.mjs';
import { gzipFile } from './compress.mjs';

const version = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url))).version;
const RETRY_AFTER_SECONDS = 30;
const emit = data => process.stdout.write(JSON.stringify({ ok: true, data }) + '\n');
const help = `ez-library ${version}
Local library files, QMD retrieval, and persistence settings.

  sources                         List names, purposes, destinations and sync status
  source-add --name NAME --description TEXT  Add an isolated local library
  search QUERY [--library NAME | --all] [--limit 5]  QMD keyword results by library
  COMMAND --library NAME ...       Select a library (required when more than one)
  qmd|git|rclone --library NAME ... Selector must precede native arguments
  doctor                          Read-only local readiness; no remote proof
  settings                        Show settings and revision hash
  configure --expected HASH|new --key KEY < settings.json
  put --path RELATIVE --expected HASH|new --key KEY < file
  put --path RELATIVE --expected HASH|new --key KEY --from-file ABSOLUTE_WORKSPACE_PATH
                                  Same write from a file in the agent workspace (read-only mount),
                                  for files above the host's 1 MiB stdin cap. The file is the only
                                  source; stdin is ignored. A relative or outside path, a directory
                                  or a symlink out of the workspace is refused before any write
                                  Waits up to 60 s for the writer lock (or a running sync).
                                  BUSY: JSON on stdout, written:false (retryAfterSeconds while a live writer holds it); the same --key may be retried
  replace --path RELATIVE --key KEY < replacement.json
                                  Exact unique before/after text; preserve other bytes; same lock wait and BUSY as put
  gzip --path SOURCE --to DEST.gz --expected SOURCE_HASH --key KEY
                                  Compress inside Library; retain original
  get --path RELATIVE [--raw]      Metadata/hash, or exact binary stdout
  get --path RELATIVE --offset BYTE --length BYTES --expected SHA256
                                  Bounded base64 JSON, at most 524288 bytes
  file --library NAME -- RELATIVE  Original file bytes for channel delivery (20 MiB)
  pdf-text --path RELATIVE         Poppler text to stdout, page breaks retained
  list [--prefix TEXT] [--limit 100]
  operation --key KEY             Recover write outcome from current bytes; on a Git-bound
                                  Library adds git:{state pushed|pending|unknown, commit}
  move --path SOURCE --to DEST --expected HASH --key KEY
  remove --path SOURCE --expected HASH --key KEY  Retain recoverable original
  qmd ...                        Native QMD CLI with private index/cache
  rclone ...                     Native connection CLI; private config in /state/sync
  sync-plan --remote REMOTE:PATH  Inspect an existing folder without changing it
  sync-adopt --remote REMOTE:PATH Import matching originals; enable two-way sync
  sync-status                    Binding, last sync, extraction and embedding status
  sync-run                       Reconcile now and refresh the index
  sync-policy --expected HASH --mode paused|two-way|pull-only [--interval 60]
  git-mirror-adopt --repository OWNER/REPO [--branch main] [--extensions .md,.txt] [--exclude-directories private,archive] [--expected-remote SHA]
  git-mirror-status              Text-only GitHub history destination and revision
  git-mirror-policy --expected HASH --mode paused|one-way
  git-key --repository OWNER/REPO  Create a repository key; return public key only
  git-adopt --repository OWNER/REPO [--branch main] [--mode two-way|pull-only] Import and enable Git sync [--existing-checkout]
  git ...                        Native Git in the bound Library working tree

Local commands emit JSON (--json is also accepted); get --raw and qmd preserve
native output. Files are limited to 512 MiB. The host caps stdin and command output
at 1 MiB each: write larger files with put --from-file; read them with get --offset/--length. Existing files require their current
SHA-256. Stable operation keys cannot be reused for different writes.
State: EZ_LIBRARY_STATE (absolute), default /state. Production uses the agent's
registered Docker plugin. Credentials belong to provider tools, never settings.
Legacy persistence settings alone do not start sync. sync-adopt enables native
bisync, checked every 60 seconds plus transfer/index time while the service runs.
Exit: 0 success, 2 invalid input, 3 conflict/busy, 4 unavailable/uncertain.
QMD returns its native exit code. See the packaged library skill for onboarding.
`;

export function qmdEnvironment(root) {
  return environment(root);
}
async function runQmd(root, args) {
  if (args.includes('pull')) fail('INVALID', 'Library does not download per-agent models; enable shared embeddings through Ez');
  const cli = fileURLToPath(new URL('./cli/qmd.js', import.meta.resolve('@tobilu/qmd')));
  return locked(root, root => runNative(root, process.execPath, [cli, ...args]));
}
async function runNative(root, executable, args, stdio = 'inherit') {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: path.join(root, 'files'), env: qmdEnvironment(root), stdio });
    const interrupt = () => child.kill('SIGINT');
    const terminate = () => child.kill('SIGTERM');
    process.once('SIGINT', interrupt); process.once('SIGTERM', terminate);
    const cleanup = () => { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('exit', (code, signal) => { cleanup(); resolve(code ?? (signal ? 130 : 4)); });
  });
}
async function readSettingsInput() {
  const parts = []; let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length; if (bytes > 65536) fail('TOO_LARGE', 'Settings exceed 64 KiB');
    parts.push(chunk);
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { fail('INVALID', 'Settings must be valid JSON'); }
  return validateSettings(parsed);
}
// A file larger than the host's 1 MiB stdin cap arrives by its path in the read-only workspace mount.
// Core names that workspace in EZ_AGENT_WORKSPACE; the root is never guessed. Stdin is not read.
// The check applies to the open handle, not to a name: after the open the kernel's own path for that
// descriptor (/proc/self/fd/N) must be a regular file inside the workspace, so no later rename or symlink
// swap can change the answer. The runtime is a Linux container; without /proc/self/fd the flag is refused.
// `hooks` lets a test change the tree between the steps or move the probe; the CLI passes none.
const inside = (root, file) => file.startsWith(root + path.sep);
async function workspaceFile(from, hooks = {}) {
  const workspace = process.env.EZ_AGENT_WORKSPACE, procFd = hooks.procFd ?? '/proc/self/fd';
  if (!workspace) fail('INVALID', '--from-file needs the host to provide the workspace root (EZ_AGENT_WORKSPACE), which this host does not; send the file on stdin (at most 1 MiB through the host) or upgrade the host');
  if (!path.isAbsolute(from)) fail('INVALID', '--from-file must be an absolute path inside the workspace');
  if (!await fs.stat(procFd).then(stat => stat.isDirectory(), () => false)) fail('INVALID', '--from-file needs /proc/self/fd, which exists only on Linux (the plugin runs in a Linux container); send the file on stdin instead');
  const unreadable = () => fail('INVALID', '--from-file cannot be read inside the workspace');
  let root, real;
  try { root = await fs.realpath(workspace); real = await fs.realpath(from); } catch { unreadable(); }
  if (!inside(root, real)) fail('UNSAFE_PATH', '--from-file must stay inside the workspace');
  await hooks.beforeOpen?.();
  let handle;
  try { handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { unreadable(); }
  try {
    await hooks.afterOpen?.();
    let opened;
    try { opened = await fs.realpath(`${procFd}/${handle.fd}`); } catch { unreadable(); }
    if (!inside(root, opened)) fail('UNSAFE_PATH', '--from-file must stay inside the workspace');
    if (!(await handle.stat()).isFile()) fail('UNSAFE_PATH', '--from-file must be a regular file');
    return handle;
  } catch (error) { await handle.close(); throw error; }
}
export async function putFromFile(root, relative, from, options, hooks) {
  const source = await workspaceFile(from, hooks);
  try { return await put(root, relative, source.createReadStream({ autoClose: false }), options); }
  finally { await source.close(); }
}
export async function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  try {
    if (!argv.length || argv[0] === '--help' || argv[0] === 'help') { process.stdout.write(help); return; }
    if (argv[0] === '--version') { process.stdout.write(version + '\n'); return; }
    const args = argv.slice(1);
    // Local help must not select a library, read state or consume write stdin.
    // Native provider flags remain untouched.
    if (!['qmd', 'git', 'rclone'].includes(command) && args.includes('--help')) { process.stdout.write(help); return; }
    const base = process.env.EZ_LIBRARY_STATE || '/state';
    if (command === 'sources') {
      parseArgs({ args, options: { json: { type: 'boolean' } }, strict: true });
      emit(await sources(base)); return;
    }
    if (command === 'source-add') {
      const { values } = parseArgs({ args, options: { name: { type: 'string' }, description: { type: 'string' } }, strict: true });
      emit(await addLibrary(base, values.name, values.description)); return;
    }
    // Native argv is otherwise untouched; never consume a provider's own flags.
    let name;
    const rest = [...args];
    if (['qmd', 'git', 'rclone'].includes(command)) {
      if (rest[0] === '--library') { rest.shift(); name = rest.shift(); if (!name) fail('INVALID', 'Supply --library NAME'); }
      else if (rest[0]?.startsWith('--library=')) name = rest.shift().slice(10);
    } else {
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--') break;
        if (rest[i] === '--library' || rest[i].startsWith('--library=')) {
          if (name !== undefined) fail('INVALID', 'Supply --library only once');
          const token = rest.splice(i, 1)[0];
          name = token === '--library' ? rest.splice(i, 1)[0] : token.slice(10);
          if (!name || name.startsWith('--')) fail('INVALID', 'Supply --library NAME');
          i--;
        }
      }
    }
    if (name === '') fail('INVALID', 'Supply --library NAME');
    if (command === 'search') {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { all: { type: 'boolean' }, limit: { type: 'string' }, json: { type: 'boolean' } }, strict: true });
      if (positionals.length !== 1) fail('INVALID', 'Supply one quoted search query');
      const result = await searchLibraries(base, { name, all: values.all, query: positionals[0], limit: values.limit === undefined ? 5 : Number(values.limit) });
      process.stdout.write(JSON.stringify({ ok: result.complete, data: result }) + '\n');
      if (!result.complete) process.exitCode = 4;
      return;
    }
    const { root } = await selectLibrary(base, name);
    if (command === 'file') {
      if (!name || rest.length !== 2 || rest[0] !== '--') fail('INVALID', 'Supply file --library NAME -- RELATIVE_PATH');
      await rootDir(root);
      const file = await safePath(root, 'files/' + rest[1]);
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) fail('UNSAFE_PATH', 'Expected a regular file');
        const maxBytes = 20 * 1024 * 1024;
        if (stat.size > maxBytes) fail('TOO_LARGE', 'Channel files are limited to 20 MiB');
        const chunks = []; let bytes = 0;
        for await (const chunk of handle.createReadStream({ autoClose: false, end: maxBytes })) {
          bytes += chunk.length;
          if (bytes > maxBytes) fail('TOO_LARGE', 'Channel files are limited to 20 MiB');
          chunks.push(chunk);
        }
        process.stdout.write(Buffer.concat(chunks));
      } finally { await handle.close(); }
      return;
    }
    if (command === 'qmd') { process.exitCode = await runQmd(root, rest); return; }
    if (command === 'git') {
      process.exitCode = await locked(root, async root => {
        const { config } = await syncStatus(root);
        if (config?.backend !== 'git') fail('INVALID', 'No Git library is bound');
        return (await git(root, config, rest, { inherit: true })).code;
      }); return;
    }
    if (command === 'rclone') {
      process.exitCode = await locked(root, async root => {
        await fs.mkdir(path.join(root, 'sync'), { recursive: true, mode: 0o700 });
        return (await rclone(root, rest, { inherit: true })).code;
      }); return;
    }
    const allowed = { doctor: [], settings: [], configure: ['expected', 'key'], put: ['path', 'expected', 'key', 'from-file'], replace: ['path', 'key'],
      get: ['path', 'raw', 'offset', 'length', 'expected'], 'pdf-text': ['path'], list: ['prefix', 'limit'], operation: ['key'],
      'sync-plan': ['remote'], 'sync-adopt': ['remote'], 'sync-status': [], 'sync-run': [],
      move: ['path', 'to', 'expected', 'key'], remove: ['path', 'expected', 'key'], gzip: ['path', 'to', 'expected', 'key'],
      'git-mirror-adopt': ['repository', 'branch', 'extensions', 'exclude-directories', 'expected-remote'], 'git-mirror-status': [], 'git-mirror-policy': ['expected', 'mode'],
      'git-key': ['repository'], 'git-adopt': ['repository', 'branch', 'existing-checkout', 'mode'],
      'sync-policy': ['expected', 'mode', 'interval'] }[command];
    if (!allowed) fail('INVALID', 'Unknown command; use --help');
    const { values: opts } = parseArgs({ args: rest, options: Object.fromEntries([...allowed, 'json'].map(k => [k, { type: ['json', 'raw', 'existing-checkout'].includes(k) ? 'boolean' : 'string' }])), strict: true });
    if (command === 'sync-plan') { emit(await syncPlan(root, opts.remote, base)); return; }
    if (command === 'git-mirror-adopt') { emit(await mirrorAdopt(root, opts.repository, opts.branch, opts.extensions, base, opts['exclude-directories'], opts['expected-remote'])); return; }
    if (command === 'git-mirror-status') { emit(await mirrorStatus(root)); return; }
    if (command === 'git-mirror-policy') { emit(await mirrorPolicy(root, opts.expected, opts.mode)); return; }
    if (command === 'git-key') { emit(await gitKey(root, opts.repository)); return; }
    if (command === 'git-adopt') { emit(await gitAdopt(root, opts.repository, opts.branch, base, opts['existing-checkout'], opts.mode)); return; }
    if (command === 'sync-adopt') { emit(await syncAdopt(root, opts.remote, base)); return; }
    if (command === 'sync-status') { emit(await syncStatus(root)); return; }
    if (command === 'sync-run') { emit(await syncRun(root, base)); return; }
    if (command === 'sync-policy') { emit(await syncPolicy(root, { expected: opts.expected, mode: opts.mode, intervalSeconds: opts.interval === undefined ? 60 : Number(opts.interval) })); return; }
    if (['move', 'remove'].includes(command)) {
      if (!opts.path || (command === 'move' && !opts.to)) fail('INVALID', 'Supply source and, for move, destination paths');
      emit(await organize(root, opts)); return;
    }
    if (command === 'configure') {
      const data = jsonBytes(await readSettingsInput());
      emit(await put(root, 'settings.json', Readable.from([data]), { key: opts.key, expected: opts.expected, kind: 'settings', maxBytes: 65536 })); return;
    }
    if (command === 'put') {
      if (!opts.path) fail('INVALID', 'Supply --path');
      if (opts['from-file'] === undefined) { emit(await put(root, opts.path, process.stdin, { key: opts.key, expected: opts.expected })); return; }
      emit(await putFromFile(root, opts.path, opts['from-file'], { key: opts.key, expected: opts.expected })); return;
    }
    if (command === 'gzip') { emit(await gzipFile(root, opts)); return; }
    if (command === 'replace') {
      const chunks = []; let bytes = 0;
      for await (const chunk of process.stdin) {
        bytes += chunk.length;
        if (bytes > MAX_REPLACE_BYTES) fail('TOO_LARGE', 'Replacement input exceeds 256 KiB');
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks), text = data.toString('utf8');
      if (!Buffer.from(text).equals(data)) fail('INVALID', 'Replacement input must be UTF-8');
      emit(await replaceText(root, opts.path, JSON.parse(text), { key: opts.key })); return;
    }
    if (command === 'doctor') {
      let configured = false; let value = { settings: defaults(), sha256: null };
      try { await rootDir(root); value = await settings(root); configured = value.sha256 !== null; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      let qmdAvailable = true;
      try { import.meta.resolve('@tobilu/qmd'); } catch { qmdAvailable = false; }
      const folderSync = await syncStatus(root);
      // A mounted checkout's own .git: the setting that keeps its metadata writable by every group member.
      const checkout = folderSync.config?.backend === 'git' && folderSync.config.existingCheckout
        ? await Promise.all([readSharedRepository(root, folderSync.config), groupUnwritable(root)]).then(([sharedRepository, unwritable]) =>
          ({ sharedRepository, groupUnwritable: unwritable.length, ...(unwritable.length ? { examples: unwritable.slice(0, 5) } : {}) }), error => ({ sharedRepository: null, error: error.message })) : undefined;
      emit({ version, state: root, configured, qmdAvailable, storageMode: value.settings.storage.mode,
        folderSync: checkout ? { ...folderSync, checkout } : folderSync, embeddings: { service: await embeddingStatus(), index: await indexStatus(root) },
        cloudPersistence: value.settings.storage.mode === 'local' ? 'disabled' : 'configured-not-verified',
        backup: value.settings.backup.mode === 'off' ? 'disabled' : 'configured-not-verified' }); return;
    }
    if (command === 'settings') {
      try { await rootDir(root); emit(await settings(root)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; emit({ settings: defaults(), sha256: null }); }
      return;
    }
    await rootDir(root);
    if (command === 'operation') {
      const view = await operation(root, opts.key), config = await syncConfig(root);
      const receipt = config?.backend === 'git' ? await remoteReceipt(root, config, view) : null;
      emit(receipt ? { ...view, git: receipt } : view); return;
    }
    if (command === 'list') { emit(await list(root, opts.prefix, opts.limit === undefined ? 100 : Number(opts.limit))); return; }
    if (command === 'pdf-text') {
      if (!opts.path) fail('INVALID', 'Supply --path');
      const file = await safePath(root, 'files/' + opts.path);
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!(await handle.stat()).isFile()) fail('UNSAFE_PATH', 'Expected a regular file');
        process.exitCode = await runNative(root, '/usr/bin/pdftotext',
          ['-layout', '-enc', 'UTF-8', '/proc/self/fd/3', '-'], ['ignore', 'inherit', 'inherit', handle.fd]);
      } finally { await handle.close(); }
      return;
    }
    if (command === 'get') {
      if (!opts.path) fail('INVALID', 'Supply --path');
      const file = await safePath(root, 'files/' + opts.path);
      if (opts.offset !== undefined || opts.length !== undefined || opts.expected !== undefined) {
        if (opts.raw) fail('INVALID', 'Range reads emit base64 JSON; omit --raw');
        emit({ path: opts.path, ...await readRange(file, opts) });
      } else if (opts.raw) {
        const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          if (!(await handle.stat()).isFile()) fail('UNSAFE_PATH', 'Expected a regular file');
          await pipeline(handle.createReadStream({ autoClose: false }), process.stdout);
        } finally { await handle.close(); }
      } else emit({ path: opts.path, ...await digest(file) });
    }
  } catch (error) {
    const code = error.code || (error instanceof SyntaxError ? 'INVALID' : 'UNAVAILABLE');
    const invalid = ['INVALID', 'UNSAFE_PATH', 'TOO_LARGE', 'KEY_REUSED'].includes(code) || code.startsWith('ERR_PARSE_ARGS');
    process.exitCode = invalid ? 2 : ['CONFLICT', 'BUSY'].includes(code) ? 3 : 4;
    // A write that waited out the lock reports on stdout, in the same shape as a result, and says nothing was written.
    const busyWrite = code === 'BUSY' && ['put', 'replace'].includes(command);
    const body = { code, message: error.message, ...(busyWrite ? { written: false, ...(error.retryable ? { retryAfterSeconds: RETRY_AFTER_SECONDS } : {}) } : {}) };
    (busyWrite ? process.stdout : process.stderr).write(JSON.stringify({ ok: false, error: body }) + '\n');
  }
}
