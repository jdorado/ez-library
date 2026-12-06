# Ez Library

A separate Dockerized plugin for an agent's files and QMD search. Preserve original Markdown and attachments, retrieve relevant notes, and record where the agent should persist them using its existing provider tools.

**Unreleased beta.** QMD supplies search; native rclone bisync supplies explicitly enabled folder synchronization. Existing-folder adoption, automatic indexing and guarded organization are implemented. Native Drive/Dropbox connections require separate authorization and remote QA. GitHub-only sync uses native Git and a repository-specific deploy key registered through the existing GitHub plugin. Hybrid remains an agent-owned persistence policy, not an automatic sync backend. OCR and versioned cloud backup/restore are not supplied. No relay changes are required.

See [existing-folder setup and sync policy](docs/folder-sync.md) and [GitHub two-way or pull-only sync](docs/github-sync.md).

Requires Ez core 0.1.0-beta.50 or newer for the manifest example.
Older cores refuse the update and retain the installed version.

## Multiple libraries

The read-only `library-file` command retrieves an original for authorized channel
attachment delivery: `ez library-file --library NAME -- documents/manual.pdf`.
Supply the exact relative path of the original within the selected Library, not
a QMD URI or extracted-text companion. It emits only file bytes, capped at 20 MiB;
Ez controls the recipient and attachment delivery. The command rejects other
options, traversal and symlinks. It does not grant Library writes or send messages.

Use [named libraries](docs/named-libraries.md) for independent repositories or
folders in one installation. `sources` lists names and destinations;
`source-add --name work --description 'Company documentation'` creates isolated
local state. Add `--library work` to onboarding and file commands. Once multiple
libraries exist, selection is required. `search 'query' --all` returns labelled
QMD results. Existing files remain in `default` without migration.

For Drive/Obsidian workspaces, add [GitHub text history](docs/text-mirror.md)
without moving attachments or changing the working folder.

## Requirements and installation

Use Node 22+, Docker with Compose, and an initialized agent-bound Ez plugin manager supporting deployment schema 3 with service CPU limits. The runtime is capped at 2 CPU cores and 4 GiB memory; optional shared embedding inference uses a separate 2 GiB memory ceiling, roughly 300 MB of model disk and a default half-core CPU limit. GitHub/Drive are optional, separately authorized connections.

Install a reviewed checkout or extracted package using the agent's bound `ez`:

```sh
ez plugins inspect library --source /absolute/ez-library
# Use the exact returned revision after reviewing that source.
ez plugins install library --source /absolute/ez-library --revision sha256:RETURNED_HASH
ez plugins start library
ez library --help
ez library doctor
```

Installation snapshots/builds the package without starting it. `start`, `stop`, `status` and `uninstall` are provided by `ez plugins`. Do not start a parallel standalone deployment for an installed agent. The manifest identifies plugin `library`, owner command `library`, restricted read-only alias `library-query`, and skill `skills/library/SKILL.md`. `ez library-query QUERY --library NAME [--limit 5]` accepts only search arguments and is eligible for an explicit core channel grant; writes and lifecycle operations remain unavailable through that alias.

## Default attachment intake

With the Library skill onboarded, owner-supplied attachments are saved and indexed by default, including when the owner asks only for a summary. The agent records this routing in its workspace tool instructions during onboarding. Explicit do-not-save requests override the default. This is agent guidance, not a relay upload hook.

`ez library pdf-text --path documents/example.pdf` runs bundled Poppler and emits UTF-8 text with page breaks. The agent preserves the original, saves source-linked Markdown, refreshes QMD, and verifies retrieval. Scanned PDFs require a separate OCR tool; an archived original alone is not content indexing. Provider uploads still follow the selected settings.

## First usable library

Choose local storage initially; `settings.json` here is a temporary input file in the owning workspace:

```json
{"schemaVersion":1,"storage":{"mode":"local"},"backup":{"mode":"off"}}
```

```sh
ez library configure --expected new --key setup-local-1 < settings.json
printf '# Travel checklist\n\nPassport, charger and toothbrush.\n' | ez library put --path notes/travel.md --expected new --key travel-1
ez library get --path notes/travel.md
ez library qmd collection add /state/files --name library --mask '**/*.{md,txt}'
ez library qmd search 'passport' -c library --json -n 5
ez library qmd get qmd://library/notes/travel.md
```

`get` returns the content hash and size; `get --raw` emits exact bytes, including binary attachments. Files enter on stdin, or, above the host's 1 MiB stdin cap, by `put --from-file ABSOLUTE_PATH`: the service mounts the agent workspace read-only (`workspace: true`) and the plugin reads the file there, only inside the workspace root the host names in `EZ_AGENT_WORKSPACE`. Readback proves local storage only. Each agent's registry provides a separate data volume; never share it across identities merely to share search.

