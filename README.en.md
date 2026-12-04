# dsh-session-backup

English | [中文](./README.md) · [Changelog](./CHANGELOG.md)

Backs up every session **before** the DeepSeek Harness Web GUI permanently deletes it, adds multi-select batch delete/backup to the session list, and restores a backup in one click — all as a user plugin, without touching any installed harness file.

**Permanent deletion itself is also provided by this plugin** (the row-menu delete entry, the confirm dialog, and the cascade engine all live inside the plugin), so upgrading the harness can never take deletion away: upstream ≥ 0.2.1-alpha.5 has no kernel delete at all, and on the local alpha.3 build the kernel's delete row is shadowed — every version renders exactly this plugin's row.

## What you get

| feature | where you see it |
| --- | --- |
| automatic backup on delete | nothing to do — confirming **Delete session…** silently saves the latest backup first; the log is removed only after that save succeeds |
| multi-select + batch backup/delete | **多选 (Select)** in the sidebar footer, a checkbox on each row, and a **选择/加入选择** row in each session's "…" menu |
| backup manager with multiselect and one-click restore | **备份 (Backups)** in the sidebar footer. Select individual backups or select all for batch deletion. Optionally verify one backup or keep it after restore; by default a successful restore still consumes it. The session appears pinned at the front of its group; a session whose Workspace no longer exists appears under “Ungrouped” |

Blank placeholder rows (the provisional 新建会话 / New session row) and archived rows carry no checkbox: the harness renders neither a status slot nor its own actions for them, so they cannot be selected. They hold no conversation to preserve, and the next 新建会话 adopts the blank one.

## What the backup guarantees

- **Back up before deleting** — single and batch deletion attempt a preflight backup, then verify and save the **final backup** after stopping work and acquiring the write lease. Preflight path and I/O errors do not stop activity, purge reminders, or remove workspace membership. Only a consistency failure caused by a changing source may proceed with an explicitly authorized stop, followed by a strict final backup. A final-backup failure preserves the existing backup and live log. Residual-only cleanup requires both persistence and directory checks to confirm that the log is absent.
- **One copy per content** — reuse compares both the session-log fingerprint (per-file `relative path:sha256`) and the physical-file inventory. Unchanged logs, inventory, and file contents **reuse** the existing backup (`reused: true`) without another directory. Changes to generated sources, registered copies, or upload inventories and contents **refresh the latest backup at the same path** (`updated: true`), even when the log is unchanged, so “back up manually, then delete” also captures file updates. The replacement is fully written and verified before replacing the old copy; failures preserve the old backup and abort deletion. Repeated backup requests refresh the same way, and existing historical backups are never pruned in bulk.
- **Concurrency-safe** — backup / restore / remove-backup requests for one session run serialized, so clicking a manual backup and a delete together never writes two copies.
- **File contents are recoverable; unbacked data stays protected** — version 4 backups include eligible generated sources, registered `sessionArtifacts` copies, and local public upload contents referenced by the logs. Restore brings these archived files back along with the logs. After successful session-log deletion, the request's `generated` or `all` scope may remove sources or objects covered by verified backup copies when no other valid shared reference protects them; `session` and `attachments` retain these files. Unbacked, changed, unsafe, shared, or unverifiable files stay in place. Spill and projection caches remain until the last backup is removed and the original session is confirmed absent. Successful log deletion still removes sidebar workspace membership immediately.

## Optional session file cleanup

Single-session and batch-delete dialogs have a fixed **delete session** action plus two independent checkboxes: **upload copies** (`attachments`) and **generated contents** (`generated`). **Every newly opened dialog leaves both unchecked, mapping to `session`**; an in-place upgrade to “Stop and delete” retains the selection. The four HTTP scopes remain unchanged:

| Upload copies | Generated contents | `deletionScope` | Additional cleanup after successful log deletion |
| --- | --- | --- | --- |
| Unchecked | Unchecked | `session` (default) | Retain generated contents and upload copies |
| Checked | Unchecked | `attachments` | Attempt collection of DSH-stored uploaded image and file copies only; retain generated contents and registered objects |
| Unchecked | Checked | `generated` | Attempt safe cleanup of backed-up generated files and registered objects with ownership evidence, removing only empty directories meeting the conditions below; retain upload copies |
| Checked | Checked | `all` | Attempt both categories above |

Upload-copy cleanup never deletes the user's local upload originals; references from other sessions or retained backups continue to protect copies. The automatic final backup normally still protects uploads, so checking a box does not promise immediate reclamation or freed space.

### Review the actual impact before confirming

Single-session and batch deletion load a real **read-only impact preview**, grouped by session, with file sources, full paths, candidates, normal retention, missing files, unknown states, and reasons. It also shows the existing backup count and the “refresh latest backup” policy. A failed backup read leaves the count unknown (`backups: null`), never zero; preview errors and unknown file states are not treated as zero either. Confirmation with additional cleanup is disabled until the selected categories are verified; `session` deletion with both boxes unchecked remains available. Previewing does not back up, stop, or delete anything, and candidates are not a promise of reclamation. The final backup's upload protection remains explicit.

When additional cleanup is selected, the UI includes a `previewToken` with each session's delete request. It freezes the preview's file `source` / `id` membership and never includes files added later. Tokens expire after five minutes. A change or expired token detected when deletion begins returns `409 session-backup/preview-stale` without deleting anything; refresh the preview. A change detected after entering preflight backup or an authorized stop allows session deletion to continue but **skips all additional cleanup**. The response contains `deleted.cleanupSkipped: { code: 'preview-stale', reason }`; corresponding category results have `removed: 0`, `bytes: 0`, `retained: null`, and `failed: []`. This is a normal protective skip, not a cleanup failure or a verified retention count. Existing API requests without a token remain compatible.

