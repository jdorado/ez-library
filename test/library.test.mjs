import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { locked, put, operation, settings, defaults, validateSettings, list, digest, readRange, MAX_READ_BYTES, hash } from '../src/store.mjs';
import { qmdEnvironment, putFromFile } from '../src/cli.mjs';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const cli = new URL('../bin/ez-library.mjs', import.meta.url).pathname;
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'ez-library-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true })); return root;
}
const input = value => Readable.from([Buffer.from(value)]);
const save = (root, value, options = {}) => put(root, 'notes/test.md', input(value), { key: 'test:1', expected: 'new', ...options });
const code = expected => error => error.code === expected;

test('intake preserves binary bytes, private modes, literal paths and replay across process state', async t => {
  const root = await fixture(t); const data = Buffer.from([0, 255, 10, 34, 128]);
  const relative = 'media/literal $(no-execution) file.pdf';
  const r = await put(root, relative, input(data), { key: 'binary:1', expected: 'new' });
  assert.equal(r.state, 'stored'); assert.equal(r.sha256, hash(data));
  assert.deepEqual(await fs.readFile(path.join(root, 'files', relative)), data);
  assert.equal((await fs.stat(path.join(root, 'files', relative))).mode & 0o047, 0o040); // group-readable, nothing for others
  assert.equal((await put(root, relative, input(data), { key: 'binary:1', expected: 'new' })).replay, true);
  const read = spawnSync(process.execPath, [cli, 'get', '--path', relative, '--raw'], { env: { ...process.env, EZ_LIBRARY_STATE: root } });
  assert.equal(read.status, 0); assert.deepEqual(read.stdout, data);
});

test('bounded reads reconstruct large binary sources with contiguous hashes and EOF', async t => {
  const root = await fixture(t), data = Buffer.alloc(MAX_READ_BYTES * 2 + 137);
  for (let i = 0; i < data.length; i++) data[i] = i % 256;
  const stored = await save(root, data), file = path.join(root, 'files/notes/test.md');
  const chunks = []; let offset = 0;
  do {
    const range = await readRange(file, { offset: String(offset), length: String(MAX_READ_BYTES), expected: stored.sha256 });
    const chunk = Buffer.from(range.content, range.encoding);
    assert.equal(range.offset, offset); assert.equal(range.length, chunk.length);
    assert.equal(range.bytes, data.length); assert.equal(range.sha256, stored.sha256);
    assert.equal(range.chunkSha256, hash(chunk)); assert.equal(range.nextOffset, offset + chunk.length);
    assert(Buffer.byteLength(JSON.stringify(range)) < 1024 * 1024);
    chunks.push(chunk); offset = range.nextOffset;
    if (range.eof) break;
  } while (true);
  assert.deepEqual(Buffer.concat(chunks), data);
  assert.equal(hash(Buffer.concat(chunks)), stored.sha256);
  const eof = await readRange(file, { offset: String(data.length), length: '1', expected: stored.sha256 });
  assert.equal(eof.content, ''); assert.equal(eof.eof, true); assert.equal(eof.length, 0);
});

test('range contract rejects stale hashes and invalid bounds before emitting bytes', async t => {
  const root = await fixture(t), stored = await save(root, 'one 🛰 two'), file = path.join(root, 'files/notes/test.md');
  const valid = { offset: '0', length: '5', expected: stored.sha256 };
  for (const invalid of [{ offset: undefined }, { length: undefined }, { expected: undefined }, { length: '0' },
    { offset: '-1' }, { offset: '1.5' }, { offset: '9007199254740992' }, { length: String(MAX_READ_BYTES + 1) },
    { offset: '999' }, { expected: 'new' }]) {
    await assert.rejects(readRange(file, { ...valid, ...invalid }), code('INVALID'));
  }
  await fs.writeFile(file, 'changed');
  await assert.rejects(readRange(file, valid), code('CONFLICT'));
  const read = spawnSync(process.execPath, [cli, 'get', '--path', 'notes/test.md', '--offset', '0', '--length', '5', '--expected', stored.sha256],
    { env: { ...process.env, EZ_LIBRARY_STATE: root }, encoding: 'utf8' });
  assert.equal(read.status, 3); assert.equal(read.stdout, ''); assert.match(read.stderr, /CONFLICT/);
});

