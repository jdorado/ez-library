import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { atomic, fail, hash, jsonBytes, locked, safePath, settings } from './store.mjs';
import { native, succeeded } from './native.mjs';
import { inventory, gitInventory } from './indexer.mjs';

const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const privateDir = (root, repo) => path.join(root, 'sync/keys', hash(repo));
export function repositoryURL(repository) {
  if (typeof repository === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) && !repository.split('/').some(x => x.startsWith('.'))) return `git@github.com:${repository}.git`;
  if (typeof repository === 'string' && path.isAbsolute(repository) && !/[\x00-\x1f]/.test(repository)) return repository;
  fail('INVALID', 'Use owner/repository or an explicitly selected local bare repository');
}
export async function gitKey(root, repository) {
  if (path.isAbsolute(repositoryURL(repository))) fail('INVALID', 'Local Git needs no deploy key');
  return locked(root, async root => {
    const dir = privateDir(root, repository);
    await safePath(root, path.relative(root, dir) + '/key', true);
    const key = path.join(dir, 'key');
    try { await fs.access(key); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      succeeded(await native(root, '/usr/bin/ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'Ez Library repository sync', '-f', key]), 'Generate repository key');
    }
    // Public trust material is fetched over authenticated HTTPS, never TOFU.
    const response = await fetch('https://api.github.com/meta', { redirect: 'error', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'ez-library' } });
    if (!response.ok) fail('UNAVAILABLE', 'Cannot verify GitHub SSH host keys');
    const { ssh_keys: keys } = await response.json();
    if (!Array.isArray(keys) || !keys.length || keys.some(k => !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+/=]+$/.test(k))) fail('UNAVAILABLE', 'Unexpected GitHub host-key response');
    await atomic(path.join(dir, 'known_hosts'), keys.map(k => 'github.com ' + k).join('\n') + '\n');
    return { repository, publicKey: (await fs.readFile(key + '.pub', 'utf8')).trim(), registration: 'Register this public key through the connected GitHub plugin: read-only for pull-only sync, write access for two-way sync. Private key stays in Library.' };
  });
}

// Remote-touching Git calls are bounded so a stalled transport ends the cycle
// (UNAVAILABLE) and releases the writer lock instead of blocking every writer.
export const network = () => ({ timeout: Number(process.env.EZ_LIBRARY_GIT_TIMEOUT_MS) || 5 * 60 * 1000 });