Additional cleanup with `previewToken` authorizes **only this frozen selection**. Before deletion, it revokes the session's old pending cleanup intents. Neither execution nor result handling creates or recreates a session-wide generated-content pending task that could include later files in a retry. Upload cleanup does not capture candidates from new log records either; the final backup still references and protects uploads, while confirmed absence is reported as `missing`. Calls without a token retain the original durable-candidate and pending-retry behavior. Ledger or cleanup-intent faults after log deletion are reported in `deleted.warnings` without misreporting the deleted session as a deletion failure.

Results distinguish actual reclaimed counts and bytes, normal retention, confirmed absence (`missing`), and failed checks. Unknown counts and protective skips are explained separately rather than replaced with zero.

### Choose a cleanup scope when deleting a backup

Backup history supports individual selection, **Select all**, **Clear selection**, and **Delete selected**. Different backups of the same session can be selected independently. Before confirmation, the manager reads the selected manifests and shows an upload-copy or generated-content cleanup checkbox only when that category contains archived contents. Both start unchecked (`session`). Backups without these files show a concise backup-only confirmation. Legacy backups missing the relevant manifests show an unknown-state note without that category's cleanup checkbox.

**The backup directory and all of its payloads are always removed with that backup; deleting a backup snapshot does not mean reclaiming files at their original locations.** The scope controls additional original-location cleanup and never deletes a live session:

| `deletionScope` | This request |
| --- | --- |
| `session` (default) | Delete this backup only; retain generated contents and upload copies at their original locations |
| `generated` | Delete the backup and attempt safe cleanup of its generated contents and registered objects; retain upload copies |
| `attachments` | Delete the backup and attempt collection of DSH upload copies referenced by its logs; retain generated contents and registered objects |
| `all` | Delete the backup and attempt cleanup of generated contents, registered objects, and DSH upload copies |

Batch deletion processes backups sequentially, applying only the cleanup categories supported by each manifest. An individual failure does not stop the remaining backups; expandable results include each outcome and operation ID. If any confirmed backup disappears from a refreshed list, the whole confirmation is canceled and selection must be reviewed. Newly discovered backups never join that deletion.

Generated-content cleanup verifies the last recoverable copy before it is removed. A live original session, valid shared references from other sessions or backups, changed files, unsafe paths, or unverifiable state retain original-location files and report the reason. Upload collection also rechecks all session and retained-backup references and use protection. Local upload originals remain untouched. Spill / projection caches are still cleared only after the last backup is gone and the original session is confirmed absent.

Both session-delete and backup-delete scopes are independent of global cleanup settings. Open **Backups** in the sidebar footer and switch between **Backup history / File details** in one window. **Cleanup settings** keeps its separate entry and existing interface. Each opening of Backups starts with backup history. File details keeps its existing session-wide inventory and is not limited to one backup. Running operations and settings saves block switching and closing. Switching views invalidates the previous file-removal confirmation, requiring a fresh preview. Cleanup settings retains the two existing independent settings and their explanations. **Both default to off** and control later pending retries only, never the scope of a session or backup deletion:

- `cleanupOnDelete`: control later pending retries for generated sources and registered temporary objects; content, reference, and safety checks still apply.
- `cleanupAttachmentsOnDelete`: control later pending upload-copy retries; no session or retained backup may still reference the copies.

Each setting is saved separately. Enabling later generated-content cleanup never enables later upload collection automatically. An unavailable or rejected configuration save is reported. No new global cleanup setting is introduced.

### Operation history and backup verification

Switch the **Backups** window to **Operation history** to review backup, restore, session-delete, and backup-delete operations and their stages. The client creates an operation ID for each mutation; the Host stores the original authorization and stage receipts locally. A network interruption or process exit never replays work automatically. **Check status** performs a read-only comparison against current files and the receipt. A limited retry is offered only for remaining steps that are still safe to complete independently, such as derived-cache cleanup, workspace reattachment, or recovery of a previous backup. Deleting files again requires a fresh confirmation and a new operation.

**Verify backup** is an optional check for one backup; manual verification is not required before deletion. It checks the session-log fingerprints and the SHA-256, size, and manifests for generated files, registered objects, and upload contents. Legacy backups without physical-file manifests are marked “limited” and are not treated as fully healthy. Restore still consumes the backup by default; check **Keep this backup after restoring** to retain that recovery point.

### Files by session and open choices

Expand a session under **Files by session** to inspect registered generated copies, queued upload copies, and explicitly delivered generated sources or their backup copies: name, type, size, full Host path, and observed protection status. `DeliveredFileStore` extracts paths only from explicit, top-level `deliverables/presented` records through public live-session persistence readers and retained backup logs. **It does not scan the whole workspace or collect arbitrary shell outputs.**

`.generated-files` accepts generated regular files evidenced by explicit delivery records or an exactly matched successful native `write` call and its `create` result. Files must be inside that session's `cwd`, outside `$DSH_HOME`, and pass safe-path checks. Upload inputs and the user's uploaded originals are excluded. Missing, ineligible, external, or unverifiable entries are skipped with retention notices and reasons. Registered `sessionArtifacts` objects enter `.artifact-files` through their ownership ledgers. Copying verifies SHA-256, size, and stable file identity before and after the copy; appearing in the inventory does not establish that contents have been backed up.