test('range CLI returns binary-safe JSON and preserves path and raw boundaries', async t => {
  const root = await fixture(t), data = Buffer.from([0, 255, 10, 128, 1]), stored = await save(root, data);
  const args = ['get', '--path', 'notes/test.md', '--offset', '1', '--length', '3', '--expected', stored.sha256];
  const invoke = argv => spawnSync(process.execPath, [cli, ...argv], { env: { ...process.env, EZ_LIBRARY_STATE: root }, encoding: 'utf8' });
  const read = invoke(args); assert.equal(read.status, 0);
  const range = JSON.parse(read.stdout).data;
  assert.equal(range.path, 'notes/test.md'); assert.deepEqual(Buffer.from(range.content, 'base64'), data.subarray(1, 4));
  assert.equal(invoke([...args, '--raw']).status, 2);
  assert.equal(invoke(['get', '--path', '../escape', '--offset', '0', '--length', '1', '--expected', stored.sha256]).status, 2);
  await fs.symlink(path.join(root, 'files/notes/test.md'), path.join(root, 'files/link'));
  assert.equal(invoke(['get', '--path', 'link', '--offset', '0', '--length', '1', '--expected', stored.sha256]).status, 2);
});

test('replacement requires current revision; preserves history; stale replay never overwrites new content', async t => {
  const root = await fixture(t); const first = await save(root, 'original');
  await assert.rejects(save(root, 'bad', { key: 'second' }), code('CONFLICT'));
  const second = await save(root, 'revised', { key: 'second', expected: first.sha256 });
  assert.equal(await fs.readFile(path.join(root, 'history', first.sha256), 'utf8'), 'original');
  await assert.rejects(save(root, 'original'), code('CONFLICT'));
  assert.equal((await operation(root, 'test:1')).state, 'changed');
  assert.equal((await operation(root, 'second')).state, 'stored');
  assert.equal((await digest(path.join(root, 'files/notes/test.md'))).sha256, second.sha256);
});

test('operation keys bind content, target and revision', async t => {
  const root = await fixture(t); await save(root, 'first');
  await assert.rejects(save(root, 'different'), code('KEY_REUSED'));
  await assert.rejects(put(root, 'other.md', input('first'), { key: 'test:1', expected: 'new' }), code('KEY_REUSED'));
});

test('receipt can reconcile a missing installation and recover with matching input', async t => {
  const root = await fixture(t); await save(root, 'bytes');
  await fs.unlink(path.join(root, 'files/notes/test.md'));
  assert.equal((await operation(root, 'test:1')).state, 'missing');
  assert.equal((await save(root, 'bytes')).state, 'stored');
});

test('bounds and interrupted input leave no partial target or active lock', async t => {
  const root = await fixture(t);
  await assert.rejects(save(root, 'too big', { maxBytes: 2 }), code('TOO_LARGE'));
  const broken = Readable.from((async function* () { yield 'part'; throw Error('interrupted'); })());
  await assert.rejects(put(root, 'partial.md', broken, { key: 'broken', expected: 'new' }), /interrupted/);
  assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), []);
  assert.deepEqual(await fs.readdir(path.join(root, 'files')), ['notes']);
  assert.deepEqual(await fs.readdir(path.join(root, 'files/notes')), []);
  await assert.rejects(fs.stat(path.join(root, 'files/partial.md')), code('ENOENT'));
  await assert.rejects(fs.lstat(path.join(root, '.writer-lock')), code('ENOENT'));
});

test('traversal, hidden files and symlink ancestors are rejected', async t => {
  const root = await fixture(t); await save(root, 'safe');
  for (const rel of ['../escape', '/etc/file', '.env', 'a/../b', 'a\\b', 'a//b']) {
    await assert.rejects(put(root, rel, input('x'), { key: 'path', expected: 'new' }), code('UNSAFE_PATH'));
  }
  const outside = await fixture(t);
  await fs.symlink(outside, path.join(root, 'files/link'));
  await assert.rejects(put(root, 'link/escape', input('x'), { key: 'link', expected: 'new' }), code('UNSAFE_PATH'));
  assert.deepEqual(await fs.readdir(outside), []);
  await assert.rejects(list(root), code('UNSAFE_PATH'));
});

