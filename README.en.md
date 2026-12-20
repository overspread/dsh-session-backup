# dsh-session-backup

English | [中文](./README.md) · [Changelog](./CHANGELOG.md)

Backs up every session **before** the DeepSeek Harness Web GUI permanently deletes it, adds multi-select batch delete/backup to the session list, and restores a backup in one click — all as a user plugin, without touching any installed harness file.

**Permanent deletion itself is also provided by this plugin** (the row-menu delete entry, the confirm dialog, and the cascade engine all live inside the plugin), so upgrading the harness can never take deletion away: upstream ≥ 0.2.1-alpha.5 has no kernel delete at all, and on the local alpha.3 build the kernel's delete row is shadowed — every version renders exactly this plugin's row.

## What you get

| feature | where you see it |
| --- | --- |
| automatic backup on delete | nothing to do — confirming **Delete session…** silently saves the latest backup first; the log is removed only after that save succeeds |
| multi-select + batch backup/delete | **多选 (Select)** in the sidebar footer, a checkbox on each row, and a **选择/加入选择** row in each session's "…" menu |
| backup manager with multiselect and one-click restore | **备份 (Backups)** in the sidebar footer. Select individual backups or select all for batch deletion, or optionally verify one backup. Successful restoration automatically removes its backup; failed restoration preserves it. The session appears pinned at the front of its group; a session whose Workspace no longer exists appears under “Ungrouped” |

Blank placeholder rows (the provisional 新建会话 / New session row) and archived rows carry no checkbox: the harness renders neither a status slot nor its own actions for them, so they cannot be selected. They hold no conversation to preserve, and the next 新建会话 adopts the blank one.

## What the backup guarantees

- **Back up before deleting** — single and batch deletion attempt a preflight backup, then verify and save the **final backup** after stopping work and acquiring the write lease. Preflight path and I/O errors do not stop activity, purge reminders, or remove workspace membership. Only a consistency failure caused by a changing source may proceed with an explicitly authorized stop, followed by a strict final backup. A final-backup failure preserves the existing backup and live log. Residual-only cleanup requires both persistence and directory checks to confirm that the log is absent.
- **One copy per content** — reuse compares both the session-log fingerprint (per-file `relative path:sha256`) and the physical-file inventory. Unchanged logs, inventory, and file contents **reuse** the existing backup (`reused: true`) without another directory. Changes to generated sources, registered copies, or upload inventories and contents **refresh the latest backup at the same path** (`updated: true`), even when the log is unchanged, so “back up manually, then delete” also captures file updates. The replacement is fully written and verified before replacing the old copy; failures preserve the old backup and abort deletion. Repeated backup requests refresh the same way, and existing historical backups are never pruned in bulk.
- **Concurrency-safe** — backup / restore / remove-backup requests for one session run serialized, so clicking a manual backup and a delete together never writes two copies.
- **Damaged history stays intact** — historical metadata, log, or payload damage excludes that directory from reuse or replacement. A healthy source can create a separate snapshot and returns `backup.warnings`. If missing source contents depend on history that cannot be safely recovered, the new backup still refuses to discard the only declaration of those contents.
- **File contents are recoverable; cleanup requires separate confirmation** — version 4 backups include eligible generated sources, registered `sessionArtifacts` copies, and local public upload contents referenced by the logs. Restore brings these archived files back along with the logs. Session deletion always retains generated contents, registered objects, and upload copies at their original locations. To clean files, choose a scope when removing backups in the backup manager or use the second confirmation in associated-file management. Unbacked, changed, unsafe, shared, or unverifiable files stay in place. Spill and projection caches remain until the last backup is removed and the original session is confirmed absent. Successful log deletion still removes sidebar workspace membership immediately.

## Session deletion and file cleanup

Single-session and batch deletion always **back up automatically, then delete only the session**. Their confirmation dialogs offer no upload-copy or generated-content cleanup options. Active sessions still require explicit “Stop and delete” confirmation. A final-backup failure preserves both the session log and the existing backup.

The Host fixes the effective session-delete scope to `session`. Legacy clients may send a valid `deletionScope: generated / attachments / all` or a `previewToken`, but neither authorizes file cleanup. The response returns `deleted.deletionScope: 'session'` without `deleted.cleanup` or `deleted.attachments`. Session deletion no longer uses a file-impact preview route or a dedicated cleanup token.

File cleanup has two explicit authorization points: select the relevant scope when removing one or several backups in **Backups**, or select files, review their preview, and confirm again in **Associated file management**. Upload-copy cleanup never deletes local upload originals. Once an independent backup's contents, sizes, hashes, and log-reference coverage have been verified, its original storage objects and filename aliases may be reclaimed while the backup remains recoverable. Other session references, legacy backups without payloads, unverifiable backups, and use guards still protect copies.

Session deletion revokes that session's existing legacy pending cleanup markers before removing the log; a revocation failure aborts log deletion. It never creates or recreates cleanup tasks for generated contents, registered objects, or uploaded copies, and no global cleanup switches or background retry entry point remain. Post-deletion workspace or derived-cache failures are reported through `deleted.warnings`; a completed session deletion is not reported as failed.

### Choose a cleanup scope when deleting a backup