Directory ownership additionally requires the observer to see the parent directory missing before that same successful native write, record its identity after creation, and verify that identity later. Pre-existing directories are not treated as session-owned. Ownership is never inferred from shell output, and the workspace is never scanned wholesale. Cleanup uses only `rmdir` on owned directories that are still empty; mixed, nonempty, replaced, or unverifiable directories remain. Directory cleanup is never recursive.

- A source with status `backed-up` can be selected for deletion after a second confirmation when current reference and safety checks pass. Automatic cleanup need not be enabled.
- `backup-only` means the source was cleaned and only the backup copy remains. This row is read-only: restoring its backup recovers the contents, and removing that backup releases the copy.
- Changed, unsafe, external, and unbacked rows are read-only. Legacy backups without physical-file contents cannot authorize source cleanup either.

Viewing the inventory does not require enabling cleanup and does not register workspace files, historical orphans, or unrelated caches. Upload names not stored in the ledger are explicitly marked unknown. Named aliases show all paths but count logical size once; shared objects may appear in several sessions. Current or recorded sizes do not represent reclaimable space.

Click a path to choose file-manager reveal, opening with the default application, or copying its full path. Native actions run on the DSH Host, not necessarily the browser device; copying remains available without a native desktop. Opening rechecks membership, path, and availability for that source; backup copying, cleanup, and restoration perform their own content and identity checks. Missing or unsafe files allow path copying only. Viewing or opening a file does not authorize deletion.

### Multi-select deletion and second confirmation

Manual file removal belongs to **File details**. Tick individual eligible files or all eligible files in a session, then choose **Delete selected**; deleting all also includes unexpanded sessions. Eligible `backed-up` sources can participate; `backup-only` and other read-only rows are excluded. The first action only prepares a confirmation list. Review its scope, count, and filenames, acknowledge the warning, and explicitly confirm deletion. Cancelling deletes nothing. A preview expires after five minutes, can execute once, and excludes files added afterward. A session-delete dialog's scope separately authorizes the corresponding file cleanup for that deletion.

Manual removal is independent of automatic cleanup settings and does not delete sessions or backups. Execution rechecks backup contents, file identity, size, SHA-256, paths, and valid shared references from other sessions or backups. Upload copies retain their existing reference and use protections. Modified or replaced files, links, unsafe permissions, and unknown backup or reference state cause retention; actual removals, retention, and failures are reported separately. Deleting all does not extend to unbacked workspace files or uploaded originals and does not release copies inside backups.

### Registered temporary files

Producers can allocate and register files through `ctx.get('sessionArtifacts').save(sessionId, filename, bytes)`. Objects live under `$DSH_HOME/session-artifacts/objects/<sessionId>/`, with separate ownership ledgers in `session-artifacts/registry/`. The API accepts content bytes, never an existing file path. Unregistered files do not become registered objects automatically; generated sources meeting the evidence and safety conditions above use the separate `.generated-files` backup flow.

Version 4 backups, as well as existing version 3 backups, copy verified registered-object contents into `.artifact-files` and restore objects and ownership under their original ids. Once log deletion is confirmed, a `generated` or `all` request attempts to remove original objects covered by verified copies when no other valid shared reference protects them. With `previewToken`, it handles only the frozen selection and creates no later session-wide pending cleanup task; without a token, it still records cleanup intent after the final backup succeeds. The `session` and `attachments` scopes retain originals regardless of global settings. Manual removal still requires the file-details preview and second confirmation, without requiring session deletion. Missing object payloads in retained backups, corrupt manifests, changed contents, or unknown references retain the originals; a log-only backup cannot authorize their deletion.

Failed records from deletion without a token survive restarts, with later pending retries controlled by the existing settings. Token-authorized cleanup does not become a later session-wide retry. Individual corrupt ledgers remain intact and are reported without blocking healthy inventories. Restoring a session cancels its temporary-file pending marker; a reset failure completes restoration and displays `cleanupWarning`. A subsequent list-refresh failure also preserves the successful restore result. Only one Host process may write the registry. Upload copies follow the session- or backup-delete scope and their later pending-retry setting; removing the owning backup releases its embedded copies, while spill and projection caches still remain under last-backup protection.

### Uploaded image and file copies

Uploaded copies are independent of the user's originals. Version 4 copies canonical bytes of log-referenced local public uploads into `.attachment-files`, recording size, SHA-256, and the filename aliases required for generic files. It does not read or archive the user's local upload originals. Restore revalidates payloads and recreates missing content objects and filename aliases. Identical targets may be reused; conflicting contents or unsafe targets refuse restoration and preserve the backup. Failure rolls back files created by this attempt, leaving existing objects untouched; unsafe rollback conditions retain the affected new files and report the reason.

Session deletion without a token and backup deletion retain the existing upload-candidate capture from their logs, with inventories in `$DSH_HOME/attachment-cleanup/registry/`. Token-authorized session deletion does not add candidates from new log records; it reports frozen upload entries as protected by the final backup or confirmed missing. There is no historical orphan sweep. Reference scans cover all physical log generations (including zstd), history, forks, pre-compaction records, and all retained backups. Incomplete reads or changing references retain candidates and report the reason.