test('symlinked operation/history records do not follow outside targets', async t => {
  const root = await fixture(t); const first = await save(root, 'original');
  const outside = path.join(await fixture(t), 'outside'); await fs.writeFile(outside, 'untouched', { mode: 0o644 });
  await fs.symlink(outside, path.join(root, 'history', first.sha256));
  await assert.rejects(save(root, 'replacement', { key: 'next', expected: first.sha256 }), code('UNSAFE_PATH'));
  assert.equal((await fs.stat(outside)).mode & 0o777, 0o644);
  const record = path.join(root, 'operations', hash('test:1') + '.json');
  await fs.unlink(record); await fs.symlink(outside, record);
  await assert.rejects(operation(root, 'test:1'), code('UNSAFE_PATH'));
  assert.equal(await fs.readFile(outside, 'utf8'), 'untouched');
});

test('writer lock is fail-closed, including stale-looking locks', async t => {
  const root = await fixture(t); await fs.mkdir(path.join(root, '.writer-lock'));
  await assert.rejects(save(root, 'blocked'), code('BUSY'));
  assert((await fs.stat(path.join(root, '.writer-lock'))).isDirectory());
});

test('writer lock with an unreadable owner record fails closed', async t => {
  const root = await fixture(t); const lock = path.join(root, '.writer-lock');
  await fs.symlink('not json', lock);
  await assert.rejects(save(root, 'blocked'), { code: 'BUSY', message: /needs attention/ });
  assert.equal(await fs.readlink(lock), 'not json');
});