export function git(root, config, args, options = {}) {
  const dir = privateDir(root, config.repository);
  const workTree = path.join(root, config.textMirror ? 'sync/text-mirror/files' : 'files');
  const gitDir = path.join(root, config.textMirror ? 'sync/text-mirror/git' : config.existingCheckout ? 'files/.git' : 'sync/git');
  return native(root, '/usr/bin/git', ['-C', workTree, '--git-dir=' + gitDir, '--work-tree=' + workTree,
    '-c', 'safe.directory=' + workTree, '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', '-c', 'core.filemode=false',
    '-c', 'user.name=Ez Library', '-c', 'user.email=library@localhost', ...args], {
    ...options, env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: path.isAbsolute(config.repository) ? 'file' : 'ssh',
      GIT_SSH_COMMAND: ['/usr/bin/ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-o', 'IdentitiesOnly=yes',
        '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + path.join(dir, 'known_hosts'), '-i', path.join(dir, 'key')].map(quote).join(' ') } });
}

export async function tree(root, config, ref) {
  const output = succeeded(await git(root, config, ['ls-tree', '-rz', '--full-tree', ref]), 'Read repository tree');
  const entries = [];
  for (const record of output.split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(record);
    if (!match) fail('UNSAFE_PATH', 'Git sync does not support symlinks or submodules');
    const name = match[3];
    // Git metadata paths may exist in the repository, but are never executable
    // workspace policy. Reject traversal/control paths and Git's own directory.
    if (/[\x00-\x1f\\]/.test(name) || name.split('/').some(x => !x || x === '.' || x === '..' || x.toLowerCase() === '.git')) fail('UNSAFE_PATH', 'Unsafe repository path');
    entries.push({ path: name, oid: match[2] });
  }
  return entries;
}

async function checkPolicy(root, repository, branch) {
  const storage = (await settings(root)).settings.storage;
  if (['hybrid', 'drive'].includes(storage.mode)) fail('CONFLICT', 'GitHub-only sync cannot override Drive/Hybrid policy; review and change storage policy before adopting');
  if (storage.mode === 'github' && (storage.github.repository !== repository || storage.github.branch !== branch)) fail('CONFLICT', 'Git binding must match configured repository and branch');
}

async function existingCheckout(root, config) {
  const metadata = await fs.lstat(path.join(root, 'files/.git'));
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail('UNSAFE_PATH', 'Existing checkout requires an ordinary .git directory');
  const branch = succeeded(await git(root, config, ['symbolic-ref', '--quiet', '--short', 'HEAD']), 'Read checkout branch').trim();
  if (branch !== config.branch) fail('CONFLICT', 'Checkout branch no longer matches the Library binding');
  const origin = succeeded(await git(root, config, ['remote', 'get-url', 'origin']), 'Read checkout origin').trim();
  const allowed = [repositoryURL(config.repository)];
  if (!path.isAbsolute(config.repository)) allowed.push(`https://github.com/${config.repository}.git`, `https://github.com/${config.repository}`);
  if (!allowed.includes(origin) || (config.checkoutOrigin && origin !== config.checkoutOrigin)) fail('CONFLICT', 'Checkout origin does not match the selected repository');
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'index.lock']) {
    try { await fs.lstat(path.join(root, 'files/.git', name)); fail('CONFLICT', 'Checkout has an active Git operation; finish it before syncing'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  await sharedRepository(root, config);
  const staged = await git(root, config, ['diff', '--cached', '--name-only', '-z']);
  const paths = succeeded(staged, 'Inspect existing index').split('\0').filter(Boolean);
  if (paths.length) fail('CONFLICT', `Checkout has ${paths.length} staged change(s) (${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', ...' : ''}); commit them with native git, or unstage them (git restore --staged -- PATH) so the next cycle commits them`);
  return origin;
}

// A mounted checkout can also be written by the agent's own git under another uid in the
// Library's group, with a 022 umask. Repository config (read by every git that runs here, unlike
// a -c flag) makes Git create its objects, refs, logs and index group read/write, so neither
// writer leaves metadata the other cannot update. It does not change what already exists, so each
// cycle also gives the group what Git would for the metadata this uid owns: directories rwx and
// setgid, writable files rw. Entries another uid owns can only be changed by that uid or an admin.
export const SHARED_REPOSITORY = 'group';
export async function readSharedRepository(root, config) {
  const current = await git(root, config, ['config', '--local', '--get', 'core.sharedRepository']);
  if (![0, 1].includes(current.code)) succeeded(current, 'Read shared repository setting');
  return current.stdout.trim() || null;
}
async function sharedRepository(root, config) {
  if (await readSharedRepository(root, config) !== SHARED_REPOSITORY) succeeded(await git(root, config, ['config', '--local', 'core.sharedRepository', SHARED_REPOSITORY]), 'Share repository with the Library group (if permission is denied, give the checkout\'s .git group write once)');
  await groupUnwritable(root, true);
}
// .git entries the group cannot write (read-only object files excepted), relative to the checkout.
// With repair, those this uid owns are fixed first and only other owners' entries are returned.
export async function groupUnwritable(root, repair = false) {
  const base = path.join(root, 'files'), uid = process.getuid(), left = [];
  // Another git may remove a lock or temporary entry meanwhile; that entry is simply skipped.
  const gone = error => { if (['ENOENT', 'ELOOP'].includes(error.code)) return null; throw error; };
  async function visit(file, top) {
    const stat = await fs.lstat(file).catch(gone);
    if (!stat || stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) return;
    const want = stat.isDirectory() ? 0o070 : stat.mode & 0o200 ? 0o060 : 0;
    if ((stat.mode & want) !== want) {
      if (repair && stat.uid === uid) {
        // Through a handle opened without following links, so a swapped-in symlink is never chmodded.
        const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(gone);
        // setgid keeps new entries in the directory's group; the kernel may drop it, which Git tolerates too.
        if (handle) try { await handle.chmod((stat.mode & 0o7777) | want | (stat.isDirectory() ? 0o2000 : 0)); } finally { await handle.close(); }
      } else left.push(path.relative(base, file));
    }
    // A missing checkout .git is an error; a vanished subdirectory is not.
    if (stat.isDirectory()) for (const name of await fs.readdir(file).catch(top ? e => { throw e; } : gone) ?? []) await visit(path.join(file, name), false);
  }
  await visit(path.join(base, '.git'), true);
  return left;
}
async function cleanPullTree(root, config) {
  const changes = succeeded(await git(root, config, ['status', '--porcelain=v1', '--untracked-files=all']), 'Inspect pull-only working tree');
  if (changes) fail('CONFLICT', 'Pull-only library has local changes; preserve and reconcile them before syncing');
}

export async function gitAdopt(root, repository, branch = 'main', stateRoot = root, reuseCheckout = false, mode = 'two-way') {
  if (!['two-way', 'pull-only'].includes(mode)) fail('INVALID', 'Use two-way or pull-only Git sync');
  const remote = repositoryURL(repository);
  return locked(root, async root => {
    await checkPolicy(root, repository, branch);
    if (path.isAbsolute(remote)) {
      const real = await fs.realpath(remote), base = await fs.realpath(stateRoot);
      if (real !== remote || real === base || real.startsWith(base + '/') || base.startsWith(real + '/')) fail('UNSAFE_PATH', 'Git source must be outside Library state');
    }
    await fs.mkdir(path.join(root, 'sync'), { recursive: true, mode: 0o700 });
    const binding = await safePath(root, 'sync/config.json');
    try { await fs.access(binding); fail('CONFLICT', 'A sync binding already exists'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const config = { schemaVersion: 1, backend: 'git', repository, branch, mode: 'paused', intervalSeconds: 60, ...(reuseCheckout ? { existingCheckout: true } : {}) };
    if (reuseCheckout) {
      config.checkoutOrigin = await existingCheckout(root, config);
      await tree(root, config, 'HEAD');
      succeeded(await git(root, config, ['fetch', '--no-tags', remote, 'refs/heads/' + branch], network()), 'Verify selected remote');
      await tree(root, config, 'FETCH_HEAD');
      // No checkout, reset, commit or push during adoption. Native history and
      // eligible unstaged edits remain owned by the existing checkout.
      succeeded(await git(root, config, ['merge-base', 'HEAD', 'FETCH_HEAD']), 'Verify shared history');
      if (mode === 'pull-only') await cleanPullTree(root, config);
      config.mode = mode;
      await atomic(binding, jsonBytes(config));
      return { config, imported: 0, indexing: 'pending' };
    }
    try { await fs.lstat(path.join(root, 'files/.git')); fail('CONFLICT', 'Use --existing-checkout to reuse existing Git metadata'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    // Local state can be preserved in-place only when the remote has the same
    // bytes at every existing path. Extra local files stay as pending additions.
    const local = await inventory(path.join(root, 'files'), '', { includeHidden: true });
    succeeded(await git(root, config, ['check-ref-format', '--branch', branch]), 'Validate branch');
    const repoDir = await safePath(root, 'sync/git/probe', true);
    await fs.mkdir(path.dirname(repoDir), { recursive: true, mode: 0o700 });
    succeeded(await native(root, '/usr/bin/git', ['init', '--bare', path.join(root, 'sync/git')], { env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }), 'Initialize Git');
    succeeded(await git(root, config, ['config', 'core.bare', 'false']), 'Configure Git');
    succeeded(await git(root, config, ['remote', 'add', 'origin', remote]), 'Set Git remote');
    // A failed setup leaves the prepared binding paused, never silently rebound.
    await atomic(binding, jsonBytes(config));
    succeeded(await git(root, config, ['fetch', '--no-tags', 'origin', 'refs/heads/' + branch], network()), 'Fetch existing branch');
    const entries = await tree(root, config, 'FETCH_HEAD');
    const existing = new Map(local.map(f => [f.path, f]));
    for (const entry of entries) {
      if (!existing.has(entry.path)) continue;
      const oid = succeeded(await git(root, config, ['hash-object', '--no-filters', '--', path.join(root, 'files', entry.path)]), 'Check local original').trim();
      if (oid !== entry.oid) fail('CONFLICT', 'Existing local original differs from Git: ' + entry.path);
    }
    succeeded(await git(root, config, ['symbolic-ref', 'HEAD', 'refs/heads/' + branch]), 'Select branch');
    succeeded(await git(root, config, ['reset', '--mixed', 'FETCH_HEAD']), 'Initialize native index');
    const missing = entries.filter(e => !existing.has(e.path)).map(e => e.path + '\0').join('');
    if (missing) succeeded(await git(root, config, ['checkout-index', '-z', '--stdin'], { input: missing }), 'Import tracked files');
    if (mode === 'pull-only') await cleanPullTree(root, config);
    config.mode = mode;
    await atomic(binding, jsonBytes(config));
    return { config, imported: entries.length, indexing: 'pending' };
  });
}

// Whether the remote, as of the last fetch or push, holds what a write receipt names: the
// file's bytes, or for a removal its absence at the remote tip. Reads local Git only (paths are
// literal, never pathspec patterns) and never touches the network. For a present file `commit` is
// the last remote commit that changed the path; a removal has none. pull-only and ignored files stay pending.
export async function remoteReceipt(root, config, view) {
  const present = ['stored', 'moved'].includes(view.state);
  if (view.kind === 'settings' || !(present || view.state === 'removed')) return null;
  const name = view.kind === 'move' ? view.to : view.path;
  const read = async args => { const r = await git(root, config, ['--literal-pathspecs', ...args]); return r.code === 0 ? r.stdout.trim() : null; };
  const tip = await read(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/' + config.branch]);
  if (!tip) return { state: 'pending', commit: null };
  const entry = await read(['ls-tree', tip, '--', name]);
  if (entry === null) return { state: 'unknown', commit: null };
  const remote = /^\d+ blob ([a-f0-9]+)\t/.exec(entry)?.[1] ?? null;
  if (!present) return { state: remote === null ? 'pushed' : 'pending', commit: null };
  const local = await read(['hash-object', '--no-filters', '--', path.join(root, 'files', name)]);
  if (local === null) return { state: 'unknown', commit: null };
  if (remote !== local) return { state: 'pending', commit: null };
  const commit = await read(['log', '-n', '1', '--format=%H', tip, '--', name]);
  return commit ? { state: 'pushed', commit } : { state: 'unknown', commit: null };
}

export async function gitTransfer(root, config, step = async () => {}) {
  if (!['two-way', 'pull-only'].includes(config.mode)) fail('INVALID', 'Use two-way or pull-only Git sync');
  const pullOnly = config.mode === 'pull-only';
  await checkPolicy(root, config.repository, config.branch);
  if (config.existingCheckout) await existingCheckout(root, config);
  const actualRemote = succeeded(await git(root, config, ['remote', 'get-url', 'origin']), 'Check bound remote').trim();
  if (actualRemote !== (config.checkoutOrigin || repositoryURL(config.repository))) fail('CONFLICT', 'Git remote no longer matches the Library binding');
  const conflict = succeeded(await git(root, config, ['ls-files', '--unmerged']), 'Inspect merge state');
  if (conflict) fail('CONFLICT', 'Git merge unresolved; use native git status/show/add to resolve both retained versions before syncing');
  if (pullOnly) await cleanPullTree(root, config);
  else {
    const files = config.existingCheckout ? await gitInventory(root) : await inventory(path.join(root, 'files'), '', { includeHidden: true });
    const ignored = new Set(succeeded(await git(root, config, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']), 'Inspect ignored files').split('\0').filter(Boolean));
    if (files.some(f => !ignored.has(f.path) && f.bytes >= 100 * 1024 * 1024)) fail('TOO_LARGE', 'GitHub ordinary files must be below 100 MiB; select another storage mode for larger media');
    succeeded(await git(root, config, ['add', '--all', '--', '.']), 'Stage Library changes');
    const stagedTree = succeeded(await git(root, config, ['write-tree']), 'Read staged tree').trim();
    await tree(root, config, stagedTree);
    const diff = await git(root, config, ['diff', '--cached', '--quiet']);
    if (![0, 1].includes(diff.code)) succeeded(diff, 'Inspect staged changes');
    const merging = await git(root, config, ['rev-parse', '--verify', 'MERGE_HEAD']);
    if (diff.code === 1 || merging.code === 0) succeeded(await git(root, config, ['commit', '--no-gpg-sign', '-m', 'Sync Library changes']), 'Commit Library changes');
  }
  const transport = config.existingCheckout ? repositoryURL(config.repository) : 'origin';
  const trackingRef = 'refs/remotes/origin/' + config.branch;
  await step('fetch');
  succeeded(await git(root, config, ['fetch', '--no-tags', transport, 'refs/heads/' + config.branch], network()), 'Fetch remote changes');
  await tree(root, config, 'FETCH_HEAD');
  // Native fetch may itself update origin's tracking ref, including when its
  // URL was supplied directly. Compare-and-swap against that post-fetch value.
  const previousTracking = config.existingCheckout ? await git(root, config, ['rev-parse', '--verify', '--quiet', trackingRef]) : null;
  if (previousTracking && ![0, 1].includes(previousTracking.code)) succeeded(previousTracking, 'Read origin revision');
  const head = succeeded(await git(root, config, ['rev-parse', 'HEAD']), 'Read local commit').trim();
  if (pullOnly) {
    const ancestor = await git(root, config, ['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD']);
    if (ancestor.code === 1) fail('CONFLICT', 'Pull-only library has local commits or rewritten remote history; reconcile before syncing');
    succeeded(ancestor, 'Check pull-only fast-forward');
  }
  const merge = await git(root, config, ['merge', '--no-overwrite-ignore', ...(pullOnly ? ['--ff-only'] : ['--no-edit', '--no-gpg-sign']), 'FETCH_HEAD']);
  if (merge.code !== 0) {
    if (succeeded(await git(root, config, ['ls-files', '--unmerged']), 'Inspect conflicts')) fail('CONFLICT', 'Both revisions retained in Git merge stages. Resolve the merge before sync/indexing resumes');
    succeeded(merge, 'Merge remote changes');
  }
  const commit = succeeded(await git(root, config, ['rev-parse', 'HEAD']), 'Read synchronized commit').trim();
  if (!pullOnly) { await step('push'); succeeded(await git(root, config, ['push', transport, 'HEAD:refs/heads/' + config.branch], network()), 'Push Library changes'); }
  await step('verify');
  const remote = succeeded(await git(root, config, ['ls-remote', '--exit-code', transport, 'refs/heads/' + config.branch], network()), 'Verify remote commit').trim().split(/\s+/)[0];
  if (remote !== commit) fail('UNCERTAIN', 'Remote advanced during verification; fetch/reconcile on the next cycle');
  if (config.existingCheckout) {
    // Push can also record the verified tracking value itself. Keep the guard
    // for other changes, but do not reject a ref already at the desired commit.
    const tracking = await git(root, config, ['rev-parse', '--verify', '--quiet', trackingRef]);
    if (![0, 1].includes(tracking.code)) succeeded(tracking, 'Read verified origin revision');
    if (tracking.code !== 0 || tracking.stdout.trim() !== commit)
      succeeded(await git(root, config, ['update-ref', trackingRef, commit, previousTracking.code === 0 ? previousTracking.stdout.trim() : '0'.repeat(40)]), 'Record verified origin revision');
  }
  return { commit, previousCommit: head, remoteVerified: true };
}