**Even with `attachments` or `all`, deleting a session normally retains its uploads**, because its automatic final backup still references them. Only a backup-delete request's `attachments` or `all` scope authorizes attempted collection of its upload copies; global settings do not decide that operation. `cleanupAttachmentsOnDelete` controls later pending retries only. Full safety checks still apply after the last reference is gone; other sessions and restored sessions continue to protect their uploads. Generic file objects and their internal named hard links are verified and reclaimed together. Changed contents, replaced files, symlinks, or extra hard links cause retention. Upload collection does not remove user originals, workspace files, derived request-image caches, or temporary upload files; eligible generated sources are handled separately under the request scope, later retry settings, or manual confirmation described above. The UI reports reclaimed counts and bytes separately from retention, deferral, confirmed absence, and failures. Candidates captured by session deletion without a token or backup deletion survive restarts and can be retried; a token's one-time authorization does not become broader later collection.

Safe collection requires a single standard Web Host and matching local attachment and session stores. The attachment observer is installed as soon as the local attachment service becomes available; if the plugin is hot-enabled after the Web listener starts, candidates remain protected until that backend is replaced. Uploads admitted, read, or resolved to host paths during the current backend lifetime remain protected until that backend exits, preventing collection of uploads not yet committed to a session. SDK/ACP, custom startup writers, and shared storage with multiple Hosts are unsupported; do not select upload collection or enable its later collection setting in those deployments.

Cleanup failures and late observer activation are written to the Host logger with the `session-backup:` prefix. Normal retention due to remaining references appears in the UI only. The plugin does not create a separate cleanup log file.

See the [changelog](./CHANGELOG.md) for plugin releases. Screenshot producer integration and DSH core per-version release notes still require the core source project and are not supplied by this plugin.

## Quick start