For files larger than the executor's output allowance, first read metadata,
then use `get --path RELATIVE --offset 0 --length 524288 --expected SHA256`.
Range reads return JSON with base64 `content`, actual `length`, `chunkSha256`,
full source `bytes` and `sha256`, `nextOffset`, and `eof`. Decode each range,
verify its digest and contiguous offset, and continue at `nextOffset` until
`eof`; verify the assembled source size and digest. Every range hashes the
same open file it reads and rejects a changed source before emitting content.
Lengths are 1–524288 bytes; an offset at EOF returns an empty final range.
Range flags require all three values and cannot combine with `--raw`.

For a shared text file, `replace --path RELATIVE --key KEY` takes a JSON object
with exactly `before` and `after` strings on stdin. Supply the complete unique
block you own, including its identity and boundaries. Library reads current
bytes under its existing writer lock, requires exactly one literal `before`
match, and atomically replaces only that match. Other blocks, line endings and
Unicode bytes remain untouched. An absent/ambiguous match is a conflict, never
a fuzzy merge. Input is capped at 256 KiB and the UTF-8 file at 8 MiB; empty,
identical or ambiguous resulting blocks are rejected.

The existing history and operation receipt preserve recovery. Same-key replay
recognizes a unique `after` block even if unrelated text changed later. A
`stored` replacement receipt proves that block is present, not that the whole
file remains at its original post-write hash; the response includes the current
whole-file hash. Re-read a changed owning block rather than replaying stale
content with a fresh key. This operation adds no caller permissions, lock
override, automatic retry, append behavior or remote-sync process.

When a file is already in Library, `gzip --path SOURCE --to DEST.gz
--expected SOURCE_SHA256 --key KEY` compresses it inside the existing writer
lock. Only paths and the expected source hash cross the transport; archive
bytes do not travel through stdin. The source is retained, the destination must
be new, and existing operation receipts provide replay and interrupted-write
reconciliation. The receipt binds the source path/size/hash and gzip encoding to
the stored archive size/hash. Compression is level 9 with no current timestamp.
Both source and output retain the 512 MiB limit. This command does not update a
domain archive index, remove evidence or synchronize it remotely; those remain
explicit owning-workflow steps after verified readback.

Semantic embeddings are **off by default**. Enable them explicitly through the owning agent's host manager:

```sh
ez plugins shared-enable library embeddings
ez plugins shared-status library embeddings
ez library doctor
ez library qmd query 'vec: What should I pack for a trip?' -c library --no-rerank --json -n 5
```

The manager discovers or creates one compatible embedding worker per Docker daemon. Clients share a read-only Unix-socket mount; model weights stay in the worker's persistent volume. Each agent keeps its own files, QMD database and vectors. No public port or Docker socket is mounted in Library. Concurrent first enables converge on one named container.

Enablement returns while the worker loads its model. `doctor` reports service and private-index readiness separately. The existing resident service indexes local files once the worker is ready, then checks every 60 seconds; adopted folders refresh after sync. `qmd update` and `qmd embed --no-gpu --max-docs-per-batch 8` can request immediate refresh under the same writer lock. A busy lock means wait for its active writer. Keyword search works while semantic indexing is pending or unavailable.

Only embedding/tokenizer inference is shared. Use structured `vec:` queries with `--no-rerank`; query expansion, reranking and per-agent `qmd pull` are deliberately unavailable. There is no silent local-model fallback. The pinned QMD transport patch leaves chunking, prompt formatting, storage and retrieval in QMD; see [shared embeddings](docs/shared-embeddings.md).

`ez plugins shared-disable library embeddings` detaches this Library and preserves its files and index. Stopping or uninstalling a Library never stops or deletes the shared worker/models. Retrieval is a snapshot; `library get` checks current bytes.

## Browsable remote mirror

Drive and GitHub persistence keep ordinary files at their original relative paths: PDFs, Markdown and zero-byte files can be browsed directly. No archive or base64 bundle substitutes for the current tree. GitHub does not represent empty directories. Provider revision history remains separate from the visible current files.

For an adopted folder, the resident service runs native bisync and indexes changes. The default interval is 60 seconds after each completed cycle, so transfers and embedding add latency. Where a native binding exists, it is the only writer for that destination. Never run a second manual writer against a bound destination.

## Backup after each save

When the owner asks to enable Drive backup and sync, the onboarded agent copies the existing Library now and backs up subsequent saved originals and derived notes in their intake tasks. It preserves local primary storage and records the verified private destination. Daily schedules are not a substitute or an implicit default. Failed uploads remain pending and are reported separately from successful local saves. This guidance uses existing provider tools; it does not watch external filesystem writes.

## Persistence settings

`ez library settings` returns the current settings and revision hash. Replace settings with `configure --expected HASH --key NEW_KEY < settings.json`. Supported storage modes are `local`, `drive`, `github`, and `hybrid`. [Settings and provider handoff](docs/persistence.md) define their schema and verification boundary. `doctor` reports cloud settings as `configured-not-verified`; successful configuration is never presented as a remote save.

## File writes and recovery