test('the writer lock exists only with its owner record, and a killed writer is reclaimed, not left ownerless', async t => {
  const { hostname } = await import('node:os');
  const { spawn } = await import('node:child_process');
  const root = await fixture(t); const lock = path.join(root, '.writer-lock');
  await locked(root, async () => {
    assert((await fs.lstat(lock)).isSymbolicLink());
    assert.equal(JSON.parse(await fs.readlink(lock)).pid, process.pid);
  });
  await assert.rejects(fs.lstat(lock), code('ENOENT'));
  const store = new URL('../src/store.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const { locked } = await import(${JSON.stringify(store)});
    await locked(process.argv[1], () => { process.stdout.write('held'); return new Promise(() => {}); });`, root]);
  await new Promise(resolve => child.stdout.once('data', resolve));
  child.kill('SIGKILL'); await new Promise(resolve => child.on('exit', resolve));
  const left = JSON.parse(await fs.readlink(lock));
  assert.equal(left.pid, child.pid); assert.equal(left.host, hostname());
  assert.equal(await locked(root, () => 'ran'), 'ran');
  await assert.rejects(fs.lstat(lock), code('ENOENT'));
});

test('a live writer is waited for instead of failing BUSY', async t => {
  const root = await fixture(t); const lock = path.join(root, '.writer-lock');
  await fs.symlink(JSON.stringify({ pid: process.pid + 1, host: 'other', at: new Date().toISOString() }), lock);
  const release = new Promise(resolve => setTimeout(async () => { await fs.unlink(lock); resolve(); }, 600));
  await save(root, 'after wait');
  await release;
  await assert.rejects(fs.lstat(lock), code('ENOENT'));
});

test('a lock left by a dead process on this host is reclaimed, including a restart that reuses our pid', async t => {
  const { hostname } = await import('node:os');
  for (const pid of [process.pid, 2 ** 22 + 7]) {
    const root = await fixture(t); const lock = path.join(root, '.writer-lock');
    await fs.symlink(JSON.stringify({ pid, host: hostname(), at: '2026-11-24T08:10:12.895Z' }), lock);
    assert.equal(await locked(root, () => 'ran'), 'ran');
    await assert.rejects(fs.lstat(lock), code('ENOENT'));
  }
});

test('concurrent processes reclaim one dead lock without overlapping writers', async t => {
  const { hostname } = await import('node:os');
  const { spawn } = await import('node:child_process');
  const store = new URL('../src/store.mjs', import.meta.url).href;
  const child = `const { locked } = await import(${JSON.stringify(store)}); const fs = await import('node:fs/promises');
    await locked(process.argv[1], async () => { const f = process.argv[1] + '/in'; await fs.writeFile(f, '', { flag: 'wx' });
      await new Promise(r => setTimeout(r, 30)); await fs.rm(f); });`;
  for (let round = 0; round < 5; round++) {
    const root = await fixture(t); const lock = path.join(root, '.writer-lock');
    await fs.symlink(JSON.stringify({ pid: 2 ** 22 + 7, host: hostname(), at: '2026-11-24T08:10:12.895Z' }), lock);
    const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise(resolve =>
      spawn(process.execPath, ['--input-type=module', '-e', child, root], { stdio: 'inherit' }).on('exit', resolve))));
    assert.deepEqual(codes, [0, 0, 0, 0]);
    await assert.rejects(fs.lstat(lock), code('ENOENT'));
    await assert.rejects(fs.stat(`${lock}.reclaim`), code('ENOENT'));
  }
});

test('a reclaim mutex left by a crash makes writers wait, not spin', async t => {
  const { hostname } = await import('node:os');
  const root = await fixture(t); const lock = path.join(root, '.writer-lock');
  await fs.mkdir(`${lock}.reclaim`);
  await fs.symlink(JSON.stringify({ pid: 2 ** 22 + 7, host: hostname(), at: '2026-11-24T08:10:12.895Z' }), lock);
  const cpu = process.cpuUsage();
  await assert.rejects(locked(root, () => assert.fail('must not run'), { signal: AbortSignal.timeout(1000) }), { name: 'AbortError' });
  const used = process.cpuUsage(cpu); assert((used.user + used.system) / 1000 < 400, 'waiting must sleep between attempts');
  assert((await fs.lstat(lock)).isSymbolicLink());
});

test('an aborted wait gives up without taking the lock', async t => {
  const root = await fixture(t); const lock = path.join(root, '.writer-lock');
  await fs.symlink(JSON.stringify({ pid: process.pid + 1, host: 'other', at: new Date().toISOString() }), lock);
  const controller = new AbortController(); setTimeout(() => controller.abort(), 300);
  await assert.rejects(locked(root, () => assert.fail('must not run'), { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(JSON.parse(await fs.readlink(lock)).host, 'other');
});

test('list honors prefix and a bounded result size', async t => {
  const root = await fixture(t); await save(root, 'a');
  await put(root, 'notes/second.md', input('b'), { key: 'b', expected: 'new' });
  assert.equal((await list(root, 'notes/', 1)).truncated, true);
  assert.equal((await list(root, 'other/', 1)).files.length, 0);
  await assert.rejects(list(root, '', 1001), code('INVALID'));
});

test('all persistence modes are explicit policy; invalid destinations and credentials fail', () => {
  const github = { connection: 'github-personal', repository: 'example/library', branch: 'main' };
  const drive = { connection: 'drive-personal', folderId: 'folder-123' };
  for (const storage of [{ mode: 'local' }, { mode: 'github', github }, { mode: 'drive', drive },
    { mode: 'hybrid', github, drive, githubExtensions: ['.md', '.pdf'], maxGithubBytes: 10485760 }]) {
    assert.equal(validateSettings({ schemaVersion: 1, storage, backup: { mode: 'off' } }).storage.mode, storage.mode);
  }
  for (const storage of [{ mode: 'hybrid', github }, { mode: 'drive' }, { mode: 'local', token: 'secret' },
    { mode: 'hybrid', github, drive, githubExtensions: ['*'], maxGithubBytes: 1 },
    { mode: 'hybrid', github, drive, githubExtensions: ['.pdf'], maxGithubBytes: 104857600 }]) {
    assert.throws(() => validateSettings({ schemaVersion: 1, storage, backup: { mode: 'off' } }), code('INVALID'));
  }
});

test('indexing policy is explicit and legacy settings remain valid', () => {
  for (const mode of ['keyword', 'semantic']) {
    assert.equal(validateSettings({ ...defaults(), indexing: { mode } }).indexing.mode, mode);
  }
  for (const indexing of [{ mode: 'automatic' }, { mode: 'keyword', fallback: 'semantic' }, {}]) {
    assert.throws(() => validateSettings({ ...defaults(), indexing }), code('INVALID'));
  }
  assert.deepEqual(validateSettings(defaults()), defaults());
});

test('configuration survives restart and doctor never equates settings with cloud verification', async t => {
  const root = await fixture(t);
  const config = { ...defaults(), storage: { mode: 'drive', drive: { connection: 'account', folderId: 'folder' } } };
  const run = spawnSync(process.execPath, [cli, 'configure', '--expected', 'new', '--key', 'settings:1'], {
    env: { ...process.env, EZ_LIBRARY_STATE: root }, input: JSON.stringify(config), encoding: 'utf8'
  });
  assert.equal(run.status, 0, run.stderr); assert.deepEqual((await settings(root)).settings, config);
  const doctor = spawnSync(process.execPath, [cli, 'doctor'], { env: { ...process.env, EZ_LIBRARY_STATE: root }, encoding: 'utf8' });
  assert.equal(doctor.status, 0); assert.equal(JSON.parse(doctor.stdout).data.cloudPersistence, 'configured-not-verified');
});

test('help and doctor work without configuration; subprocess environment excludes secrets', async t => {
  const root = path.join(await fixture(t), 'absent');
  for (const args of [['--help'], ['doctor'], ['settings']]) {
    const run = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, EZ_LIBRARY_STATE: root }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  }
  await assert.rejects(fs.stat(root), code('ENOENT'));
  process.env.TELEGRAM_BOT_TOKEN = 'synthetic-test-token';
  process.env.NODE_OPTIONS = '--trace-warnings';
  const env = qmdEnvironment('/state');
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined); assert.equal(env.NODE_OPTIONS, undefined);
  delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.NODE_OPTIONS;
});


test('PDF extraction rejects traversal, symlinks, directories and missing paths before launching Poppler', async t => {
  const root = await fixture(t); await save(root, 'safe');
  await fs.symlink('/etc/passwd', path.join(root, 'files/link.pdf'));
  for (const relative of ['../settings.json', 'link.pdf', 'notes']) {
    const result = spawnSync(process.execPath, [cli, 'pdf-text', '--path', relative], { env: { ...process.env, EZ_LIBRARY_STATE: root }, encoding: 'utf8' });
    assert.equal(result.status, 2); assert.match(result.stderr, /UNSAFE_PATH/); assert.equal(result.stdout, '');
  }
  const result = spawnSync(process.execPath, [cli, 'pdf-text'], { env: { ...process.env, EZ_LIBRARY_STATE: root }, encoding: 'utf8' });
  assert.equal(result.status, 2); assert.match(result.stderr, /Supply --path/);
});

test('local subcommand help succeeds before configuration or write intake',async t=>{
 const root=await fixture(t);
 for(const command of ['put','get','sources','sync-run']) {
  const result=spawnSync(process.execPath,[cli,command,'--library','absent','--help'],{env:{...process.env,EZ_LIBRARY_STATE:root},input:'must not write',encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/put --path/);
 }
 assert.deepEqual(await fs.readdir(root),[]);
});

const run = (root, args, stdin) => spawnSync(process.execPath, [cli, ...args], { input: stdin, env: { ...process.env, EZ_LIBRARY_STATE: root } });

test('non-ASCII text survives put byte for byte, including a character split across stream chunks and pipe buffers', async t => {
  const root = await fixture(t), dash = Buffer.from('–');
  assert.deepEqual([...dash], [0xe2, 0x80, 0x93]);
  // Split the en dash across chunks at each byte boundary, then straddle the 64 KiB pipe buffer through the CLI.
  const text = Buffer.from('range 1–2 – café 😀\n');
  for (const cut of [1, 2, 3, 4, text.length - 1]) {
    await put(root, `split/${cut}.md`, Readable.from([text.subarray(0, cut), text.subarray(cut)]), { key: `split:${cut}`, expected: 'new' });
    assert.deepEqual(await fs.readFile(path.join(root, 'files/split', `${cut}.md`)), text);
  }
  for (const at of [65535, 65536, 65537, 131071]) {
    const body = Buffer.concat([Buffer.alloc(at, 97), dash, Buffer.alloc(70000, 98)]);
    const stored = run(root, ['put', '--path', `big/${at}.md`, '--expected', 'new', '--key', `cli:${at}`], body);
    assert.equal(stored.status, 0, stored.stderr);
    assert.deepEqual(await fs.readFile(path.join(root, 'files/big', `${at}.md`)), body);
    const read = run(root, ['get', '--path', `big/${at}.md`, '--raw']);
    assert.deepEqual(read.stdout, body); assert(!body.includes(Buffer.from('�')));
  }
});

test('put and replace that cannot get the writer lock say so as JSON on stdout, wrote nothing, and the same key succeeds later', async t => {
  const root = await fixture(t), lock = path.join(root, '.writer-lock');
  await fs.mkdir(lock);
  const blocked = run(root, ['put', '--path', 'a.md', '--expected', 'new', '--key', 'busy:1'], 'data');
  assert.equal(blocked.status, 3); assert.equal(blocked.stderr.length, 0);
  const body = JSON.parse(blocked.stdout);
  assert.equal(body.ok, false); assert.equal(body.error.code, 'BUSY');
  // A lock with no owner cannot clear by waiting: no retry hint, and the message says it needs attention.
  assert.equal(body.error.written, false); assert.equal('retryAfterSeconds' in body.error, false);
  assert.match(body.error.message, /needs attention/);
  await assert.rejects(fs.stat(path.join(root, 'files/a.md')), code('ENOENT'));
  assert.deepEqual(await fs.readdir(path.join(root, 'operations')).catch(() => []), []);
  const replace = run(root, ['replace', '--path', 'a.md', '--key', 'busy:2'], JSON.stringify({ before: 'x', after: 'y' }));
  assert.equal(replace.status, 3); assert.equal(JSON.parse(replace.stdout).error.written, false);
  // Other commands keep their stderr contract.
  const other = run(root, ['move', '--path', 'a.md', '--to', 'b.md', '--expected', 'a'.repeat(64), '--key', 'busy:3']);
  assert.equal(other.stdout.length, 0); assert.equal(JSON.parse(other.stderr).error.code, 'BUSY');
  await fs.rmdir(lock);
  const retried = run(root, ['put', '--path', 'a.md', '--expected', 'new', '--key', 'busy:1'], 'data');
  assert.equal(retried.status, 0, retried.stderr); assert.equal(JSON.parse(retried.stdout).data.state, 'stored');
});

const linux = existsSync('/proc/self/fd') ? {} : { skip: '--from-file needs /proc/self/fd (Linux); the plugin runs in a Linux container' };
test('put --from-file streams a workspace file above 1 MiB and refuses unsafe sources before writing', linux, async t => {
  const root = await fixture(t), workspace = await fs.realpath(await fixture(t)), outside = await fs.realpath(await fixture(t));
  const env = { ...process.env, EZ_LIBRARY_STATE: root, EZ_AGENT_WORKSPACE: workspace };
  const invoke = (args, { stdin, environment = env } = {}) => spawnSync(process.execPath, [cli, 'put', '--expected', 'new', ...args], { input: stdin, env: environment, encoding: 'utf8' });
  const data = Buffer.alloc(3 * 1024 * 1024 + 11); for (let i = 0; i < data.length; i++) data[i] = (i * 31) % 251;
  const big = path.join(workspace, 'big.bin'); await fs.writeFile(big, data);
  const ok = invoke(['--path', 'big/a.bin', '--key', 'ff:1', '--from-file', big]);
  assert.equal(ok.status, 0, ok.stderr); const receipt = JSON.parse(ok.stdout).data;
  assert.equal(receipt.state, 'stored'); assert.equal(receipt.bytes, data.length); assert.equal(receipt.sha256, hash(data));
  assert.deepEqual(await fs.readFile(path.join(root, 'files/big/a.bin')), data);
  assert.equal((await digest(path.join(root, 'files/big/a.bin'))).sha256, hash(data));
  const link = path.join(workspace, 'leaves'); await fs.symlink(outside, link);
  await fs.writeFile(path.join(outside, 'secret'), 'x'); await fs.symlink(path.join(outside, 'secret'), path.join(workspace, 'out-link'));
  await fs.mkdir(path.join(workspace, 'dir')); await fs.writeFile(path.join(workspace, 'locked'), 'x'); await fs.chmod(path.join(workspace, 'locked'), 0);
  const refusals = {
    relative: [['--from-file', 'big.bin']], outside: [['--from-file', path.join(outside, 'secret')]],
    directory: [['--from-file', path.join(workspace, 'dir')]], 'symlink out': [['--from-file', path.join(workspace, 'out-link')]],
    'dir symlink out': [['--from-file', path.join(link, 'secret')]], missing: [['--from-file', path.join(workspace, 'absent')]],
    unset: [['--from-file', big], { environment: { ...env, EZ_AGENT_WORKSPACE: '' } }],
    ...(process.getuid?.() === 0 ? {} : { unreadable: [['--from-file', path.join(workspace, 'locked')]] }),
  };
  let n = 0;
  for (const [name, [flag, options]] of Object.entries(refusals)) {
    const r = invoke(['--path', `refused/${n}.bin`, '--key', `ff:r${n++}`, ...flag], options);
    assert.equal(r.status, 2, `${name}: ${r.stdout}${r.stderr}`); assert.equal(JSON.parse(r.stderr).ok, false, name);
  }
  assert.deepEqual(await fs.readdir(path.join(root, 'files')), ['big']);
  assert.match(invoke(['--path', 'x', '--key', 'ff:u', '--from-file', big], { environment: { ...env, EZ_AGENT_WORKSPACE: '' } }).stderr, /stdin/);
  const viaStdin = invoke(['--path', 'small.txt', '--key', 'ff:s'], { stdin: 'hello' });
  assert.equal(viaStdin.status, 0, viaStdin.stderr); assert.equal(JSON.parse(viaStdin.stdout).data.sha256, hash('hello'));
});

test('put --from-file does not read stdin and returns with an open, silent pipe', linux, async t => {
  const root = await fixture(t), workspace = await fs.realpath(await fixture(t));
  await fs.writeFile(path.join(workspace, 'f.txt'), 'abc');
  const child = spawn(process.execPath, [cli, 'put', '--path', 'f.txt', '--expected', 'new', '--key', 'ff:p', '--from-file', path.join(workspace, 'f.txt')],
    { env: { ...process.env, EZ_LIBRARY_STATE: root, EZ_AGENT_WORKSPACE: workspace }, stdio: ['pipe', 'pipe', 'pipe'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20000); let out = '';
  child.stdout.on('data', d => { out += d; });
  const status = await new Promise(resolve => child.on('exit', resolve)); clearTimeout(timer);
  assert.equal(status, 0); assert.equal(JSON.parse(out).data.sha256, hash('abc'));
});

test('put --from-file refuses a path whose directory is swapped around the open, and stores nothing', linux, async t => {
  const root = await fixture(t), workspace = await fs.realpath(await fixture(t)), outside = await fs.realpath(await fixture(t));
  process.env.EZ_AGENT_WORKSPACE = workspace; t.after(() => { delete process.env.EZ_AGENT_WORKSPACE; });
  await fs.mkdir(path.join(workspace, 'd')); await fs.mkdir(path.join(outside, 'd'));
  const inner = path.join(workspace, 'd', 'f'); await fs.writeFile(inner, 'inside'); await fs.writeFile(path.join(outside, 'd', 'f'), 'secret');
  const away = path.join(workspace, 'd.orig'), dir = path.join(workspace, 'd');
  const swap = () => fs.rename(dir, away).then(() => fs.symlink(path.join(outside, 'd'), dir));
  const revert = () => fs.rm(dir).then(() => fs.rename(away, dir));
  const options = n => ({ key: `race:${n}`, expected: 'new' });
  const into = () => fs.rm(dir).then(() => fs.mkdir(dir)).then(() => fs.writeFile(inner, 'inside'));
  await assert.rejects(putFromFile(root, 'a', inner, options(1), { beforeOpen: swap }), code('UNSAFE_PATH'));
  await revert();
  await assert.rejects(putFromFile(root, 'b', inner, options(2), { beforeOpen: swap, afterOpen: revert }), code('UNSAFE_PATH'));
  // symlink at the open, then a real directory (and again a symlink if the path were read by name once more)
  await assert.rejects(putFromFile(root, 'd', inner, options(4), { beforeOpen: swap, afterOpen: into }), code('UNSAFE_PATH'));
  await fs.rm(dir, { recursive: true, force: true }); await fs.rename(away, dir).catch(() => {});
  assert.equal((await fs.stat(dir)).isDirectory() && !(await fs.lstat(dir)).isSymbolicLink(), true);
  assert.deepEqual(await fs.readdir(path.join(root, 'files')).catch(() => []), []);
  assert.equal((await putFromFile(root, 'c', inner, options(3))).sha256, hash('inside'));
});

test('put --from-file refuses cleanly where /proc/self/fd is absent', async t => {
  const root = await fixture(t), workspace = await fs.realpath(await fixture(t));
  process.env.EZ_AGENT_WORKSPACE = workspace; t.after(() => { delete process.env.EZ_AGENT_WORKSPACE; });
  await fs.writeFile(path.join(workspace, 'f'), 'x');
  await assert.rejects(putFromFile(root, 'f', path.join(workspace, 'f'), { key: 'np:1', expected: 'new' }, { procFd: path.join(workspace, 'no-proc') }),
    error => error.code === 'INVALID' && /Linux/.test(error.message));
  assert.deepEqual(await fs.readdir(path.join(root, 'files')).catch(() => []), []);
});