Backup history supports individual selection, **Select all**, **Clear selection**, and **Delete selected**. Different backups of the same session can be selected independently. Before confirmation, the manager reads the selected manifests and shows an upload-copy or generated-content cleanup checkbox only when that category contains archived contents. Both start unchecked (`session`). Backups without these files show a concise backup-only confirmation. Legacy backups missing the relevant manifests show an unknown-state note without that category's cleanup checkbox.

**Only the default `session` scope moves the complete backup directly to the system Trash on the macOS host running DSH. When generated-content or upload cleanup is selected, all sessions, historical generations, and retained backups must first be scanned and the complete shared-file result presented once.** All shared files are listed; cancellation changes nothing. After confirmation, shared files are kept, the remaining eligible exclusive originals move to the system Trash, and then the complete backup moves. Other protection, failed checks, or failed moves retain the complete backup and report partial results accurately. Selected cleanup moves originals to the system Trash rather than permanently deleting them; it never deletes a live session or local upload originals:

| `deletionScope` | This request |
| --- | --- |
| `session` (default) | Move only the entire backup to the system Trash; retain generated contents and upload copies at their original locations |
| `generated` | Check and complete cleanup of original-location generated contents and registered objects first, then move the complete backup to the system Trash; retain upload copies |
| `attachments` | Check and complete collection of log-referenced DSH upload copies at their original storage locations first, then move the complete backup to the system Trash; retain generated contents and registered objects |
| `all` | Check every selected category and complete cleanup of original-location generated contents, registered objects, and DSH upload copies first, then move the complete backup to the system Trash |

System Trash support currently requires a macOS Host; other systems return a clear error. A failed move never falls back to permanent deletion: a confirmed unmoved backup stays in place, while an uncertain outcome requires checking Operation history, the original path, and Trash first. A successful receipt reports `trashed: true` and the absolute destination `trashPath`; `path` remains the original backup-library path. For legacy Hosts without `trashed: true`, the client retains its “deleted” message, which does not establish Trash recovery. This change does not recover backups permanently deleted earlier.

**Emptying the system Trash may make recovery impossible. Moving a backup to Trash does not immediately free the space occupied by its archived contents.** While the complete folder still exists in Trash, move it manually back to `$DSH_HOME/backups/sessions/<sessionId>/<dirName>/`, preserving the original session ID and backup directory name, then refresh the backup list and choose **Restore**. Do not overwrite an existing destination. Use the receipt's original `path` and `trashPath` to locate the folder; Finder's Put Back is not guaranteed to work, and there is no automatic undo button. Restore still verifies contents, targets, and conflicts.

Batch deletion groups backups by session, applying only the cleanup categories supported by each manifest. All selected categories are checked while backups remain in the library. Authorized source cleanup then runs, and a backup moves only after there are no retained, unknown, or failed selected items. An older empty backup cannot override another selected backup's cleanup choice. An incomplete item does not stop the remaining backups. Blocked cleanup returns `session-backup/cleanup-incomplete` with `backupRetained: true`, the original `path`, `deletionScope`, a blocking reason, and available actual cleanup results. The client keeps that row and its selection, clearly states that the backup remains, and reports actual cleanup counts without claiming a successful move. Expandable results show each outcome and operation ID, distinguish Trash moves, retained backups, and legacy deletion receipts, and show returned Trash paths. Legacy Host receipts reporting a completed Trash move followed by a failure still display both facts. Network interruptions or invalid receipts remain unconfirmed and can be checked read-only in Operation history; deletion is never replayed automatically.

Content lists and verification results are reused while a backup version stays unchanged. If a refresh finds updated contents at the same path or a missing target, stale caches are invalidated and confirmation is canceled for a fresh selection. Newly discovered backups never join that deletion.

Generated-content cleanup validates archived copies while they remain in the backup library. A live original session, valid shared references from other sessions or backups, changed files, unsafe paths, or unverifiable state keep both original-location files and the backup, with a reported reason. Upload collection also rechecks all session and retained-backup references and use protection; incomplete selected cleanup keeps the backup. Local upload originals remain untouched. Spill / projection caches are still cleared only after the last backup is gone and the original session is confirmed absent.

Reference protection for generated files and registered objects checks both loaded Sessions and persisted logs and backup directories. New logs, references written before a Session unloads, or changed directory identities invalidate the deletion ticket and retain the file. This guarantee is limited to one supported Host and provides no cross-process lock.

The selected backup-delete scope does not depend on any global cleanup switch. Open **Backups** in the sidebar footer and expand **File details** beneath a backup to see that backup's filenames, types, sizes, and inclusion status. The inventory is not a content verification result; it is read when expanded, reused while the backup is unchanged, and can be retried after a read error. Even while collapsed, the right side of **File details** shows how many files and folders are actually archived in that backup, plus any skipped items. “Session records only (no archived files)” means that backup contains no archived generated files, registered objects, or upload copies; it does not mean the session has no associated files (see **Associated file management** below). Older backups with a missing or incomplete file list state why they cannot be determined instead of showing zero. **Associated file management** below the backup page lists the files currently associated with every session, keeping open, select, and cleanup actions without switching tabs. Switching views or collapsing the area while an operation runs is disabled; collapsing it or switching views invalidates the pending source-deletion confirmation and requires a new preview. Cleanup is authorized only by choosing a scope while deleting a backup or by selecting files and confirming a preview in associated-file management; there are no global cleanup switches or automatic retries.