1. Install (see [Install](#install) below), then restart `dsh web` once.
2. **Back up**: a session's "…" menu → **Back up now**; tick several → **备份 (Back up selected)** in the sidebar footer.
3. **Delete**: **彻底删除… (Delete session…)**; tick several → **删除选中 (Delete selected)**. Review the read-only impact preview and optionally check upload copies and generated contents. Both are unchecked by default, deleting only the session. Additional-cleanup confirmation requires verified selected categories; session-only deletion remains available. A running session upgrades the dialog in place to “Stop and delete” while retaining the selection.
4. **View / restore**: sidebar footer → **备份 (Backups)** → **恢复 (Restore)**. Archived generated files, registered objects, and upload contents are restored with the session, which appears pinned at the front of its group. The sidebar refreshes itself — no manual reload.
5. **Delete a backup**: choose Delete in the backup manager, review the warning, and optionally check upload copies and generated contents. The default deletes the backup only; all embedded copies are removed with it, while original-location reclamation requires separate safety checks.

## Where backups live

```
$DSH_HOME/backups/sessions/<sessionId>/<timestamp>-<title>/
├── session.v4.jsonl.zstd        # files from the session's own directory, copied verbatim
├── …
├── .generated-files/            # content copies of eligible generated files
├── .artifact-files/             # content copies of registered sessionArtifacts objects
├── .attachment-files/           # log-referenced local public uploads and filename aliases
└── backup.json                  # version: 4; session details, log and three file-payload manifests
```

The directory name is the local timestamp (`20261017-184533`) followed by the session's **current title**, sanitized for the filesystem (`/ \ : * ? " < > |` and control characters become spaces, capped at 48 characters, `untitled` when nothing usable remains). Two backups inside the same second get `-1`, `-2` … suffixes. `session.lock` and `.DS_Store` never enter a backup. Neither `backup.json` nor the three payload directories are copied back as session logs.

Version 4 contains the session directory and successfully captured generated-source, registered-object, and local public upload contents. `backup.json` must include all three manifests, `generatedFiles`, `artifactFiles`, and `attachmentFiles` (their inventories may be empty). A missing required manifest is rejected rather than treated as a legacy backup without payloads. Manifests record corresponding paths, size, and SHA-256, and copying checks stable file identity. Missing or ineligible generated sources are skipped with retention reasons. Missing, corrupt, or unverifiable log-referenced upload copies fail the new backup, preserving the session and existing backups. Removing a backup releases all embedded copies; original-location cleanup separately follows the selected scope and pre-removal payload verification. Restore writes generated sources to their original paths, restores registered objects under their original ids, and recreates missing upload content objects and filename aliases. It verifies payloads and targets first: identical contents may be reused; conflicting contents or unsafe targets refuse restore without overwriting or consuming the backup. Failure rolls back items created by that attempt; unsafe rollback conditions retain affected items and report the reason.

Within that manifest, `generatedFiles` payload v2 keeps file `entries` and adds evidenced directory ownership in `directories`, while remaining compatible with v1 payloads. A restore receipt sidecar preserves verifiable file and directory ownership for a later backup after restoration; it does not grant ownership of pre-existing directories.

Existing version 3 backups still restore their `generatedFiles` / `artifactFiles` contents. Their uploads have log references only and retain the old restore semantics requiring the local upload store; historical upload bytes are not added retroactively. Earlier backups without file payloads still restore logs but cannot recover files never backed up or authorize cleanup of their originals. Spill / projection caches remain in their existing local stores without a format change. Backups capture only eligible files, do not scan the whole workspace, and are not standalone migration archives containing arbitrary workspace files, the entire upload store, or all caches.

## How the delete engine works

The whole deletion path lives inside this plugin and goes through no kernel method — upstream rc.2 has no `ctx.remote.session.deleteSession`, and this plugin does not depend on it:

1. **Menu row** — registered on the official `sidebar.workspaces.session.menu.item` slot with a **double registration** so exactly one delete row ever renders on any kernel: `id: 'delete'` at `priority: -1` registers a component that renders `null`, shadowing the local alpha.3 kernel's built-in row regardless of registration order; `id: 'session-delete'`, `order: 460` registers this plugin's real row (right after 归档 / Archive). Upstream rc.2 has no kernel row, so the shadow is inert and the menu order matches alpha.3 exactly.
2. **Confirm dialog** — injected into `shell.overlay`, with a fixed delete-session action and independent upload-copy and generated-content checkboxes for both single and batch deletion. Both start unchecked, mapping to `session`; the other combinations still map to `attachments`, `generated`, and `all`. A real read-only preview shows impact and unknown states. Additional-cleanup confirmation requires verified selected categories, while `session` remains available; additional-cleanup requests carry a `previewToken` freezing the selection. Backup precedes cleanup under the request scope and token constraints. Other workspace files and uploaded user originals remain, and derived caches retain last-backup protection.
3. **Activity gate (409 upgrade)** — the host asks the `workspace/session-activity` waterfall (the same providers the kernel's archive gate uses). When work is active it answers `409 workspace/session-active` carrying the activity list — the client upgrades **the same dialog in place** to “停止并彻底删除此会话？ (Stop and delete this session?)” with the activity list and a “停止并删除 (Stop and delete)” button, matching the kernel's busy-upgrade behaviour byte for byte.
4. **Preflight and stop** — read persistence and inspect the directory first; storage errors refuse deletion. Save a preflight backup before invoking `workspace/session-stop` for `stopActivity: true`. That event stops agent/jobs/subagent work and the Host schedule provider also removes active reminders. Quiesce and detach the live entry, then wait for activity to settle. Idle deletion does not invoke the stop event. Stopping cannot be rolled back: if the final backup fails afterward, the log and existing backup remain, but stopped activity and removed reminders are not restored.
5. **Cascade** — acquire the exclusive write lease → save the final backup including closing events and eligible physical-file contents → handle cleanup intent under the token's one-time authorization or the compatible no-token rules → purge schedule rows (failure aborts) → remove and verify the log → remove sidebar workspace membership → apply the request scope, safety, and reference checks to source/object cleanup and retain or clear spill / projection caches → emit `api-session/removed`. Keep the lease across filesystem deletion; release it before a native `remove()` that owns its own lease. The `generated` and `all` scopes may reclaim sources or objects covered by verified copies when no other valid shared reference protects them; `session` and `attachments` retain them regardless of global settings. Unbacked, changed, unsafe, or unverifiable files stay in place. Spill / projection caches are cleared only after the last backup is removed and the original session is absent. Only `attachments` and `all` authorize upload-copy handling; only the no-token path captures candidates from logs, with references from all sessions and backups still checked. Post-deletion cleanup, ledger, or intent-update faults are explicitly returned in `deleted.warnings` without misreporting a completed log deletion as a failure. Files outside the backup scope and uploaded user originals remain untouched.
6. **Backup first** — preflight and final backups share the existing path and compare both log contents and physical-file inventories. Changed sources refresh their copies; unchanged contents are reused. Copying checks SHA-256, size, and stable identity, and failures never publish an incomplete replacement. Symlinks in source entries, restore targets, and store directories are refused so they cannot redirect copying or manifest writes.

Concurrent requests for the same session share an outcome only when both `deletionScope` and `stopActivity` match. Conflicting concurrent options return 409 rather than adopting the first request's scope. Repeated deletion without a token follows the current request scope and attempts the corresponding cleanup after the same content, reference, and safety checks. A narrower no-token request after a failed deletion clears stale pending intents for categories no longer authorized; clearing intent does not delete file contents. Spill / projection caches retain last-backup protection, and unknown state retains related files.

When no schedule service is configured, this optional cleanup step is skipped. A configured service preferentially uses `catalog` and `edit`, matches the session only through each task's current target, guards concurrent changes with `expectedUpdatedAt`, and verifies deletion receipts and an empty post-purge result. Native `deleteSessionTasks` and the legacy `list`/`delete` pair remain supported; legacy `list` also provides post-purge verification. Incompatible APIs, invalid query results, version conflicts, purge failures, or failed verification abort log deletion. A native `deleteSessionTasks` without a query API is trusted to honor its successful-return cleanup contract.

Semantics of a failed backup:

| failure | result |
| --- | --- |
| backup route answers a real error (disk full, conflict, …) | delete **refused**, error dialog shown |
| post-deletion cleanup, ledger, or intent update fails | deletion succeeds with explicit `deleted.warnings`; content copies remain in the backup and derived caches retain last-backup protection. Token cleanup does not become a later session-wide retry; other later operations still recheck files and references |
| session has no directory left to back up | nothing to copy; a missing Session still returns 404 as before |
| activity gate refusal (session is running) | 409 upgrades to the “Stop and delete” dialog for a second confirmation |
| schedule APIs are incompatible, purge fails, or an available query API returns invalid results / finds surviving tasks | log deletion aborts (`gateway/internal`) so a timer cannot resurrect the log; an unconfigured schedule service is not a failure |

## HTTP routes

All nineteen route paths are registered on the Host connection below `/api`, addressed document-relative by the browser (`.slice(1)`), and answer JSON:

| method | path | body | answers |
| --- | --- | --- | --- |
| `GET` | `/api/session.backup.list` | — | `{ backups: [...] }` newest first; entries include `version` and `payloads: { generated, artifacts, attachments }`, describing declared recovery capability only; content integrity is verified during restore |
| `POST` | `/api/session.backup.create` | `{ sessionId, beforeDelete? }` | `{ backup }` with `path`, `title`, `dirName`, `bytes`, `consistent`, `reused` (identical contents), `updated` (existing directory refreshed); refreshing the latest backup is the default, with explicit `beforeDelete: false` preserving an independent historical snapshot |
| `POST` | `/api/session.backup.delete-preview` | `{ sessionIds: [...] }`, containing 1–100 session ids | `{ preview: { groups: [{ sessionId, title, files, errors, backups, token, expiresAt, backupPolicy: 'refresh-latest' }], errors: [] } }`; a real read-only impact preview; failed backup reads return `backups: null`, never a zero count. Each group token expires after five minutes |
| `POST` | `/api/session.backup.delete` | `{ sessionId, stopActivity?, deletionScope?, previewToken? }`; `deletionScope` is `session` (default when omitted), `generated`, `attachments`, or `all`; calls without a token remain compatible | `{ deleted }`, including the applied `deleted.deletionScope` and optionally `deleted.cleanup` / `deleted.attachments` for selected categories. A token freezes the preview's `source` / `id` membership. Initial changes or expiry return 409 `session-backup/preview-stale` without deletion. Changes after entering preflight backup or an authorized stop allow session deletion but return `deleted.cleanupSkipped: { code: 'preview-stale', reason }` and skip all additional cleanup, with `removed: 0, bytes: 0, retained: null, failed: []` for corresponding categories; this is not a cleanup failure. Invalid scope returns 400, active refusal returns 409 + `details.activity`, conflicting concurrent options return 409 `session-backup/conflict`, an unknown id returns 404, and failed schedule purge returns 500 `gateway/internal` |
| `POST` | `/api/session.backup.restore` | `{ path }` | `{ restored }` with `restored` / `existing` counts under `generatedFiles`, `artifactFiles`, and `attachmentFiles`; `attachmentFiles.legacy` marks a legacy backup without upload payloads. Also returns `attached`, `placement`, `workspaceId` / `reason`, `backupConsumed`, and `pinned`. An existing session returns 409; conflicting or unsafe targets refuse restore, roll back items created by the attempt, and preserve the backup |
| `POST` | `/api/session.backup.remove` | `{ path, deletionScope? }`; accepts `session` (default when omitted), `generated`, `attachments`, or `all` | `{ removed }`, including the applied `removed.deletionScope`. All embedded payloads are removed with the backup; selected original-location cleanup may return `removed.cleanup` / `removed.attachments`. Expected protection from a live session or another backup returns `removed.cleanupSkipped` (`code: session-exists` with `source: persistence / memory / directory`, or `code: retained-backup`), which does not establish that residual files exist. Category results report actual inventory retention/failures; failed checks or operations still produce warnings. Derived caches are cleared only after the last backup is gone and the original session is absent; invalid scope returns 400 |
| `GET` / `POST` | `/api/session.backup.cleanup-settings` | none for GET; `{ cleanupOnDelete?: boolean, cleanupAttachmentsOnDelete?: boolean }`, at least one, to save | `{ settings: { cleanupOnDelete, cleanupAttachmentsOnDelete, editable, pending, attachmentPending, pendingErrors?, attachmentPendingErrors? } }`; reports corrupt inventories separately; 409 when configuration cannot be saved |
| `POST` | `/api/session.backup.cleanup-retry` | `{}` | `{ results, settings }`; retries enabled categories only; 409 when both are off. Generated sources and registered objects require verified session absence, verified backup contents, and reference protection checks; uploads require a full reference check |
| `GET` | `/api/session.backup.cleanup-inventory` | — | `{ groups, errors, desktop }`; groups registered objects, upload copies, delivered sources, and backup status by session; protected rows such as `backup-only` are read-only |
| `POST` | `/api/session.backup.cleanup-files` | `{ sessionId }` | `{ sessionId, files, errors }`; sources are `artifacts`, `attachments`, and `delivered`; selection depends on backup, safety, and reference status |
| `POST` | `/api/session.backup.cleanup-file-action` | `{ sessionId, source, id, path, action }`; `action` is `reveal` or `open` | Rechecks file membership and availability, then reveals the file in its file manager or opens it with the default application and returns the Host native-action result; supports delivered sources and available backup copies; opening does not authorize deletion. Application-list queries and explicit application parameters are rejected |
| `POST` | `/api/session.backup.cleanup-remove-preview` | `{ scope: "selected", items: [{ sessionId, source, id }] }` or `{ scope: "all" }` | `{ plan }`; a five-minute, one-use deletion preview accepting eligible registered objects, upload copies, and backed-up delivered sources, excluding `backup-only` and other read-only rows |
| `POST` | `/api/session.backup.cleanup-remove` | `{ token, confirmed: true }` | `{ result }`; executes the frozen selection with fresh protection checks and reports removal, retention, and failures separately |
| `GET` | `/api/session.backup.operations` | — | `{ operations, errors }`; lists readable local operation receipts and separately reports damaged or unreadable records |
| `POST` | `/api/session.backup.operation-check` | `{ operationId }` | `{ operation, assessment }`; checks current state without automatically resuming file deletion |
| `POST` | `/api/session.backup.operation-retry` | `{ operationId }` | `{ operation, assessment }`; runs only remaining steps the receipt confirms are safe to complete independently |
| `POST` | `/api/session.backup.contents` | `{ path }` | `{ contents }`; reads physical-file entries from one backup manifest without modifying files. `counts` includes all manifest records; `includedCounts` counts actually archived files, excluding skipped entries and counting before the display cap |
| `POST` | `/api/session.backup.verify` | `{ path }` | `{ verification }`; checks log fingerprints and all applicable physical payloads, returning `healthy`, `limited`, or `invalid` with per-part results |
| `POST` | `/api/session.backup.health` | `{}` | `{ health }`; performs a read-only scan of the whole backup library, reporting root status, summary, per-backup verification, and findings. Status is `empty`, `healthy`, `limited`, `invalid`, or `unavailable`; it never repairs, moves, or deletes files. A full scan may take time |

`sessionId` must match a plain id pattern, and backup routes validate their supplied paths inside the backup root. Opening a file accepts only a source, id, and exact path recorded in that session's inventory. File removal accepts only verified listed objects or backed-up sources, never arbitrary local paths or copies inside backups. The title comes from the `sessionQuery` service (`readTitle`), falling back to `untitled` when it cannot be read. Before copying a live session the host flushes its in-memory log through the `sessions` service — the same barrier `dsh-session-log-export` uses — and each file's size is re-verified after the copy, so a log still being appended is re-copied and finally source and copy are compared using SHA-256. A changing source, flush failure, or copy failure rejects the request, preserves the old backup, and never publishes a partial copy.

The `create`, `delete`, `restore`, and `remove` mutation routes accept an optional `operationId` and return it; the Host generates one when omitted. `restore` also accepts `keepBackup?: boolean`, defaulting to `false` so successful restore consumes the backup.

`readTitle` answers with either a bare string or the title provider's snapshot record (`{ title, source, eventSeq, … }`), depending on which query service the profile has; both are unwrapped, so backups are named after the title the Sidebar shows rather than a generic `untitled`.

## Restore also puts the session back in the Sidebar

Copying the directory back is only half of a restore. Deleting a session does two things — it removes the directory *and* drops the id from its Workspace record — and the Sidebar lists Workspace membership, not the raw directory tree.

So `restore` finishes by re-attaching the id through the harness's own API, `workspace.attachSession(sessionId)`. That call re-reads the restored session's header from persistence and refuses unless its `cwd` resolves to that Workspace's path, so the restore cannot attach a session to the wrong project.

**A successful restore consumes its backup** (restore = take back; the response reports `backupConsumed: true`). Version 4 first verifies all three file-payload manifests and copies, restores generated sources to their original paths and registered objects under their original ids, and recreates missing canonical upload objects and required filename aliases. Identical contents may be reused; conflicting or unsafe targets refuse restoration. Failure rolls back items created by that attempt and leaves existing files untouched; changed safety conditions preventing rollback are reported. An existing session (409), a content conflict, or any other refused restore does not consume the backup. Version 3 retains generated/artifact restoration but handles uploads using its original reference-only semantics, without adding historical payloads. Earlier backups without file payloads still restore logs but cannot restore or authorize cleanup of unbacked originals. Pruning after success remains best-effort: a failed prune never fails a restore that already succeeded, and `backupConsumed: false` reports it honestly.

After a successful restore the client **refreshes the sidebar list immediately** (no manual reload) and **pins the session to the front of its group** — workspace groups and the native “Ungrouped” bucket alike, because the registry pin is global and its frame reaches the browser live. Pinning is best-effort: a refusal (e.g. an archived session) never fails a successful restore and is reported as `pinned: false`.

A session with no matching Workspace does not disappear: rc.2's Sidebar has a native “Ungrouped” bucket, and sessions that belong to no Workspace are listed there (deleting a Workspace behaves the same way — its sessions move to Ungrouped). `placement` says where this restore landed:

| `restored.placement` | meaning |
| --- | --- |
| `workspace` | re-attached; `workspaceId` names the Workspace and the session returns to its group pinned to the front (the sidebar refreshes itself — no manual reload) |
| `ungrouped` | files restored; the session is listed under “Ungrouped” — no Workspace matches the log's `cwd` (e.g. its Workspace was deleted), or this profile has no `workspaceRegistry` |
| `unknown` | rare: the restored header is unreadable, or `attachSession` refused — the files are back and `reason` says why |

A failed attachment never fails the request: the bytes are already back.

## Two faces: `index.js` and `client.js`

The Harness loads this package twice, from two different module systems:

| face | file | consumed by |
| --- | --- | --- |
| host (Node) | `index.js` | `dsh` importing `exports["."]` |
| browser | `client.js` | the web host, via `exports["./client"]` |

The web host concatenates every `dsh.client.platform: "web"` package's client file into a **classic script** batch served from `/plugins/...`, so `client.js` must register itself with `window.__ModuleLoader__.load({ id, factory })`. Handing it raw ESM makes the whole batch fail with `SyntaxError: Unexpected token 'export'` and the boot screen reports `import failed (see console for the import error)`.

`client.js` is generated from `src/client.mjs` — never edit it directly:

```sh
node scripts/build-client.mjs   # regenerate client.js after editing src/client.mjs
```

The build rewrites each ESM import into a `require()` of the same specifier (`react` and `@deepseek-ai/dsh-client-ui-primitives` are seed words), strips `export` while recording the exported names, and fails loudly on Node built-ins, `export default`, or any form it cannot carry.

## Tests

```sh
npm test
```

Plain-Node suites running against system temp directories — **no harness, no real session, no network**:

| suite | covers |
| --- | --- |
| `test/delete-routes.mjs` | the delete engine on both seam shapes (alpha.3 / rc.2), activity refusal and stop upgrade, write lease, idempotency |
| `test/restore-route.mjs` | restore = take back (consumes the backup), workspace re-attach, pin and pin-refused |
| `test/reuse-backup.mjs` | content-fingerprint reuse: unchanged content is never written twice |
| `test/backup-delete-regression.mjs` | “back up then delete” leaves exactly one copy: changed content, concurrency, stop-time closing events, failed backup aborts the delete |
| `test/client-delete-flow.mjs` | real browser-side `createActions` request sequences: one delete call, sidebar refresh after restore, all four two-checkbox mappings, preview requests and error/retry state, and token forwarding for single/batch deletion |
| `test/artifacts.mjs` | durable ownership, retention of modified files and links, concurrent saves and cleanup across instances |
| `test/cleanup-routes.mjs` | default-off policy, backup before cleanup, failed cleanup retries, restore protection, configuration saves |
| `test/attachments.mjs` | upload references, compressed logs, object and alias families, fail-closed scans, use observer, durable candidates |
| `test/attachment-routes.mjs` | independent settings, final-backup reference retention, last-backup collection, restore and retry protection |
| `test/client-cleanup-flow.mjs` | independent settings saves, failure states, upload statistics, the unified backup-manager entry, view switching and busy guards; single/batch impact previews, unverified categories blocking additional cleanup while allowing session-only deletion, manifest-based cleanup options, backup multiselect and partial-failure handling, frozen deletion targets, stale-response protection, and visible results after deleting the last backup |
| `test/cleanup-concurrency.mjs` | log state rechecked after a queued restore, successful restoration despite a corrupt cleanup marker |
| `test/deletion-scopes.mjs` | four per-request scopes, defaults and validation, settings independence, concurrent options, and stale-intent clearing for narrower scopes |
| `test/deletion-preview.mjs` | real read-only previews, unknown backups, frozen source/id membership, five-minute expiry and initial-change 409, and changes after preflight/authorized stop continuing session deletion while protectively skipping additional cleanup |
| `test/generated-observer.mjs` | native write/create evidence for new files and missing parent directories, excluding pre-existing directories, failures, and overlapping ownership |
| `test/generated-files.mjs` | generated-file and directory capture, verification, restoration, conservative cleanup, payload compatibility, and ownership receipts |
| `test/generated-lifecycle.mjs` | deletion, physical-file restoration, rebackup, shared references, and uploaded-original protection |
| `test/backup-library-health.mjs` | read-only whole-library scans for empty/unavailable roots, healthy/legacy/corrupt backups, unsafe entries, and staged items |

## Install

From npm:

```sh
dsh plugin --profile <your-profile> add dsh-session-backup
```

> ⚠️ The npm publish may lag behind this repository. Install from GitHub or a local checkout to get the latest behavior.

From GitHub (pin a tag or commit for a reproducible install):

```sh
dsh plugin --profile <your-profile> add github:overspread/dsh-session-backup
```

From a local checkout:

```sh
dsh plugin --profile <your-profile> add /path/to/session-backup
dsh --profile <your-profile> --dump-config   # expect a "# == dsh-session-backup" layer
```

Then restart the `dsh web` server — the host caches each package's resolved client-bundle path in memory, so an added, removed, or re-pointed `exports["./client"]` only takes effect on a fresh boot.

## Survives harness upgrades

The plugin lives in your profile (`~/.dsh/profiles/<name>`), not inside the installed harness, so upgrading `dsh` does not remove it. Uninstall with `dsh plugin --profile <name> remove dsh-session-backup`.

## Distribution

Releasing a new version:

```sh
node scripts/build-client.mjs
npm version patch
npm publish                # needs an npm login; the tarball ships client.js as built
git push --follow-tags
```

The package has no runtime dependencies; run the build before packing so the tarball ships a `client.js` matching the current `src/client.mjs`. The `files` list in `package.json` keeps `node_modules` and `src/` out of the tarball.

## License

[MIT](./LICENSE) © overspread.

This is a personal, community plugin. It is not developed, endorsed, or supported by DeepSeek, and it is not part of the DeepSeek Harness distribution. Backups and cleanup ledgers live in your `$DSH_HOME`. Eligible delivered sources live inside the session `cwd` and outside `$DSH_HOME`. The plugin copies their contents, safely removes sources under the session- or backup-delete scope, later pending-retry settings, or a separate two-step confirmation, and writes them back to their original paths on restore. Uploaded user originals are never deleted; external, unbacked, changed, and unsafe files remain. Review the source before installing.

## Automated npm releases

Releases run in GitHub Actions; no local `npm publish` or OTP is needed. Tag to release:

```sh
# bump `version` in package.json first, then tag the same version
git tag v0.4.4
git push origin v0.4.4
```

`.github/workflows/publish.yml` verifies the tag matches `package.json`, runs `npm ci`, builds `client.js` and fails when the committed bundle is stale, runs the tests, publishes with `npm publish --provenance`, then triggers an npmmirror sync.

Configure a **Trusted Publisher** once on the package's npmjs.com settings page: repository `overspread/dsh-session-backup`, workflow filename `publish.yml`. CI then publishes through a short-lived OIDC credential — no long-lived npm token, no local 2FA.

A manual `npm publish` still works; it asks for the one-time password.
