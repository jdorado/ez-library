import { setTimeout } from 'node:timers/promises';
import { mirrorStatus } from './git-mirror.mjs';
import { syncRun, syncStatus } from './sync.mjs';
import { locked, UMASK } from './store.mjs';
import { refreshIndex } from './indexer.mjs';
import { embeddingStatus } from './embedding-client.mjs';
import { catalog, libraryRoot } from './libraries.mjs';

// One resident supervisor, no LLM polling or provider transport implementation.
// Native bisync owns deltas, conflicts, receipts, and recovery. The same Library
// writer lock serializes CLI writes, transfers, and QMD refresh.
process.umask(UMASK);
const root = process.env.EZ_LIBRARY_STATE || '/state';
let stopping = false;
const controller = new AbortController();
process.on('SIGTERM', () => { stopping = true; controller.abort(); });
process.on('SIGINT', () => { stopping = true; controller.abort(); });
const due = new Map();
while (!stopping) {
  let interval = 60;
  try {
    for (const { name } of (await catalog(root)).libraries) {
      if (stopping) break;
      try {
        const selected = await libraryRoot(root, name);
        const { config } = await syncStatus(selected);
        const mirror = (await mirrorStatus(selected)).config;
        const enabled = config?.mode === 'two-way' || (config?.backend === 'git' && config.mode === 'pull-only');
        if (!enabled && (config || mirror?.mode !== 'one-way')) {
          due.delete(name);
          if ((await embeddingStatus()).state === 'ready') await locked(selected, refreshIndex, { signal: controller.signal });
          continue;
        }
        if ((due.get(name) || 0) <= Date.now()) {
          try { await syncRun(selected, root, { signal: controller.signal }); }
          finally { due.set(name, Date.now() + (config?.intervalSeconds || 60) * 1000); }
        }
        interval = Math.min(interval, Math.max(1, ((due.get(name) || 0) - Date.now()) / 1000));
      } catch (error) {
        process.stderr.write(JSON.stringify({ event: 'library-sync', library: name, code: error.code || 'UNAVAILABLE', message: error.message }) + '\n');
      }
    }
  } catch (error) {
    process.stderr.write(JSON.stringify({ event: 'library-sync', code: error.code || 'UNAVAILABLE', message: error.message }) + '\n');
  }
  if (!stopping) await setTimeout(interval * 1000, undefined, { signal: controller.signal }).catch(() => {});
}