Each backup shows its full directory, and its file details retain recorded original paths and archived copy paths. Unknown upload-original locations are not inferred. **Open** directly accesses the archived file with the DSH host's default application, even if the original-location file has changed or disappeared. **Open** and **Show in Finder** (or the host's file manager) locate the exact manifest entry again, verify its contents, and use the same displayed archive path without creating preview caches, filename aliases, or temporary copies. Existing archive names are preserved; some are hashes without extensions and may require choosing an application in Finder. **Saving edits in that application changes this backup directly and can cause later verification or restoration to fail.** Excluded items, folder-ownership records, and hosts without desktop opening support have no opening controls. Damaged contents, changed entries, and host opening failures show an error.

### Operation history and backup verification

Switch the **Backups** window to **Operation history** to review backup, restore, session-delete, and backup-delete operations and their stages. The client creates an operation ID for each mutation; the Host stores the original authorization and stage receipts locally. A network interruption or process exit never replays work automatically. **Check status** performs a read-only comparison against current files and the receipt. A limited retry is offered only for remaining steps that are still safe to complete independently, such as derived-cache cleanup, workspace reattachment, or recovery of a previous backup. Deleting files again requires a fresh confirmation and a new operation.

If the business operation completes but saving its record fails, the UI keeps the successful outcome and shows the recording warning and operation ID. Batch results preserve each warning. Valid historical Trash receipts keep the original backup path and the destination reported at the time for manual lookup; they do not prove that the destination still exists. Receipts inside error responses use the same validation. An invalid receipt for one batch item makes only that item unconfirmed, retaining its row and selection after refresh without automatic replay.

**Verify backup** is an optional check for one backup; manual verification is not required before deletion. It checks the session-log fingerprints and the SHA-256, size, and manifests of actually archived generated files, registered objects, and upload contents. A valid empty manifest means the category is absent; empty categories are not shown as having passed verification and do not lower the overall health status. Skipped, unarchived items produce a limited result, with archived and skipped counts reported separately. Missing required manifests, missing declared copies, and damaged contents fail verification. A legacy backup without a category manifest remains unknown and limited, rather than being treated as a known empty category or fully healthy. A successful restore automatically removes its backup; a failed restore preserves it. If restoration succeeds but backup removal fails, a short notice is shown.

### Files by session and open choices

Expand a session under **Files by session** to inspect registered generated copies, upload copies associated with retained backups, and explicitly delivered generated sources or their backup copies: name, type, size, full host path, and current protection status. After a session is deleted, upload candidates are supplemented read-only from that session's published backups even without an upload cleanup ledger; viewing the inventory registers no cleanup task. Individual cleanup still requires a manual preview and second confirmation, and unselected uploads are never cleaned automatically. `DeliveredFileStore` reads paths only from the live-session public persistence interface and explicit `deliverables/presented` delivery records at the top level of a retained backup log; it does not scan the whole workspace or automatically collect arbitrary shell output.

`.generated-files` accepts generated regular files evidenced by explicit delivery records or an exactly matched successful native `write` call and its `create` result. Files must be inside the effective workspace root at the time of the corresponding event, outside `$DSH_HOME`, and pass safe-path checks. Logged worktree changes update that root, allowing subsequent outputs to be archived. User-input protection also recognizes `@` absolute paths and quoted or backtick-wrapped paths; presenting those originals later does not authorize cleanup. Files evidenced only by explicit delivery, without input references, retain the existing archive and cleanup rules. Missing, ineligible, external, or unverifiable entries are skipped with retention notices and reasons. Registered `sessionArtifacts` objects enter `.artifact-files` through their ownership ledgers. Copying verifies SHA-256, size, and stable file identity before and after the copy; appearing in the inventory does not establish that contents have been backed up.

Directory ownership additionally requires the observer to see the parent directory missing before that same successful native write, record its identity after creation, and verify that identity later. Pre-existing directories are not treated as session-owned. Ownership is never inferred from shell output, and the workspace is never scanned wholesale. Cleanup uses only `rmdir` on owned directories that are still empty; mixed, nonempty, replaced, or unverifiable directories remain. Directory cleanup is never recursive.

- A source with status `backed-up` can be selected for deletion after a second confirmation when current reference and safety checks pass.
- `backup-only` means the source was cleaned and only the backup copy remains. This row is read-only: restoring its backup recovers the contents, and manually deleting that backup moves these copies to the system Trash with it.
- Changed, unsafe, external, and unbacked rows are read-only. Legacy backups without physical-file contents cannot authorize source cleanup either.
- Upload copies are selectable (`pending` or `backed-up`) only when the current reference scan, use protection, and object-content checks all pass. Rows that are still referenced by another session or backup, deferred, waiting for an observer restart, currently unverifiable, confirmed missing, or unsafe stay read-only with their reason. Upload-copy inventory counts are declared associations, not removable counts; a removal preview includes only rows that pass its own checks.

Viewing the inventory grants no deletion authority and does not automatically register workspace files, historical orphans, or unrelated caches. Upload names not recorded in the ledger are shown with a digest identifier; named aliases of the same content are listed by path while their size is counted once, and a shared object can appear under several sessions. Sizes shown are current or recorded sizes and do not represent reclaimable space.