`put --expected new` creates a file. Replacements require the current SHA-256 from `get`, a new operation key, and new bytes on stdin. A matching retry returns the recorded outcome only if current bytes still match. Reusing a key with different content or preconditions fails. `operation --key KEY` reports `stored`, `changed`, or `missing` from actual bytes, including after interruption. On a Git-bound Library it also returns `git: { state, commit }` for the write's path: `pushed` with the last remote commit that changed it (the same bytes are on the remote branch as of the last fetch or push; a removal is `pushed`, with no commit, once the path is absent at the remote tip), `pending` (not on the remote yet, so the next sync cycle carries it; pull-only and ignored files stay pending), or `unknown` (local Git could not be read). It reads local Git only and never calls the network, so `put` never waits on a sync. Verify against the provider with the returned commit when proof beyond the last sync is needed. Previous content is retained in `/state/history/<sha256>`; an operator can export it from the private volume and restore through a new guarded `put`.

Intake stages a private hidden temporary file beside its destination and atomically renames it under the Library writer lock, including when `/state/files` is a separate mount. No storage migration is needed.

Maximum intake is 512 MiB per file; the plugin applies no smaller limit to `put`. Ez's plugin broker caps stdin and command output at 1 MiB each per call, so stdin carries at most 1 MiB. Write a larger file with `put --path RELATIVE --expected new --key KEY --from-file /absolute/workspace/path` (the file is the only source and stdin is ignored; everything else about `put` is unchanged), and read it back with `get --offset/--length`. A `--from-file` path must be absolute, resolve to a regular file inside the workspace root (symlinks that leave it are refused) and the host must provide `EZ_AGENT_WORKSPACE`; otherwise the call fails before anything is written. An installer must declare the service's workspace mount, which core applies on install. Hidden paths, traversal, symlinks and special files are unsupported. `move --path SOURCE --to DEST --expected HASH --key KEY` and `remove --path SOURCE --expected HASH --key KEY` preserve recovery bytes and reject stale revisions. Their operation receipts live in the plugin volume, so child tasks do not need to edit a parent workspace manifest. `list --prefix notes/ --limit 100` is bounded and reports truncation; it is not a full backup manifest. All local commands emit JSON except `get --raw`; errors use stderr, except `BUSY` from `put` and `replace`, which is JSON on stdout (below). `CONFLICT` stays on stderr with the same exit code 3, so a caller that sees exit 3 reads stdout for `BUSY` and stderr for `CONFLICT`. Exit codes: 2 invalid input, 3 conflict/busy, 4 unavailable/uncertain. QMD preserves its native codes.

## State, lifecycle and limits

The named `data` volume contains `/state/files`, `settings.json`, `operations`, `history`, `tmp`, and `qmd`. Private state is not encrypted at rest. Native rclone credentials belong only in `/state/sync/rclone.conf`, outside mirrored files and settings. Adopted-folder state and receipts live under `/state/sync`; extracted PDF text lives under `/state/index-text`. The service supervises enabled native sync; commands run through the manager's isolated client containers. Its health check proves the CLI loads, not search readiness or persistence.

Stop the plugin before an operator takes a volume snapshot using an existing backup tool. Preserve originals, settings, receipts and history together. QMD indexes/models are rebuildable. Uninstall removes the deployment and registry binding but preserves volumes. Account revocation is a separate action in the provider's plugin/account. See [release and rollback practices](docs/releasing.md).

Library writers take `/state/.writer-lock` in turn: the lock is a symlink whose target is its owner record (pid, host, time), created and removed in one step, so it never exists without its owner. A command waits up to 60 seconds for a live writer (a running sync holds the same lock) before returning `BUSY`. A lock with no readable owner (including a directory, with or without an `owner` file, left by a release before 0.1.0-beta.27) returns `BUSY` after a one-second grace. For `put` and `replace`, `BUSY` is JSON on stdout (exit 3), not stderr: `{"ok":false,"error":{"code":"BUSY","message":...,"written":false,"retryAfterSeconds":30}}`. `retryAfterSeconds` appears only while a live writer or sync holds the lock; a lock with no owner or a stuck reclaim omits it and the message says the lock needs attention. The lock is taken before the receipt, so nothing was written and the same `--key` can be retried. There is no queue and no background retry. An interrupted command may leave `/state/.writer-lock`, or QMD's own embed lock below `/state/qmd/cache/qmd`. Confirm no Library client/embedding command is active before removing only the stale lock. Never delete the index or originals as a lock workaround. Run `operation` to reconcile an interrupted file write. Concurrent writes directly to `/state/files` are unsupported. Edit the mapped external folder instead, or use guarded Library commands.

## Development

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm run release:check
docker build --target test -t ez-library-tests .
docker build --target runtime -t ez-library:local .
EZ_LIBRARY_IMAGE=ez-library:local node docker/smoke.mjs
```

CI uses synthetic files only. Real account transfer, clean-host/reboot acceptance and cloud restore must be verified separately before claiming those capabilities. See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and [QMD upstream](https://github.com/tobi/qmd).

Local Library subcommands accept `--help` without reading configuration or
consuming stdin. Native `qmd`, `git` and `rclone` retain their own help flags.