Click a path to choose file-manager reveal, opening with the default application, or copying its full path. Native actions run on the DSH Host, not necessarily the browser device; copying remains available without a native desktop. Opening rechecks membership, path, and availability for that source; backup copying, cleanup, and restoration perform their own content and identity checks. Missing or unsafe files allow path copying only. Viewing or opening a file does not authorize deletion.

### Multi-select deletion and second confirmation

Manual file removal belongs to **Associated file management** on the backup page. Tick individual eligible files or all eligible files in a session, then choose **Delete selected**; deleting all also includes unexpanded sessions. Eligible `backed-up` sources can participate; `backup-only` and other read-only rows are excluded. The first action only prepares a confirmation list. Review its scope, count, and filenames, acknowledge the warning, and explicitly confirm deletion. Cancelling deletes nothing. A preview expires after five minutes, can execute once, and excludes files added afterward. This manual-cleanup credential remains supported independently of session deletion.

Manual removal is an independent authorization and does not delete sessions or backups. Supported originals are moved to the system Trash through the host Trash adapter; when the adapter is missing the files are retained and the failure is reported, never falling back to permanent deletion. Execution rechecks file identity, size, SHA-256, paths, and valid shared references from other sessions or backups; generated sources also require verified backup contents, and upload copies keep their reference and use protections. A registered object with no retained backup may be cleaned after manual second confirmation based on its verified ownership; if a backup exists, its object-copy integrity is still checked. Files that changed, were replaced, became links, have unsafe permissions, or lack confirmable backup/reference state are retained, with removed, retained, missing, deferred, and failed outcomes reported separately. Delete-all cannot expand to unbacked workspace files or uploaded originals, and does not release in-backup copies.

### Registered temporary files

Generated items referenced by another session (including a forked subagent session), a retained backup, or a user input with a confirmed path receive a normal retention notice with their paths and referencing session IDs. Filename-only matches with an unknown original path, failed reference checks, and file-verification errors remain failures and preserve the files. Removing a parent session or its backup does not automatically release a subagent session's reference protection.

Producers can allocate and register files through `ctx.get('sessionArtifacts').save(sessionId, filename, bytes)`. Objects live under `$DSH_HOME/session-artifacts/objects/<sessionId>/`, with separate ownership ledgers in `session-artifacts/registry/`. The API accepts content bytes, never an existing file path. Unregistered files do not become registered objects automatically; generated sources meeting the evidence and safety conditions above use the separate `.generated-files` backup flow.

Version 4 backups, as well as existing version 3 backups, copy verified registered-object contents into `.artifact-files` and restore objects and ownership under their original ids. Session deletion retains originals and creates no later cleanup intent. When deleting a backup, only the `generated` or `all` scope may attempt to clean verified physical originals covered by that backup's manifest with no other valid shared reference; registered objects added after that snapshot are excluded. `session` and `attachments` scopes retain originals. Manual cleanup happens in associated-file management on the backup page, still requires preview and second confirmation, and does not require the session to be deleted. Missing payload copies, damaged inventories, changed contents, or unverifiable references retain the original; log backups alone cannot authorize removal.

Legacy pending markers no longer drive any background retry or automatic deletion; session deletion revokes that session's old intent so old markers cannot expand into file deletion. Damaged individual ownership ledgers retain their originals with a reported reason and do not block reading and processing healthy ledgers. Restoring a session cancels temporary-file pending markers; if cancellation fails, restoration still completes and the UI shows `cleanupWarning`; a list-refresh failure also never turns a successful restore into a failure. Registration supports only a single Host process writing the same store. Upload copies are cleaned only by an explicit backup-delete scope or separate manual confirmation; manually deleting the containing backup moves in-backup copies to the system Trash with the whole folder, while spill/projection caches retain the last-backup protection rules.

### Uploaded image and file copies

Uploaded copies are independent of the user's originals. Version 4 copies canonical bytes of log-referenced local public uploads into `.attachment-files`, recording size, SHA-256, and the filename aliases required for generic files. It does not read or archive the user's local upload originals. Restore revalidates payloads and recreates missing content objects and filename aliases. Identical targets may be reused; conflicting contents or unsafe targets refuse restoration and preserve the backup. Failure rolls back files created by this attempt, leaving existing objects untouched; unsafe rollback conditions retain the affected new files and report the reason.

Backup deletion handles only the exact upload candidates listed in that backup's manifest and authorized by this request. It records no new candidate inventory or cross-restart cleanup intent, and first revokes old broad pending intents. Legacy cleanup markers, if present, no longer trigger background retries; failures here never join a retry queue. Session deletion also neither records nor performs upload reclamation, and revokes that session's old pending intent. Historical orphan objects are never swept. Reference scans cover all physical log generations (including zstd-compressed ones), history, forks, and pre-compaction records, plus every retained backup; an independent backup's physical contents and reference coverage must verify before it can stop depending on the original object. Unreadable references or changed references retain upload copies and backups with a reported reason.

**Choosing `attachments` or `all` when deleting backups, or confirming again in associated-file management, attempts eligible upload-copy reclamation.** A verified independent backup alone no longer requires retaining the original object; references from other sessions, legacy backups lacking physical entities, unverifiable backups, and use protections still prevent reclamation. Authorization comes from this request's scope selection, not any global switch. Content objects and internal same-content hard links for ordinary files are validated and reclaimed together; content mismatches, replaced files, symbolic links, and extra hard links are retained. This flow never deletes user originals, workspace files, requested-image derived caches, or temporary upload files; plugin-registered backup previews are cleaned separately under the ownership rules above. The UI reports actual reclaimed attachment entities and previews with counts and bytes, plus retention, deferral, missing, and failure reasons. An incomplete selected cleanup keeps the complete backup and requires fresh confirmation to delete again; neither backup-delete nor manual-confirm authorization becomes broad later reclamation.

Previously registered previews under `$DSH_HOME/session-backup-previews/` retain compatible cleanup only. Removing or consuming their backup verifies and collects them; explicit upload cleanup targets old previews of the selected attachment identities only. Edited, unrecognized, or unsafe copies remain with a reported failure. Opening a file creates or rewrites no previews, and unregistered historical temporary directories are not swept by name.

Safe collection requires a single standard Web Host and matching local attachment and session stores. The attachment observer is installed as soon as the local attachment service becomes available; if the plugin is hot-enabled after the Web listener starts, candidates remain protected until that backend is replaced. Uploads admitted, read, or resolved to host paths during the current backend lifetime remain protected until that backend exits, preventing collection of uploads not yet committed to a session. SDK/ACP, custom startup writers, and shared storage with multiple Hosts are unsupported; do not select upload collection or enable its later collection setting in those deployments.

Cleanup failures and late observer activation are written to the Host logger with the `session-backup:` prefix. Normal retention due to remaining references appears in the UI only. The plugin does not create a separate cleanup log file.

See the [changelog](./CHANGELOG.md) for plugin releases. Screenshot producer integration and DSH core per-version release notes still require the core source project and are not supplied by this plugin.

## Quick start

1. Install (see [Install](#install) below), then restart `dsh web` once.
2. **Back up**: a session's "…" menu → **Back up now**; tick several → **备份 (Back up selected)** in the sidebar footer.
3. **Delete a session**: **彻底删除… (Delete session…)**; tick several → **删除选中 (Delete selected)**. Confirmation backs up automatically and then deletes only the session, retaining generated contents, registered objects, and upload copies. A running session upgrades the dialog in place to “Stop and delete” and requires explicit stop confirmation.
4. **View / restore**: sidebar footer → **备份 (Backups)** → **恢复 (Restore)**. Archived generated files, registered objects, and upload contents are restored with the session, which appears pinned at the front of its group. The sidebar refreshes itself — no manual reload.
5. **Delete a backup**: choose Delete in the backup manager. By default, move the complete backup directly to the macOS system Trash and retain original-location files. Selecting upload copies or generated contents checks and completes permanent source cleanup first, then moves the backup. Protected files, failed checks, or failed deletions keep the backup at its original location, with the reason and actual cleanup counts shown.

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

The directory name is the local timestamp (`20261017-184533`) followed by the session's **current title**, sanitized for the filesystem (`/ \ : * ? " < > |` and control characters become spaces, capped at 48 characters, `untitled` when nothing usable remains). Two backups inside the same second get `-1`, `-2` … suffixes. New backups skip only the runtime `session.lock` at the session root; `.DS_Store` files and same-named files in subdirectories are backed up, verified, and restored. A `.DS_Store` added by Finder after backup creation, absent from the saved log inventory, is ignored during verification and reuse and is not restored as session content; recorded files with that name remain strictly checked for missing or changed bytes. Library discovery does not treat these miscellaneous entries as session groups or backup directories. Existing backups retain their original filtering rules; explicitly captured generated files, registered objects, and uploads are always handled through their respective manifests. Neither `backup.json` nor the three payload directories are copied back as session logs.

Version 4 contains the session directory and successfully captured generated-source, registered-object, and local public upload contents. `backup.json` must include all three manifests, `generatedFiles`, `artifactFiles`, and `attachmentFiles` (their inventories may be empty). A missing required manifest is rejected rather than treated as a legacy backup without payloads. Manifests record corresponding paths, size, and SHA-256, and copying checks stable file identity. Missing or ineligible generated sources are skipped with retention reasons. Missing, corrupt, or unverifiable log-referenced upload copies fail the new backup, preserving the session and existing backups. Manual backup deletion moves every embedded copy to the system Trash inside the entire folder only under the default `session` scope or after all selected source cleanup finishes. Incomplete cleanup keeps the complete backup. Restore writes generated sources to their original paths, restores registered objects under their original ids, and recreates missing upload content objects and filename aliases. It verifies payloads and targets first: identical contents may be reused; conflicting contents or unsafe targets refuse restore without overwriting or consuming the backup. Failure rolls back items created by that attempt; unsafe rollback conditions retain affected items and report the reason.

Rollback of generated files and registered objects rechecks current references after a restore failure. Files adopted by another Session during restoration, or whose references cannot be verified, remain in place with an explicit incomplete-rollback error. If a new reference arrives after registry reversion, the file still remains and the error is reported rather than claiming complete rollback; the original backup is retained.

Single-root `generatedFiles` manifests continue to use payload v2 with file `entries` and evidenced `directories`. Multiple roots use payload v3 with `roots` and a `root` on each entry, checked against root evidence in the logs. Older v1/v2 payloads remain readable and restorable. Archived-content integrity is checked separately from current cleanup authorization, so new input protection does not block restoration of older archived contents. A restore receipt sidecar preserves verifiable file and directory ownership for later backups; multi-root receipts use v2 and older v1 receipts remain readable. Receipts do not grant ownership of pre-existing directories.

Existing version 3 backups still restore their `generatedFiles` / `artifactFiles` contents. Their uploads have log references only and retain the old restore semantics requiring the local upload store; historical upload bytes are not added retroactively. Earlier backups without file payloads still restore logs but cannot recover files never backed up or authorize cleanup of their originals. Spill / projection caches remain in their existing local stores without a format change. Backups capture only eligible files, do not scan the whole workspace, and are not standalone migration archives containing arbitrary workspace files, the entire upload store, or all caches.

## How the delete engine works

The whole deletion path lives inside this plugin and goes through no kernel method — upstream rc.2 has no `ctx.remote.session.deleteSession`, and this plugin does not depend on it:

1. **Menu row** — registered on the official `sidebar.workspaces.session.menu.item` slot with a **double registration** so exactly one delete row ever renders on any kernel: `id: 'delete'` at `priority: -1` registers a component that renders `null`, shadowing the local alpha.3 kernel's built-in row regardless of registration order; `id: 'session-delete'`, `order: 460` registers this plugin's real row (right after 归档 / Archive). Upstream rc.2 has no kernel row, so the shadow is inert and the menu order matches alpha.3 exactly.
2. **Confirm dialog** — injected into `shell.overlay`, confirming only session deletion for both single and batch requests and explaining automatic backup and file retention. It offers no upload-copy or generated-content checkboxes and requests neither file-impact previews nor cleanup tokens. The client sends session ids and any explicit stop authorization. The Host always uses `session`, including for legacy valid scopes or tokens. File cleanup belongs to backup-removal scope confirmation or the second confirmation in associated-file management.
3. **Activity gate (409 upgrade)** — the host asks the `workspace/session-activity` waterfall (the same providers the kernel's archive gate uses). When work is active it answers `409 workspace/session-active` carrying the activity list — the client upgrades **the same dialog in place** to “停止并彻底删除此会话？ (Stop and delete this session?)” with the activity list and a “停止并删除 (Stop and delete)” button, matching the kernel's busy-upgrade behaviour byte for byte.
4. **Preflight and stop** — read persistence and inspect the directory first; storage errors refuse deletion. Save a preflight backup before invoking `workspace/session-stop` for `stopActivity: true`. That event stops agent/jobs/subagent work and the Host schedule provider also removes active reminders. Quiesce and detach the live entry, then wait for activity to settle. For an idle live agent, deletion reserves idle work through its maintenance API without canceling or disposing the agent. Newly admitted messages or changed log or identity state during preflight return 409 and retain the session and messages for fresh confirmation. A final synchronous check detaches the exact stored entry so the old Session cannot append; unverifiable required capabilities refuse deletion. Stopping cannot be rolled back: if the final backup fails afterward, the log and existing backup remain, but stopped activity and removed reminders are not restored.
5. **Cascade** — acquire the exclusive write lease → save the final backup including closing events and eligible physical-file contents → revoke that session's old pending cleanup intent → purge schedule rows (abort on failure) → remove the log → remove the sidebar workspace membership and handle spill/projection caches under last-backup protection → emit `api-session/removed`. The write lease lasts until filesystem deletion rechecks or the native `remove()` finishes. If the native API requires a fresh exclusive lease and retry still conflicts, deletion is refused. Generated sources, registered objects, and uploaded copies are all retained; no cleanup intent or upload candidates are created. Spill/projection caches are cleaned only after the last backup is deleted and the original session no longer exists. Post-log-removal failures are reported via `deleted.warnings`.
6. **Backup first** — preflight and final backups share the existing path and compare both log contents and physical-file inventories. Changed sources refresh their copies; unchanged contents are reused. Copying checks SHA-256, size, and stable identity, and failures never publish an incomplete replacement. Symlinks in source entries, restore targets, and store directories are refused so they cannot redirect copying or manifest writes.

After a stop provider fails, deletion requires an activity provider to confirm idle and returns a warning. Live sessions flush again before detachment. A failed flush, missing flush listener, or reported writer retirement error preserves the log. `deleted.backup` reports creation, update, or reuse across both saves and is omitted when no backup was made. Batch deletion counts each outcome separately.

Concurrent requests for the same session share an outcome when `stopActivity` matches; conflicting stop authorization returns 409. Legacy valid scopes normalize to `session` and provide neither additional cleanup authorization nor a concurrent scope difference. Repeated deletion also handles only the session and its finalization, revoking old pending cleanup intents without deleting file contents. Spill / projection caches retain last-backup protection, and unknown state retains related files.

Idle deletion returns 409 while a loaded Session is still initializing without a published Agent whose maintenance can be reserved. Retry after initialization completes. A failed log removal may leave the original idle Agent in place; retry can proceed under the same maintenance, log-version, and empty-inbox checks. New input or changed state still refuses deletion.

When no schedule service is configured, this optional cleanup step is skipped. A configured service preferentially uses `catalog` and `edit`, matches the session only through each task's current target, guards concurrent changes with `expectedUpdatedAt`, and verifies deletion receipts and an empty post-purge result. Native `deleteSessionTasks` and the legacy `list`/`delete` pair remain supported; legacy `list` also provides post-purge verification. Incompatible APIs, invalid query results, version conflicts, purge failures, or failed verification abort log deletion. A native `deleteSessionTasks` without a query API is trusted to honor its successful-return cleanup contract.

Semantics of a failed backup:

| failure | result |
| --- | --- |
| backup route answers a real error (disk full, conflict, …) | delete **refused**, error dialog shown |
| post-deletion workspace, derived-cache, or old-intent finalization fails | deletion succeeds with explicit `deleted.warnings`; original-location files and backup contents remain, and derived caches retain last-backup protection. No file-cleanup retry task is created |
| session has no directory left to back up | nothing to copy; a missing Session still returns 404 as before |
| activity gate refusal (session is running) | 409 upgrades to the “Stop and delete” dialog for a second confirmation |
| schedule APIs are incompatible, purge fails, or an available query API returns invalid results / finds surviving tasks | log deletion aborts (`gateway/internal`) so a timer cannot resurrect the log; an unconfigured schedule service is not a failure |

## HTTP routes

Routes are registered on the Host connection below `/api`, addressed document-relative by the browser (`.slice(1)`), and answer JSON:

| method | path | body | answers |
| --- | --- | --- | --- |
| `GET` | `/api/session.backup.list` | — | `{ backups: [...] }` newest first; entries include `version`, `payloads: { generated, artifacts, attachments }` (declared recovery capability only; content integrity is verified during restore), and `fileSummary: { state, files, directories, skipped }` (declared archive file, folder, and skipped counts; `state` is `complete` / `empty` / `partial` / `unknown`; counts only, no payload bytes are read) |
| `POST` | `/api/session.backup.create` | `{ sessionId, beforeDelete? }` | `{ backup }` with `path`, `title`, `dirName`, `bytes`, `consistent`, `reused` (identical contents), `updated` (existing directory refreshed); refreshing the latest backup is the default, with explicit `beforeDelete: false` preserving an independent historical snapshot |
| `POST` | `/api/session.backup.delete` | `{ sessionId, stopActivity? }`; legacy valid `deletionScope` (`session` / `generated` / `attachments` / `all`) and `previewToken` remain compatible but always execute as `session` | `{ deleted }` with `deleted.deletionScope: 'session'`, without `deleted.cleanup` / `deleted.attachments`. Automatically back up, then delete only the session; retain original-location files, revoke old pending cleanup intents, and create no file-cleanup task. Invalid scope returns 400, active refusal returns 409 + `details.activity`, conflicting stop authorization returns 409 `session-backup/conflict`, an unknown id returns 404, and failed schedule purge returns 500 `gateway/internal` |
| `POST` | `/api/session.backup.restore` | `{ path }` | `{ restored }` with `restored` / `existing` counts under `generatedFiles`, `artifactFiles`, and `attachmentFiles`; `attachmentFiles.legacy` marks a legacy backup without upload payloads. Also returns `attached`, `placement`, `workspaceId` / `reason`, `backupConsumed`, and `pinned`. An existing session returns 409; conflicting or unsafe targets refuse restore, roll back items created by the attempt, and preserve the backup |
| `POST` | `/api/session.backup.remove` | `{ path, deletionScope? }`; accepts `session` (default when omitted), `generated`, `attachments`, or `all` | `{ removed }`, including the original library `path`, `trashed: true`, absolute system-Trash `trashPath`, and applied `removed.deletionScope`. `session` moves the complete backup directly. Other scopes check and complete selected source cleanup first, reporting actual `removed.cleanup` / `removed.attachments`, and move only after completion. Any protection, failed check, or failed deletion returns 409 `session-backup/cleanup-incomplete` with `error.details: { backupRetained: true, path, deletionScope, cleanup?, attachments?, cleanupSkipped?, reason? }`. No successful-move marker is returned; the backup remains. `cleanupSkipped` can distinguish persisted-session, memory, directory, or other-backup protection, while category results report actual counts. Derived caches still require the last backup to leave and the original session to be absent. Invalid scope returns 400; unsupported Hosts and failed moves return an error without permanent-delete fallback |
| `POST` | `/api/session.backup.remove-batch` | `{ items: [{ path, deletionScope, operationId }] }`; nonempty, with unique paths and operation IDs | `{ items: [{ path, operationId, success, result?, error? }] }`; groups by session and retains each item's authorization and operation receipt. A successful `result` corresponds to single-backup `removed`, with original `path`, `trashed: true`, and `trashPath`. Incomplete cleanup returns `success: false` with `error: { message, code: 'session-backup/cleanup-incomplete', details }` matching single-backup retention details. `result` may include actual partial cleanup and `backupRetained: true`; it does not mean the backup was deleted. Unselected backups and live sessions continue to protect original files. Incomplete items do not stop the others; invalid batch fields return 400 before mutations |
| `GET` | `/api/session.backup.cleanup-inventory` | — | `{ groups, errors, desktop }`; groups registered objects, upload copies, delivered sources, and backup status by session; protected rows such as `backup-only` are read-only |
| `POST` | `/api/session.backup.cleanup-files` | `{ sessionId }` | `{ sessionId, files, errors }`; sources are `artifacts`, `attachments`, and `delivered`; selection depends on backup, safety, and reference status |
| `POST` | `/api/session.backup.cleanup-file-action` | `{ sessionId, source, id, path, action }`; `action` is `reveal` or `open` | Rechecks file membership and availability, then reveals the file in its file manager or opens it with the default application and returns the Host native-action result; supports delivered sources and available backup copies; opening does not authorize deletion. Application-list queries and explicit application parameters are rejected |
| `POST` | `/api/session.backup.cleanup-remove-preview` | `{ scope: "selected", items: [{ sessionId, source, id }] }` or `{ scope: "all" }` | `{ plan }`; a five-minute, one-use deletion preview accepting eligible registered objects, upload copies, and backed-up delivered sources, excluding `backup-only` and other read-only rows |
| `POST` | `/api/session.backup.cleanup-remove` | `{ token, confirmed: true }` | `{ result }`; executes the frozen selection with fresh protection checks and reports removal, retention, and failures separately |
| `GET` | `/api/session.backup.operations` | — | `{ operations, errors }`; lists readable local operation receipts and separately reports damaged or unreadable records |
| `POST` | `/api/session.backup.operation-check` | `{ operationId }` | `{ operation, assessment }`; checks current state without automatically resuming file deletion |
| `POST` | `/api/session.backup.operation-retry` | `{ operationId }` | `{ operation, assessment }`; runs only remaining steps the receipt confirms are safe to complete independently |
| `POST` | `/api/session.backup.contents` | `{ path }` | `{ contents }`; reads physical-file entries from one backup manifest without modifying files, including `desktop` opening capabilities, per-item `openable` / `itemToken`, recorded full original `sourcePaths`, and safe archived-copy `backupPath`. `counts` includes all manifest records; `includedCounts` counts actually archived files, excluding skipped entries and counting before the display cap |
| `POST` | `/api/session.backup.backup-file-action` | `{ path, itemId, itemToken, action: "open" / "reveal" }` | Rechecks the exact backup entry and payload; `open` directly opens the archived file with the host's default application, and `reveal` selects the same path in the file manager without creating previews; changed or unsafe references are rejected |
| `POST` | `/api/session.backup.verify` | `{ path }` | `{ verification }`; checks log fingerprints and actually archived contents. Overall status remains `healthy`, `limited`, or `invalid`. Per-part results use `absent` for valid empty categories without lowering the overall status, and report archived and skipped totals separately as `count` / `skipped`; skipped items produce `limited`, legacy missing manifests produce `unverified`, and missing required manifests or declared copies and damaged contents produce `invalid` |
| `POST` | `/api/session.backup.health` | `{}` | `{ health }`; performs a read-only scan of the whole backup library, reporting root status, summary, per-backup verification, and findings. Status is `empty`, `healthy`, `limited`, `invalid`, or `unavailable`; it never repairs, moves, or deletes files. A full scan may take time |

`sessionId` must match a plain id pattern, and backup routes validate their supplied paths inside the backup root. Opening a file from associated-file management accepts only a source, id, and exact path recorded in that session's inventory. Opening an archived file requires its exact backup path, item id, and content token; arbitrary file paths are not accepted. File removal accepts only verified listed objects or backed-up sources, never arbitrary local paths or copies inside backups. The title comes from the `sessionQuery` service (`readTitle`), falling back to `untitled` when it cannot be read. Before copying a live session the host flushes its in-memory log through the `sessions` service — the same barrier `dsh-session-log-export` uses — and each file's size is re-verified after the copy, so a log still being appended is re-copied and finally source and copy are compared using SHA-256. A changing source, flush failure, or copy failure rejects the request, preserves the old backup, and never publishes a partial copy.

The `create`, `delete`, `restore`, and `remove` mutation routes accept an optional `operationId` and return it; the Host generates one when omitted. A successful `restore` moves its backup to the system Trash and returns `backupTrashed` / `backupTrashPath`; failure to move it does not turn the successful restore into a failure, but retains the backup with a warning. Restored logs and physical contents remain intact with unchanged `backupConsumed` semantics. Legacy requests with `keepBackup: false` remain compatible; `true` and other invalid values are rejected before restoration.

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
| `test/client-delete-flow.mjs` | real browser-side `createActions` request sequences: session-only single/batch requests, active-stop upgrade, and sidebar refresh after restore |
| `test/client-cleanup-flow.mjs` | backup multiselect, manifest-based cleanup options, frozen manual-removal confirmation, per-item results, and stale list response protection; associated-file management, opening modes, and view switching |
| `test/cleanup-concurrency.mjs` | queued restore and delete recheck ordering under the backup group lock |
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

This is a personal, community plugin. It is not developed, endorsed, or supported by DeepSeek, and it is not part of the DeepSeek Harness distribution. Backups and cleanup ledgers live in your `$DSH_HOME`. Eligible delivered sources live inside the session `cwd`, outside `$DSH_HOME`, and the plugin backs up their contents. Session deletion retains source files; cleanup is authorized only by backup-deletion scopes or a separate two-step confirmation in associated-file management, and restores write contents back to their original paths. Uploaded originals are never deleted; external, unbacked, changed, or unsafe files are retained. Review the source before installing.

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
