# 更新日志 / Changelog

本文件记录 **dsh-session-backup 插件** 的版本变化。DSH 核心发行版的新增功能、Bug 修复与迁移说明由核心项目维护，本文件不代表 DSH 核心更新日志。

This file records releases of the **dsh-session-backup plugin**. It is separate from DSH core release notes and migration guides.

从本次预览版本开始维护，按插件的实际版本和发布日期保留条目，最新版本放在最前。正式版和预览版均列出新增功能、功能调整、移除功能和 Bug 修复，无对应变更时明确写“无”；发布时同步到对应的 GitHub Release。不倒推未经核实的历史版本。

Starting with this preview release, each release preserves its entries under the actual plugin version and release date, newest first. Stable and preview releases both list Added, Changed, Removed, and Fixed, explicitly stating “None” for empty categories, and publish the same notes on the corresponding GitHub Release. Do not reconstruct unverified historical releases.

## 0.4.5 — 2026-12-31

以下为本版正式版相对 0.4.5-preview.7 的已发布变更。 / These are the released changes in this stable version relative to 0.4.5-preview.7.

### 新增功能 / Added

- 垃圾篓单独显示备份中断后的异常残留。相同日志分组展示，核验后支持定位、单选或多选清理。修复 Finder 元数据导致的快照清除失败。
- Trash groups identical log copies from interrupted backups for review, reveal and confirmed removal. Verified Finder metadata no longer blocks snapshot cleanup.

- 垃圾篓支持多选和全选。永久清除前可核对所选记录和会话数量，清除失败的记录可单独重试。
- Trash supports selecting multiple entries or all eligible entries. Review the entry and session counts before permanent removal and retry failed entries separately.

- 回收父会话时递归纳入子智能体和侧会话，确认前列出关联范围。组内共享附件不再误报冲突，外部引用按会话分组。整批一起恢复和清除。
- Session trash now lists and includes nested subagent and side sessions. Inherited uploads no longer block the group. External references are grouped by session. Restoration and purge apply to the entire entry.

- 确认缺失且无法重建的生成文件可在知晓风险并二次确认后排除，垃圾篓和快照清单会记录缺失路径及原因。
- Confirmed absent outputs with no recoverable version require acknowledgement and a second confirmation. Trash entries and snapshot manifests list the omitted paths and reasons.

- 会话垃圾篓支持逐项选择生成文件。已修改文件按当前版本二次确认，异常文件名旁提供定位和复制路径操作。
- Session trash supports per-file selection, a second confirmation for modified versions and inline reveal and copy actions for file issues.

- 单条和批量会话删除新增可展开的文件对照。确认前复核勾选类别的版本，冲突后可回到原有选择。垃圾篓显示剩余时间和到期提醒。
- Single and batch deletion dialogs now compare files on demand, recheck selected categories and preserve choices when adjusting a conflict. Session trash shows time remaining and flags entries expiring within a day.

- Web 会话删除支持七天垃圾篓，可选回收上传副本和生成文件，并可按原路径整批恢复。手动备份独立保留。
- Web session deletion now supports a seven-day trash. Uploaded copies and generated files are optional, and each batch can be restored to its original paths. Manual backups remain independent.
- 每条备份的文件明细新增直接“打开”：重新定位并校验该备份中的文件，使用主机默认应用直接打开实际归档路径，与文件管理器定位指向同一文件，不生成预览缓存。仅实际归档文件提供入口，重复提交与过期条目受保护；编辑保存会修改该份备份。
- Add direct Open actions to each backup's file list: re-resolve and verify the archived file, then open its actual path with the host's default application. Open and file-manager reveal target the same file without creating preview caches. Only archived files offer the action; duplicate submissions and stale references are guarded. Saving edits changes that backup.
- 备份记录支持逐项勾选、全选、取消选择与批量删除；按备份路径独立选择，逐份执行并保留失败项、逐项结果及操作编号。
- Add individual selection, Select all, Clear selection, and batch deletion to backup history. Selection uses backup paths; deletion runs sequentially and retains failed items, individual results, and operation IDs.
- 新增本地持久化操作回执与操作记录视图，记录备份、恢复、会话删除及备份删除的阶段和原始授权；中断后只读核对，不自动重放，并仅对仍安全的剩余步骤开放受限重试。
- Add locally persisted operation receipts and an Operation history view for backup, restore, session deletion, and backup removal, including stages and original authorization. After interruption, status checks are read-only; work is never replayed automatically, and limited retries are offered only for remaining safe steps.
- 新增备份内容验证，可核对日志指纹及生成文件、登记对象和上传 payload 的清单、大小与 SHA-256。
- Add backup-content verification for log fingerprints and the manifests, sizes, and SHA-256 digests of generated files, registered objects, and upload payloads.
- 新增 `POST /api/session.backup.health`，只读扫描整个备份库，区分空库、健康、有限核验、异常与不可用状态，并列出逐份核验、暂存项和安全问题；扫描不会修复、移动或删除文件。
- Add `POST /api/session.backup.health` for a read-only whole-library scan that distinguishes empty, healthy, limited, invalid, and unavailable states, and reports per-backup verification, staged entries, and safety findings. Scanning never repairs, moves, or deletes files.
- 新增 `test/backup-library-health.mjs`，覆盖只读性、空库与不可用根目录，以及健康、旧版、损坏备份、不安全条目和暂存项。
- Add `test/backup-library-health.mjs` for read-only behavior, empty and unavailable roots, and healthy, legacy, corrupt, unsafe, and staged entries.
- 删除备份时勾选清理的生成文件、生成目录、登记对象、上传副本及其别名改为移入 macOS 系统废纸篓；新增全量共享引用汇总和确认后保留共享项、继续清理其余项并移走备份的流程，客户端显示完整共享列表，恢复成功后也会将备份移入废纸篓。
- Source cleanup selected during backup removal now moves generated files, generated directories, registered objects, upload copies and aliases to the macOS system Trash. Add full shared-reference aggregation and confirmation to keep shared files while cleaning the remaining items and moving the backup; the client lists all shared files, and successful restores also move the backup to Trash.
- 新增共享确认、原件废纸篓适配器和恢复后备份移入废纸篓的专项回归；现有附件保护测试同时验证共享保留明细。
- Add targeted regressions for shared confirmation, the original-file Trash adapter, and post-restore backup recycling; existing attachment-protection tests now verify shared-retention details.

### 功能调整 / Changed

- 备份管理的每条备份在“文件明细”折叠时，右侧直接显示这份备份实际归档的文件/文件夹数量及未收录项；无归档文件时显示“仅含会话记录（无归档文件）”，缺少文件清单或清单不完整时显示无法判断的原因，并在备份列表说明这些数量只描述单份备份快照，不代表会话没有关联文件。`GET /api/session.backup.list` 为每份备份新增 `fileSummary` 摘要（只计数，不读取内容）。
- Each backup row now shows the archived file/folder count and skipped items on the right of the collapsed File details toggle, or an explicit reason when the list is missing/partial or the backup contains session records only. The backup page explains that these counts describe that one backup snapshot and do not mean the session has no associated files. `GET /api/session.backup.list` adds a count-only `fileSummary` per backup.
- 后续手动单个/批量删除备份仅在默认 `session` 范围直接将完整备份移入 macOS Host 系统废纸篓；勾选生成内容或附件时，先预检所选全部类别并完成原位置清理，成功后才移动。任何引用/使用保护保留、检查失败或删除失败均保留完整备份，并报告原因和实际部分清理量。成功回执含 `trashed: true` 与绝对路径 `trashPath`，`path` 保留原备份库路径，客户端仅凭明确回执提示移入成功，兼容旧 Host 的删除提示及已移入后才失败的结果。移入失败不回退永久删除，其他系统明确报错。获授权的原位置清理可能永久删除文件；恢复成功后的备份消费仍为永久清除，`backupConsumed` 语义不变。
- Future manual single/batch backup deletion moves a complete backup directly to the macOS Host system Trash only under the default `session` scope. Selecting generated contents or uploads checks all selected categories and completes original-location cleanup first; the backup moves only after success. Any reference/use protection, failed check, or failed deletion keeps the complete backup and reports the reason and actual partial cleanup. Successful receipts include `trashed: true` and an absolute `trashPath`, with `path` keeping the original library path. The client claims a move only from an explicit receipt, retaining legacy deletion wording and correctly showing older post-move failures. Failed moves never fall back to permanent deletion; unsupported systems return an error. Authorized source cleanup may permanently delete files. Successful-restore consumption remains a permanent prune with unchanged `backupConsumed` semantics.
- 备份删除的附件清理限定为该份清单中的精确候选，先撤销旧广泛待清理意图，不新增 registry 候选或跨重启清理任务；清理失败后须重新确认，不自动排队重试。两个既有开关仍只控制已有明确待清理记录。
- Backup-delete upload cleanup uses exact manifest candidates, first revokes old broad pending intents, and creates no registry candidates or cross-restart cleanup tasks. Failed cleanup requires fresh confirmation rather than automatically queuing retries. The two existing settings still control existing explicit pending records only.
- 中英文说明补充从系统废纸篓手动将完整备份目录放回备份库后再恢复的步骤；清空废纸篓可能无法找回，不保证 Finder“放回原处”可用，不新增撤销按钮或设置，也不找回本变更前已永久删除的备份。
- Document manual recovery by moving the complete folder from system Trash back to the backup library before restoring. Emptying Trash may prevent recovery; Finder Put Back is not guaranteed. No undo button or setting is added, and earlier permanently deleted backups are not recovered.
- 会话单删与批删统一为“自动备份后仅删除会话”，保留生成内容、登记对象与上传副本；文件清理统一在备份管理的单/批删范围确认或关联文件管理的二次确认中授权。Host 兼容旧合法 `deletionScope` 与 `previewToken`，但实际范围始终为 `session`，响应不返回 `deleted.cleanup` / `deleted.attachments`。本项替代下方预览版本中的会话删除复选框及 token 清理设计。
- Single and batch session deletion now automatically back up and delete only the session, retaining generated contents, registered objects, and upload copies. File cleanup is authorized when confirming single/batch backup-removal scopes or through the second confirmation in associated-file management. The Host accepts legacy valid `deletionScope` and `previewToken` fields but always applies `session` and returns neither `deleted.cleanup` nor `deleted.attachments`. This supersedes the session-delete checkboxes and token-cleanup design recorded in older preview entries below.
- 会话删除不创建、重建或执行文件清理意图，并撤销该会话已有的旧待清理意图；两个既有全局开关仅控制已有待清理记录的重试。备份删除、手动清理的内容/身份/路径/引用/使用保护，以及备份预览归属回收继续保留。
- Session deletion creates, recreates, and executes no file-cleanup intent and revokes that session's old pending intents. The two existing global settings control retries of existing pending records only. Backup removal and manual cleanup retain content, identity, path, reference, and use protection, together with ownership-based backup-preview cleanup.
- 文件明细直接放在每条备份下方，按需展开该份备份的文件名称、类型、大小和收录状态；备份未变化时复用清单。移除独立文件明细标签，全部会话的关联文件打开、勾选及清理移至备份页下方的折叠管理区。
- Show file details beneath each backup, loading that backup's filenames, types, sizes, and inclusion status on expansion and reusing unchanged lists. Remove the separate File details view and move session-wide file opening, selection, and cleanup into a collapsible area on the backup page.
- 精简备份删除确认，只在清单确认有实际归档文件时显示对应清理选项；空类别与旧备份未知类别不显示复选框，关联文件明细默认折叠。保留可选的单份验证，删除前无需手动验证。
- Simplify backup-deletion confirmation: show cleanup options only for categories with confirmed archived contents, hide empty or unknown legacy categories, and collapse associated-file details by default. Keep optional single-backup verification; manual verification is not required before deletion.
- 同步中英文文件打开说明与 API：保留文件管理器定位、默认应用打开和复制路径，不再描述应用列表或指定应用参数。
- Align Chinese and English file-action documentation and API descriptions with file-manager reveal, default-application opening, and path copying; application lists and explicit application parameters are no longer documented as supported.

### 移除功能 / Removed

- 移除生产预览副本创建、复制、图片后缀推断和重复打开缓存复用代码；保留旧版已登记预览的归属与内容核验回收，历史夹具构造仅留在测试中。
- Remove production preview creation, copying, image-extension inference, and cached-copy reuse. Keep verified ownership-based cleanup for previously registered previews; legacy fixture construction exists only in tests.
- 移除会话单删/批删中的上传副本与生成内容复选框、文件影响预览、`POST /api/session.backup.delete-preview` 及专用 token 清理流程；备份删除的四种范围和手动清理的五分钟单次确认凭据继续保留。
- Remove upload-copy and generated-content checkboxes, file-impact previews, `POST /api/session.backup.delete-preview`, and the dedicated token-cleanup flow from single/batch session deletion. The four backup-removal scopes and the manual-cleanup five-minute, one-use confirmation credential remain available.
- 移除“恢复后保留备份”选项及对应前后端分支；恢复成功后自动删除本次备份，恢复失败保留。备份删除失败时保留已恢复会话并显示简短提示；旧 `keepBackup: true` 请求在恢复前拒绝。
- Remove the restore-retention option and its client/server branches. Successful restoration automatically removes its backup; failed restoration preserves it. Failed backup removal leaves the restored session intact and shows a short notice. Legacy `keepBackup: true` requests are rejected before restoration.
- 移除备份列表中的格式版本、技术性“备份详情”及快照清单声明，清理对应固定说明和无用样式；保留会话信息、操作入口及实际异常提示。
- Remove format versions, technical backup metadata, manifest declarations, and their static caveat and unused styles from backup rows; retain session information, actions, and actual warnings.
- 文件清理中的“所选应用打开”入口、应用列表查询及指定应用参数已移除；其他文件操作保留。
- Remove the file-cleanup selected-application action, application-list queries, and explicit application parameters; retain the other file actions.

### Bug 修复 / Fixed

- 修复同一批次里同时有缺失文件和编辑记录无法重放的文件时，无法进入二次确认的问题。已核实创建记录的文件按磁盘当前版本确认，缺失文件单独提示恢复风险。
- Session trash can now review current versions of proven native creations with incomplete edit histories alongside missing files. Missing copies retain their separate acknowledgement.

- 单条和批量回收会话时，选中的附件或生成文件被其他会话引用也可二次确认后移走。未展开文件对照时同样会显示确认页。引用关系有变化时需重新确认。
- Single and batch session deletion now allow moving shared uploads and selected outputs after a second confirmation, even with the file comparison closed. Reference changes require a fresh review.

- 修复侧栏多选时复选框不可见、点击标题仍会打开会话的问题。带状态图标的会话和已归档会话也可直接勾选。
- Fixed invisible sidebar checkboxes and session titles opening sessions in selection mode. Archived rows and rows with status icons now show checkboxes too.
- 会话垃圾篓会单列已确认缺失的上传副本，显示附件名称和路径，支持核对后再次确认。其余附件照常备份，普通备份仍要求完整副本。
- Session Trash identifies missing uploads by name and path and requires a second confirmation before omitting them. Remaining attachments are verified and saved. Regular backups still require every copy.
- 会话垃圾篓将生成文件核验、快照写入及移动和还原隔离到独立进程。macOS 文件访问卡住时，Web 服务可以继续响应。文件操作超时会区分尚未移动和需要核对事务记录的状态。
- Session Trash runs file verification, snapshot writes, moves, and restores in a separate process. If macOS stalls while accessing a folder, the Web service can still respond. Timeout messages distinguish pre-move failures from interruptions that require checking the journal.

- 手动“关联文件管理”的附件上传副本行仅在引用、使用保护与对象内容都核验通过时可选；被引用、被使用保护、未核验、缺失或不安全的行保持只读并显示原因，不再进入删除确认清单。清单不再把上传副本声明为可清理数量，删除全部继续可用并由预览只纳入当次通过检查的行。引用扫描按日志完整身份复用解析结果：未变化的日志不再重复解压解析，日志追加、改写或替换后重新读取，扫描期间变化仍标记未核验并保留。
- Manual associated-file upload rows are selectable only after reference, use-protection, and object-content checks all pass. Referenced, use-protected, unverified, missing, or unsafe rows stay read-only with their reason and no longer enter the deletion confirmation list. Inventory stops advertising upload copies as removable counts; delete-all remains available and its preview includes only rows that pass its own checks. Reference scans reuse parsed rows by full log identity: unchanged logs are not decompressed and parsed again, appended, rewritten, or replaced logs are reread, and changes during a scan still retain files as unverified.
- 封闭生成文件与登记对象在异步准备后新增共享引用的删除窗口：最终引用、备份证明、文件身份与同步移除在同一 Host 执行段核验；引用变化保留原件，不宣称跨进程锁。
- Close the shared-reference window after asynchronous preparation for generated files and registered objects: final reference, backup-proof, identity, and synchronous removal checks run in one Host turn. Changed references retain originals; this is not a cross-process lock.
- 落盘引用证明覆盖检查后新建会话、未加载会话追加及加载后再次卸载的变化；恢复回滚重新准备引用票据，新引用或无法核验时保留本次重建文件并明确报告，不误报完整回滚。
- Persisted-reference proofs detect new Sessions, appends to unloaded Sessions, and load/flush/unload changes after scanning. Restore rollback prepares fresh reference tickets and explicitly retains newly restored files on new or unverifiable references without claiming complete rollback.
- 识别用户输入中的 `@` 绝对路径、引号与反引号路径，避免交付记录把输入原件变成可清理文件；保留正常仅交付文件规则，旧归档恢复与新的清理授权分开核验。
- Recognize `@` absolute, quoted, and backtick-wrapped input paths so delivery cannot turn an input original into a cleanup candidate. Preserve ordinary delivery-only rules and check legacy restoration separately from current cleanup authorization.
- 登记对象已移除但账本提交失败时，可从匹配的保留备份独占重建缺失旧项并更新身份；失败恢复原账本且只回滚本次创建文件，冲突不覆盖。
- Recover a missing old registry entry from a matching retained payload after object removal followed by a ledger-write failure. Recreate exclusively and update identity; failures restore the old ledger and roll back only newly created files without overwriting conflicts.
- 空闲会话删除使用维护预留及日志、队列和身份复验；预备份期间收到新消息或活动时返回 409 并保留，不未经授权取消或释放 agent。原生存储分离后旧 Session 不再可追加。
- Reserve idle deletion through maintenance and recheck log, inbox, and identity. New preflight messages or activity return 409 and remain intact without unauthorized agent cancellation or disposal; the detached old Session no longer accepts appends.
- 初始化尚未发布可预留 Agent 的会话保守返回 409；日志删除失败后保留的空闲 Agent 可通过同一维护、版本与队列检查安全重试。
- Conservatively return 409 while initialization has not published a reservable Agent. A retained idle Agent after failed log removal can retry under the same maintenance, version, and inbox checks.
- 按事件有效工作根捕获工作树生成内容；多根使用 generated payload v3 与归属回执 v2，并校验日志证据，旧单根 payload 和回执继续兼容。
- Capture generated worktree contents using each event's effective root. Multiple roots use generated payload v3 and ownership receipt v2 checked against log evidence, while retaining older single-root payload and receipt compatibility.
- 损坏历史按元数据、日志和实体类别隔离，保留原目录且不复用或覆盖；健康源可另建快照并显示警告，无法覆盖唯一缺失历史内容时仍拒绝。
- Isolate damaged metadata, logs, and payload categories without reusing or replacing their directories. Healthy sources can create separate snapshots with warnings; uncovered unique historical contents still refuse the operation.
- 创建、恢复及单/批删除显示所有嵌套记录保存警告与对应操作编号，业务成功状态保留，不自动重放；历史展示经校验的原路径及当时废纸篓定位，不保证该位置当前存在。
- Show nested recording warnings and operation IDs for create, restore, and single/batch deletion without changing successful outcomes or automatically replaying work. History exposes validated original and reported Trash paths without claiming the destination still exists.
- 成功与异常详情共用回执校验；单项坏回执不污染同批其它合法成功，保留标志优先，未知项刷新后仍保留行与选择，兼容合法旧回执。
- Validate normal and error-detail receipts consistently. A bad item does not invalidate other legitimate batch successes; retention takes precedence, unconfirmed rows and selections survive refresh, and valid legacy receipts remain compatible.
- 所选文件清理未完成时返回 `session-backup/cleanup-incomplete`，详情保留 `backupRetained: true`、原路径、范围、原因和实际清理量；客户端单/批删明确显示备份仍在，保留行与选择，不误报删除或移入成功，也不自动重放。同步中英文确认和顺序说明，补充客户端保留、部分清理与旧 Host 已移入后失败的回归覆盖。
- Return `session-backup/cleanup-incomplete` for incomplete selected cleanup, preserving `backupRetained: true`, original path, scope, reason, and actual cleanup counts. Single/batch client results clearly state that the backup remains and keep its row and selection without claiming deletion or a Trash move or replaying work. Align Chinese/English confirmations and ordering documentation, with client regressions for retention, partial cleanup, and legacy post-move failure.
- 生成内容因已确认的会话、备份或用户输入引用而保留时，记录为正常保留并显示文件及引用会话编号，不再误报“检查或回收失败、结果未确认”；无法核验引用与实际检查异常仍作为失败报告，不改变任何删除保护或授权范围。
- Report generated items protected by confirmed session, backup, or user-input references as retained, showing their paths and referencing session IDs rather than an unconfirmed cleanup failure. Unverifiable references and actual check errors remain failures; deletion safeguards and authorization scopes are unchanged.
- 修复 Finder 在备份创建后新增未登记的 `.DS_Store` 导致日志指纹误报不匹配的问题；校验、复用与恢复忽略这些新增文件，原本已收录的同名文件仍严格校验并恢复，备份内容与保存的指纹不改写。
- Ignore unrecorded `.DS_Store` files added by Finder after backup creation during verification, reuse, and restoration, preventing false log-fingerprint mismatches. Originally captured files with that name remain strictly verified and restored; backup bytes and saved fingerprints are not rewritten.
- 旧预览兼容回收不因扩展属性更新导致的 ctime 变化误报替换；继续核对同一 inode、修改时间、权限和 SHA-256，读取期间及删除前使用当次完整身份检测变化，归属记录不改写。打开现有归档文件不再读取旧预览。
- Legacy preview cleanup tolerates ctime-only extended-attribute changes while still verifying the inode, modification time, permissions, and SHA-256. In-flight reads and pre-unlink checks use the current full identity without rewriting ownership records. Opening archived files no longer reads old previews.
- 删除最后一份备份时，在实体副本仍在的阶段核验并仅处理该快照清单中的生成文件与登记对象；较晚新增的登记对象、缺少实体或损坏的旧备份原件保留。单/批删撤销旧的广泛生成内容待清理意图，不把本次快照范围转为后续会话级清理授权。
- Before removing the final backup, verify its payloads and limit original-location cleanup to that snapshot's generated files and registered objects. Later registrations and originals lacking valid payloads remain. Single and batch removal cancel old broad generated-content intents without turning a snapshot scope into later session-wide cleanup authority.
- 登记对象清理复用生成文件的共享引用保护，覆盖备份单/批删、手动确认和既有重试；其他会话或备份仍引用、或无法核验引用时保留。没有保留备份的登记对象仍保留既有手动冻结选择授权。
- Apply shared-reference protection to registered-object cleanup for single/batch backup removal, manual confirmation, and existing retries. References from other sessions or backups, and unverifiable reference state, retain originals. Registered objects with no retained backups keep their existing frozen manual-selection authorization.
- 批删备份后的缓存核验或收尾异常明确写入警告，操作核对保留受限重试入口；恢复日志已完整但缺少工作区挂接证据时可安全重试挂接，且不重新复制文件或消费备份。复用快照的核对使用已发布路径，避免误判未完成。
- Preserve cache-verification and finalization errors after batch backup removal as warnings so operation checks can offer bounded retries. A complete restored log lacking workspace-registration evidence can retry registration without copying files or consuming its backup. Reused snapshots are checked at their published path instead of an unused planned destination.
- 手动单个与批量备份补齐同步忙碌锁和进度，与删除、恢复及文件清理互斥；文件清理预览失效后仍释放自己持有的锁，旧请求不会解锁较新的请求。
- Add a synchronous busy lock and progress to single and batch manual backups, excluding conflicting delete, restore, and file-cleanup actions. Invalidated cleanup previews release only their own lock, never a newer request's.
- 备份窗口关闭或切换后，旧列表请求失败不再弹出全局错误覆盖当前确认；清理设置使用请求序号，防止旧读取结果覆盖较新的读取或成功保存。单删成功清除目标的多选状态，其他选择与失败项保留。
- Ignore obsolete backup-list failures after leaving their dialog context. Sequence cleanup-setting requests so old reads cannot overwrite newer reads or successful saves. Successful single deletion clears only its target from multi-selection; other selections and failed targets remain.
- 手动清理结果补齐确认缺失、使用延后和观察器重启保护，避免只显示“没有删除”；补充备份库不可用状态的中英文翻译。
- Show confirmed absence, use deferral, and observer restart protection in manual-cleanup results instead of only saying nothing was deleted. Add Chinese and English text for an unavailable backup-library root.
- 仅从备份补充上传候选且没有清理账本时，跳过无法产生可复用指纹的全库元数据遍历；实际文件清理的引用、内容与使用核验保持不变。
- Skip the unused whole-library metadata walk when upload candidates come only from backups and no cleanup ledger exists. Actual file cleanup retains its reference, content, and use checks.
- 删除会话后，关联文件管理从该会话保留备份中只读补充上传副本，即使旧待清理意图已撤销，仍可单独勾选并二次确认清理；查看和手动选择不会为未选文件登记重试任务。
- Associated-file management reads upload candidates from retained session backups after session deletion, preserving individual selection and second confirmation after old cleanup intents are revoked. Viewing and manual selection create no retry task for unselected files.
- 单个与批量会话删除期间显示处理状态并阻止重复提交；正确展示嵌套的操作记录保存警告，已完成的并发合并或新编号幂等请求可核对为完成。
- Show progress and block duplicate submissions during single and batch session deletion, expose nested receipt-recording warnings, and correctly reconcile completed joined or newly numbered idempotent requests.
- 修复获授权的上传副本清理仅返回保留结果的问题：备份删除按本次范围、手动清理按冻结清单尝试实际回收；已验证的独立附件备份不再单独阻止原对象回收，其他会话、旧备份和使用保护保持有效，手动确认不创建后续广泛重试授权。会话删除不执行这一清理。
- Attempt actual collection for authorized upload cleanup instead of returning retention only: backup removal follows its selected scope, and manual cleanup follows its frozen selection. Verified independent attachment backups alone no longer protect original storage objects; other sessions, legacy backups, and use guards remain effective, and manual confirmation creates no broader retry authority. Session deletion does not perform this cleanup.
- 保留旧版备份预览的归属与内容身份校验，删除或恢复消费关联备份时联动清理；附件清理仅处理选中对象的旧预览，分别报告实体及旧预览回收数量和失败。
- Preserve ownership and content verification for legacy backup previews, clean them when deleting or consuming their backup, and restrict upload-preview cleanup to selected objects. Report object and legacy-preview reclamation and failures separately.
- 修复按文件名排除实际会话文件：新备份保留会话中的 `.DS_Store` 和子目录中的 `session.lock`，仅跳过会话根目录的运行锁；复制、内容变更检测、验证和恢复使用一致规则，旧备份继续兼容。
- Preserve actual session files in new backups, including `.DS_Store` and nested `session.lock`, while excluding only the session-root runtime lock. Copying, change detection, verification, and restoration share the same rules; existing backups remain compatible.
- 修复备份库扫描将 `.DS_Store` 等已忽略元数据误报为异常目录或暂存项；重开备份窗口、刷新列表或修改备份后清除旧扫描结果，并拒绝过期扫描响应，不自动重复全库扫描。
- Fix library scans reporting ignored metadata such as `.DS_Store` as unsafe directories or staged entries. Reopening the backup dialog, refreshing its list, or changing backups retires old scan results and rejects stale responses without automatically rescanning the library.
- 修复空文件类别仍显示“验证通过”及跳过项目未影响验证结果的问题：仅实际归档内容可通过校验，合法空类别标记为未包含；跳过、未归档项目计入有限核验，缺失清单或已声明副本、内容损坏仍报失败。分项分别返回归档数与跳过数，整体及备份库扫描保留健康、有限、失败的区分。
- Fix empty file categories being shown as verified and skipped items not affecting verification. Only archived contents can pass; valid empty categories are marked absent. Skipped, unarchived items produce limited verification, while missing required manifests or declared copies and damaged contents still fail. Per-part archived and skipped counts preserve healthy, limited, and invalid results in individual verification and library scans.
- 修复同路径备份更新后仍复用旧文件清单、验证结果或删除确认；版本不变时继续复用缓存，版本变化后取消旧确认并拒绝旧请求回写。
- Invalidate stale contents, verification results, and deletion confirmations when a backup is updated at the same path. Unchanged versions retain cached results; changed versions reject stale responses and confirmations.
- 修复同一会话多份备份批量删除时，清理授权可能被最后一份空备份覆盖的问题；新增按会话分组的批量端点，在各份 payload 仍在时核验其获授权文件，保留逐项结果与实际清理详情。网络中断或异常回执显示“结果未确认”，不计为明确删除失败。
- Fix lost file-cleanup authorization when deleting multiple backups of one session. A grouped batch endpoint checks authorized files while their payloads remain available and preserves per-item outcomes and actual cleanup details. Network interruptions and invalid receipts are shown as unconfirmed outcomes rather than definite deletion failures.
- 备份内容接口新增不受展示截断影响的实际归档分类计数，排除跳过项，避免空备份显示附件或生成文件清理选项。刷新移除确认目标时取消整组确认，过期列表响应不再恢复已删除项，删空列表后仍保留操作结果。
- Add complete archived-content category counts to backup contents, excluding skipped entries even when displayed items are truncated. Empty backups no longer show file-cleanup options. Cancel the whole confirmation if a refreshed list loses a target, ignore stale list responses after deletion, and retain results when the list becomes empty.
- 修复删除前提醒清理遗漏当前 `catalog` / `edit` 接口导致无提醒会话也无法删除的回归；按任务当前目标筛选会话，校验 `expectedUpdatedAt`、删除回执及清理后状态，并保留旧接口兼容。
- Fix a reminder-cleanup regression that blocked deletion even for sessions without reminders when the service used the current `catalog` / `edit` API. Match tasks by their current target, verify `expectedUpdatedAt`, deletion receipts, and post-purge state, and retain legacy API support.
- 收紧删除前的定时任务清理：schedule 服务存在但接口不兼容、查询返回异常或清理失败时中止日志删除；具备查询接口时，清理后复检仍有任务或复检失败也中止。未配置 schedule 服务仍可跳过；仅提供原生 `deleteSessionTasks` 时依其成功返回契约继续。
- Tighten reminder cleanup before log deletion: a configured schedule service with incompatible APIs, invalid query results, or purge failures aborts deletion. When querying is supported, surviving tasks or failed post-purge verification also abort. An unconfigured service remains optional; native `deleteSessionTasks` without a query API retains its successful-return contract.

## 0.4.5-preview.7 — 2026-11-30

本地预览构建；未发布到 npm。 / Local preview build; not published to npm.

以下会话删除复选框、文件影响预览、token 附加清理及会话删除新登记意图均为当时方案，已由“未发布”条目的固定 `session` 行为替代；仅保留历史记录。 / The session-delete checkboxes, file-impact previews, token-based cleanup, and new session-delete cleanup intents below describe the former design, superseded by the fixed `session` behavior under Unreleased; they remain as historical records only.

### Bug 修复 / Fixed

- 修复备份内没有额外文件时仍误报“文件或缓存未清理”：活会话或其他备份导致的正常跳过改为结构化 `cleanupSkipped` 与普通说明，区分持久化记录、内存对象、日志目录和其他备份；不再把跳过检查说成实际残留。保留数只计核验存在的登记对象，确认缺失单列 `missing`，状态未知返回 `retained: null` 与失败详情。真实状态读取或清理失败仍报告，删除范围与保护条件不变。
- Fix false cleanup warnings for backups without extra files: live-session or other-backup protection returns structured `cleanupSkipped` with a normal notice distinguishing persisted records, loaded objects, log directories, and other backups. Skipped work no longer claims actual residual files. Retention totals count only verified present registered objects; confirmed missing objects use `missing`, and unknown states return `retained: null` with failure details. Real verification or cleanup failures remain visible; deletion scopes and protection checks are unchanged.
- 备份删除确认以删除备份为固定基本动作，另用上传副本（`attachments`）与生成内容（`generated`）两个独立复选框；每次新打开均不勾选，默认 `session`，其余组合仍映射为 `attachments` / `generated` / `all`。确认按钮文字随范围变化。`POST /api/session.backup.remove` 继续接收 `{ path, deletionScope? }` 并返回 `removed.deletionScope`；备份内全部 payload 始终随备份删除，删除快照不等于回收原位置文件。原位置清理按本次范围授权，既有全局开关只控制后续 pending retry。活会话、共享引用、文件变化及路径安全检查继续保护源文件。
- Backup deletion has a fixed delete-backup action plus independent upload-copy (`attachments`) and generated-content (`generated`) checkboxes. Both start unchecked (`session`); the other combinations still map to `attachments` / `generated` / `all`, and the confirmation label follows the scope. `POST /api/session.backup.remove` still accepts `{ path, deletionScope? }` and returns `removed.deletionScope`. All embedded payloads are always removed with the backup; deleting a snapshot does not mean reclaiming original-location files. The request scope authorizes original-location cleanup, while existing global settings control later pending retries only. Live sessions, shared references, changed files, and path safety checks still protect original-location files.
- 备份格式升级为 v4，要求 `generatedFiles`、`artifactFiles`、`attachmentFiles` 三个 manifest；新增 `.attachment-files`，归档日志引用的本地公共上传 canonical 内容、SHA-256、大小及必要名称别名。恢复同时补回生成源件、登记对象与缺失上传对象/别名；同内容复用，冲突或不安全目标拒绝且不消费备份，失败回滚本次创建项，既有文件不动，无法安全回滚时报告。上传本机原件不读取或删除。
- Backup format v4 requires `generatedFiles`, `artifactFiles`, and `attachmentFiles` manifests. New `.attachment-files` payloads archive canonical bytes of log-referenced local public uploads with SHA-256, size, and required filename aliases. Restore brings back generated sources, registered objects, and missing upload objects/aliases, reuses identical contents, and rejects conflicting or unsafe targets without consuming the backup. Failure rolls back items created by the attempt, leaves existing files untouched, and reports unsafe rollback conditions. Local upload originals are neither read nor deleted.
- 旧 v3 保留生成/登记实体恢复能力，上传仍只有日志引用，沿用旧恢复语义，不补历史实体；更早无 payload 备份仍可恢复日志。仅归档实际符合条件的文件，不宣称扫描全工作区或构成包含整个上传存储与全部缓存的独立迁移包；spill / 投影格式及最后备份保护不变。
- Existing v3 backups keep generated/artifact restoration and retain reference-only upload semantics, without adding historical upload payloads. Earlier backups without payloads still restore logs. Only eligible captured files are archived: there is no whole-workspace scan or standalone migration archive containing the entire upload store and all caches. Spill / projection formats and last-backup protection are unchanged.
- 带 `previewToken` 的附加清理仅授权本次冻结清单，删除前撤销旧待清理意图；执行及结果处理均不新建或重建会话级生成内容待清理任务，避免后来文件被重试纳入。上传不从新日志追加候选，最终备份继续保护副本，确认缺失单列 `missing`。无 token 路径保留原有持久候选与重试行为。日志已删除后的账本或意图故障明确返回 `deleted.warnings`，不误报会话删除失败。
- Additional cleanup with `previewToken` authorizes only this frozen selection and revokes old pending intents before deletion. Neither execution nor result handling creates or recreates session-wide generated-content pending tasks that could include later files in retries. Upload candidates are not captured from new log records; the final backup continues to protect copies, and confirmed absence is reported separately as `missing`. The no-token path retains durable candidates and retries. Ledger or intent faults after log deletion explicitly return `deleted.warnings` without falsely reporting session-deletion failure.
- 无 token 的较窄范围删除请求清除先前失败删除留下、已不再授权的待清理意图，不触及文件内容；同会话只有范围与停止标志均相同的并发请求才共享结果，冲突选项返回 409。
- A narrower no-token deletion clears stale pending intents left by a failed attempt without touching file contents. Concurrent requests for one session share results only when scope and stop flag both match; conflicting options return 409.
- 修正此前“备份只含会话目录、所有交付原件永久只读”的错误设计与说明：version 3 同时保存会话目录、`.generated-files` 中的合规交付源件内容及 `.artifact-files` 中的登记对象内容；复制校验 SHA-256、大小和稳定身份，备份复用同时比对日志与文件清单，源件变化会刷新备份。
- Correct the earlier design and documentation claiming that backups contain only the session directory and all delivered originals are permanently read-only. Version 3 includes the session directory, eligible delivered-source contents in `.generated-files`, and registered-object contents in `.artifact-files`. Copying verifies SHA-256, size, and stable identity; reuse compares both logs and file inventories and refreshes changed source contents.
- 删除会话后按本次 `generated` 或 `all` 范围，清理由已验证副本覆盖、且无其他有效共享引用的源件或对象；`session` 与 `attachments` 范围保留。文件明细可独立经预览与二次确认删除 `backed-up` 源件。`backup-only` 只读，删除所属备份才释放副本。变更、不安全、外部及未备份项保留；不同内容的恢复目标拒绝覆盖，同内容可复用，生成源件恢复到原路径，登记对象按原 id 恢复。恢复成功后沿用消费该备份的行为。
- After session deletion, the request's `generated` or `all` scope may remove sources or objects covered by verified copies when no other valid shared reference protects them; `session` and `attachments` retain originals. File details separately permits preview and second-confirmation deletion of `backed-up` sources. `backup-only` rows stay read-only until their owning backup is removed. Changed, unsafe, external, and unbacked entries remain. Restore refuses different-content targets, reuses identical contents, restores generated sources to their original paths and registered objects under their original ids, and retains the successful-restore backup-consumption behavior.
- 生成文件取自日志顶层 `deliverables/presented` 的明确交付，或精确配对的成功原生 `write` 调用及其 `create` 结果，限会话 `cwd` 内安全路径并排除 `$DSH_HOME` 与上传输入；缺失或不合规项跳过并提示保留，不扫描全工作区。旧备份无实体副本仍可恢复日志，不能据其清理未备份原件；上传用户原件仍不删除，上传内容寻址副本仅由本次 `attachments` 或 `all` 范围授权尝试回收，带 token 时不从新日志登记候选；删除备份按其本次 `deletionScope` 授权原位置回收，`cleanupAttachmentsOnDelete` 只控制已登记候选的后续重试，并始终重检会话与备份引用保护。spill / 投影缓存仍保留到最后备份，不改变其存储格式。
- Generated files come from explicit, top-level `deliverables/presented` log records or an exactly matched successful native `write` call and its `create` result, at safe paths inside the session `cwd`, excluding `$DSH_HOME` and upload inputs. Missing or ineligible entries are skipped with retention notices; there is no whole-workspace scan. Legacy backups without physical-file payloads still restore logs but cannot authorize deletion of unbacked originals. Uploaded user originals remain untouched. Only a request's `attachments` or `all` scope authorizes attempted reclamation of content-addressed upload copies; token-authorized deletion captures no candidates from new log records. Backup deletion authorizes original-location reclamation through its own `deletionScope`, while `cleanupAttachmentsOnDelete` controls later retries of recorded candidates only, with session and backup references rechecked throughout. Spill and projection caches remain until the last backup, with no storage-format change.

### 新增功能 / Added

- 文件明细通过 `DeliveredFileStore` 读取实时会话公共持久化接口及保留备份中的明确交付记录，显示生成源件及其备份状态；合规且已备份的源件可选择清理，只剩备份的副本与其他受保护条目只读。
- File details uses `DeliveredFileStore` to read explicit delivery records through public live-session persistence readers and retained backups, showing generated sources and backup status. Eligible backed-up sources can be selected for cleanup; backup-only copies and other protected entries remain read-only.
- 单个与批量删除以删除会话为固定基本动作，上传副本（`attachments`）与生成内容（`generated`）使用两个独立复选框；每次新打开均不勾选，对应 `session`，活动升级保留勾选。HTTP `deletionScope` 的 `session` / `generated` / `attachments` / `all` 四范围与省略默认值不变，并在响应中返回；`attachments` 保留生成内容，仅授权上传副本回收。
- Single and batch deletion have a fixed delete-session action plus independent upload-copy (`attachments`) and generated-content (`generated`) checkboxes. Both start unchecked (`session`); a busy upgrade retains the selection. HTTP `deletionScope` keeps and echoes the same `session` / `generated` / `attachments` / `all` values and omitted-field default. The `attachments` scope retains generated contents and authorizes upload-copy reclamation only.
- 新增 `POST /api/session.backup.delete-preview`，接收 `{ sessionIds: [...] }`（1–100 个会话 id），返回 `{ preview: { groups: [{ sessionId, title, files, errors, backups, token, expiresAt, backupPolicy: 'refresh-latest' }], errors: [] } }`。预览只读，不执行备份、停止或删除；备份读取失败返回 `backups: null`。删除 API 新增可选 `previewToken`，冻结预览文件的 `source` / `id`，不扩大到后来新增文件；无 token 调用保持兼容。
- Add read-only `POST /api/session.backup.delete-preview`, accepting `{ sessionIds: [...] }` with 1–100 session ids and returning `{ preview: { groups: [{ sessionId, title, files, errors, backups, token, expiresAt, backupPolicy: 'refresh-latest' }], errors: [] } }`. It never backs up, stops, or deletes; failed backup reads return `backups: null`. The delete API accepts optional `previewToken`, freezing preview file `source` / `id` membership without including later files; calls without a token remain compatible.
- 新增 `test/deletion-preview.mjs`，覆盖只读预览、未知备份、冻结范围、过期/变化拒绝与进入删除流程后的保护性跳过；前端测试覆盖双复选框四种映射、单删/批删预览与 token 传递、未核验类别禁用附加清理及按范围更新备份确认。
- Add `test/deletion-preview.mjs` for read-only previews, unknown backups, frozen membership, expiry/change refusal, and protective skips after deletion starts. Frontend tests cover all four checkbox combinations, single/batch previews and token forwarding, disabled additional cleanup for unverified categories, and scope-aware backup confirmation.
- 生成目录归属仅接受精确配对的成功原生 write/create、写入前父目录缺失及创建后身份一致的证据；预存目录、推断的 shell 输出与全工作区扫描不在范围内。只以 `rmdir` 清理空的归属目录，混合或非空目录保留，绝不递归清理。
- Generated-directory ownership requires an exactly matched successful native write/create, an observed missing parent before writing, and matching identity after creation. Pre-existing directories, inferred shell outputs, and whole-workspace scans are excluded. Only empty owned directories are removed with `rmdir`; mixed or nonempty directories remain, and cleanup is never recursive.

### 功能调整 / Changed

- 仅文件明细并入备份窗口，通过“备份记录 / 文件明细”切换；清理设置保留独立入口、原有两个开关及行为。每次打开备份窗口默认备份记录。文件范围、删除预览与二次确认不变；执行或保存中禁止切换和关闭，切换视图后旧文件清理确认失效。
- Only file details moves into the backup manager, with Backup history / File details views. Cleanup settings retains its separate entry, existing two settings and behavior. Each opening of Backups starts with backup history. File scope, deletion previews, and second confirmation remain unchanged. Running operations and saves block switching and closing; switching views invalidates the previous file-cleanup confirmation.
- 备份窗口内显示恢复与删除结果、保留原因和实际处理数量；恢复操作增加忙碌提示并与删除互斥。列表按版本和 payload 清单声明提示恢复能力，明确恢复前仍需验证，不把旧版附件引用当作实体备份。
- Backup dialogs show restore/delete results, retention reasons, and actual returned counts. Restoring now reports busy state and excludes concurrent deletion. Version and payload declarations describe recovery capability with a pre-restore validation caveat, without treating legacy attachment references as physical backups.
- 会话单删/批删加载真实只读影响预览，列出来源、路径、候选、正常保留、缺失、未知及原因，并显示现有备份数量与刷新最新备份策略。错误或未知不按零处理；所选附加清理类别未核验时禁止确认该范围，但仍允许 `session` 仅删会话。自动保留的最终备份继续保护上传副本，不承诺立即回收或释放空间。
- Single/batch session deletion loads a real read-only impact preview showing sources, paths, candidates, normal retention, missing files, unknown states, and reasons, plus existing backup counts and the refresh-latest policy. Errors and unknowns never become zero. Unverified selected categories disable additional-cleanup confirmation while `session` deletion remains available. The retained final backup continues to protect uploads; immediate reclamation or freed space is not promised.
- 预览 token 五分钟有效；初始变化或过期返回 `409 session-backup/preview-stale` 且不执行删除。进入预备份或已授权停止后才发现变化，继续删除会话但跳过全部附加清理，返回 `cleanupSkipped: { code: 'preview-stale', reason }`；对应类别为 `removed: 0`、`bytes: 0`、`retained: null`、`failed: []`。该结果是正常保护性跳过，不计清理失败、不承诺保留数量。结果分别展示实际回收、正常保留、确认缺失（`missing`）与检查失败。
- Preview tokens last five minutes. Initial changes or expiry return `409 session-backup/preview-stale` without deletion. Changes detected after entering preflight backup or an authorized stop allow session deletion but skip all additional cleanup, returning `cleanupSkipped: { code: 'preview-stale', reason }` with `removed: 0`, `bytes: 0`, `retained: null`, and `failed: []` for corresponding categories. This is normal protective skipping, not a cleanup failure or a verified retention count. Results distinguish actual reclamation, normal retention, confirmed absence (`missing`), and failed checks.
- 备份删除确认继续从只读备份清单列出关联的生成文件/文件夹、登记对象及 DSH 上传副本；两个复选框映射四种范围，逐项显示“将尝试清理”或“保留”。旧版缺失、部分缺失或读取失败的文件清单明确显示“无法判断”。标记只是范围预览，不保证实际删除；共享引用、文件变化和安全校验仍由 Host 侧保护。
- Backup removal confirmation still lists generated files/folders, registered objects, and DSH upload copies from the read-only backup manifest. Two checkboxes map to the four scopes and update per-item attempted-cleanup or retained labels. Missing, partial, or unreadable manifests are explicitly unknown. These scope labels do not guarantee deletion; Host-side shared-reference, change, and safety checks still protect files.
- 已验证的实体备份副本替代对同一源件的保留要求；清理仍须验证内容、身份、路径及其他会话或备份的有效共享引用。会话日志删除后侧栏工作区成员关系仍即时移除；spill 与投影缓存继续保留到最后备份删除且原会话不存在。
- Verified physical-file backup copies permit cleanup of the covered source while content, identity, path, and valid shared references from other sessions or backups are rechecked. Session-log deletion still removes sidebar workspace membership immediately. Spill and projection caches remain until the last backup is removed and the original session is absent.
- 生成源件、登记对象及日志引用的合规本地公共上传内容现复制进备份，删除备份会释放其中全部副本；原位置文件另按本次删除范围与安全检查处理，派生缓存继续位于原有存储。因此备份包含已捕获的实体内容，但并非包含任意工作区文件、整个上传存储和全部缓存的独立迁移包；不增加设置。
- Generated sources, registered objects, and eligible log-referenced local public upload contents are now copied into backups. Removing a backup releases all its embedded copies; original-location files separately follow the request scope and safety checks, while derived caches remain in their existing stores. Backups contain captured file contents but are not standalone migration archives containing arbitrary workspace files, the entire upload store, or all caches. No new setting is introduced.
- 本次会话和备份删除范围均独立于既有两个全局开关；开关仅控制后续待清理重试，不新增设置。仍先备份后删除；`attachments` 与 `all` 的附件回收只处理 DSH 上传副本，保留备份仍保护上传副本，实际回收须等最后引用消失且安全检查通过，用户上传本机原件不动。
- Both session- and backup-delete scopes are independent of the two existing global settings, which control later pending retries only; no setting is added. Backup still precedes deletion. Upload cleanup under `attachments` or `all` handles only DSH copies; retained backups still protect uploads, and reclamation requires the last reference to be gone and safety checks to pass, leaving uploaded local originals untouched.
- generated payload v2 保留文件 `entries` 并新增目录 `directories`，兼容 v1；恢复归属回执（receipt sidecar）保留可验证证据，供恢复后再次备份使用。
- Generated payload v2 preserves file `entries`, adds `directories`, and remains compatible with v1. A restore receipt sidecar preserves verifiable ownership for rebackup after restoration.

### 移除功能 / Removed

- 移除独立的文件明细入口，文件操作统一从“备份”窗口进入；侧栏保留“清理设置”独立入口。
- Remove the separate file-details entry; file operations are available inside Backups. The sidebar retains a separate Cleanup settings entry.

## 0.4.5-preview.6 — 2026-11-28

本地预览构建；未发布到 npm。 / Local preview build; not published to npm.

### 新增功能 / Added

- 文件明细支持逐项、多项、会话内全选及删除全部登记文件；独立确认窗口核对数量、范围和名称，明确确认后才执行。
- File details supports individual/multiple selection, per-session selection, and deletion of all registered files, with a separate confirmation showing the exact scope and filenames.
- Host 生成冻结范围的五分钟单次确认凭据；确认前不写磁盘，执行前重新校验，防止重复提交和删除预览后新登记的文件。
- Host-owned frozen, five-minute, one-use previews prevent writes before confirmation, replay, and inclusion of later registrations.

### 功能调整 / Changed

- 清理设置只保留设置开关及说明；待处理清单、结果和文件移除全部归文件明细，手动删除独立于自动清理开关。
- Cleanup settings contains only configuration and explanations; pending inventories, results, and removal belong to File details. Manual removal is independent of automatic settings.

### 移除功能 / Removed

- 移除界面上一键直接重试清理入口，文件删除统一走预览与二次确认。
- Remove the UI's immediate one-click cleanup retry; file removal uses preview and second confirmation consistently.

### Bug 修复 / Fixed

- 按选择删除保留未选登记记录及原有待清理标记，继续执行内容/身份及上传引用/使用保护。
- Selected removal preserves unrelated ledger entries and pending state while retaining identity, content, and upload reference/use protections.

## 0.4.5-preview.5 — 2026-11-28

本地预览构建；未发布到 npm。 / Local preview build; not published to npm.

### 新增功能 / Added

- 无。 / None.

### 功能调整 / Changed

- 文件清理改为宽窗口，默认展示文件明细，清理设置独立切换；长规则折叠，完整会话标识只在展开后显示。
- Use a wider cleanup dialog with file details shown first and cleanup settings in a separate view; fold detailed rules and show full session IDs only when expanded.
- 会话和路径改为显式按钮展开；系统应用收为下拉选择并要求明确点击打开，避免重复按钮挤占页面。
- Use explicit session/path disclosure buttons and a compact application selector with a separate open action.

### 移除功能 / Removed

- 无。 / None.

### Bug 修复 / Fixed

- 为弹窗整体限制视口高度、允许内容区收缩并只保留一层滚动，防止长清单在卡片底部被裁切；保留固定关闭区。
- Bound the dialog to the viewport with one shrinkable scrolling content region and a fixed close area, preventing long content from being clipped.
- 同一页面重新装载客户端时同步更新已有样式标签，避免保留旧布局。
- Refresh an existing style tag when the client reloads in place instead of retaining stale layout rules.

## 0.4.5-preview.4 — 2026-11-28

本地预览构建；未发布到 npm。 / Local preview build; not published to npm.

### 新增功能 / Added

- 文件清理窗口按会话列出登记生成文件与上传回收候选；展开检查名称、大小、完整路径、内容完整性和引用保护状态。
- List registered generated files and queued uploads by session; expand to inspect names, sizes, full paths, integrity, and observed reference protection.
- 点击路径可逐次选择文件管理器、默认应用或系统兼容应用，也可复制路径；原生动作重新校验已登记对象并复用 Host 原生接口。
- Each path offers file-manager reveal, default or compatible applications, and copy; native actions revalidate the registered object and reuse Host desktop APIs.

### 功能调整 / Changed

- 明确登记大小并非可释放空间；无原名、缺失、不安全和清单读取失败分别显示，不扩大清理对象来源。
- Explain registered rather than reclaimable sizes and distinguish unknown names, missing/unsafe files, and unreadable inventories without expanding cleanup scope.

### 移除功能 / Removed

- 无。 / None.

### Bug 修复 / Fixed

- 收紧损坏上传账本的 checksum 类型检查，拒绝非字符串值。
- Reject non-string checksums in damaged upload ledgers.

## 0.4.5-preview.3 — 2026-11-28

本地预览构建；未发布到 npm。

Local preview build; not published to npm.

### 新增功能 / Added

- 对上传副本清理失败和观察器启用过晚写入带 `session-backup:` 前缀的 Host 警告日志；正常的引用保留不产生警告。
- Log Host warnings with the `session-backup:` prefix for upload-copy cleanup failures and late observer activation; normal retention does not produce warnings.

### 功能调整 / Changed

- 将附件观察器拆为仅依赖本地附件服务的前置插件，主插件仍等待 Web 连接服务就绪后注册路由。
- Separate the attachment observer into an early plugin that depends only on the local attachment service; the main plugin still waits for the Web connection before registering routes.
- 重试结果区分“无待处理”“回收完成”“正常保留”“暂缓”和真实失败，避免显示误导性的零回收成功提示。
- Retry results distinguish no pending work, reclaimed files, normal retention, deferral, and real failures; zero-reclamation success text is no longer misleading.

### Bug 修复 / Fixed

- 修正主插件等待 Web 监听后才创建观察器、导致每次重启后仍永久暂缓候选的问题。若观察器确实热启用过晚，仍会安全保留文件并明确提示。
- Fix the main plugin waiting for the Web listener before creating the observer, which could defer candidates after every restart. A genuinely late hot activation still retains files and reports the reason.

### 升级说明 / Upgrade notes

- 更新到此版本后完整重启 DSH Host，再重试附件回收。若仍提示观察器启用过晚，请检查 Host 启动日志中的 `session-backup:` 警告。
- After updating, fully restart the DSH Host and retry upload cleanup. If late activation is still reported, check Host startup logs for the `session-backup:` warning.

## 0.4.5-preview.2 — 2026-11-27

预览测试版，通过 npm 的 `preview` 标签发布；正式版仍使用 `latest` 标签。

Preview release published under the npm `preview` tag; stable releases continue to use `latest`.

### 新增功能 / Added

- 无。
- None.

### 功能调整 / Changed

- 将上传副本的“本次运行保护”与“附件观察器在 Host 启动后才启用，需重启后重试”分开提示，明确各自的重试条件。
- Distinguish protection during the current Host run from deferral caused by activating the attachment observer after startup, with separate retry guidance.

### 移除功能 / Removed

- 无。
- None.

### Bug 修复 / Fixed

- 首次热启用附件观察器造成的正常保护不再同时计为回收失败，也不再误称所有暂缓副本都已在本次运行使用。
- 合并重复的真实失败原因，保留失败数量与警告；单删、批删、删除备份和重试共用准确的回收详情。
- Stop counting expected protection after first hot activation as a reclamation failure or claiming that every deferred copy was used during this Host run.
- Deduplicate repeated failure reasons while retaining failure counts and warnings. Share accurate reclamation details across individual deletion, batch deletion, backup removal, and retry.

### 升级说明 / Upgrade notes

- 安装或更新后重启 DSH 后端（`dsh web`），再刷新页面。仅刷新浏览器不能解除热启用保护。仍被会话或备份引用的上传副本继续保留，原件不受影响。
- Restart the DSH backend (`dsh web`) after installing or updating, then refresh the page. A browser refresh alone does not clear hot-activation protection. Copies still referenced by sessions or backups remain retained; originals are unaffected.

## 0.4.5-preview.1 — 2026-11-26

预览测试版，通过 npm 的 `preview` 标签发布；正式版仍使用 `latest` 标签。

Preview release published under the npm `preview` tag; stable releases continue to use `latest`.

### 新增功能 / Added

- 增加独立且默认关闭的 `cleanupAttachmentsOnDelete` 开关，在删除会话、删除备份及重试时回收不再被任何会话或保留备份引用的上传图片、文件副本；用户原件不受影响。
- 删除前持久登记候选，完整扫描各代原始/压缩日志、历史与全部保留备份；保留备份仍引用时不回收。候选跨重启保留，只处理明确删除产生的候选，不扫描清除历史孤儿文件。
- 使用观察器保护尚未提交到会话的新上传，以及本次附件后端运行期间读取或解析过宿主路径的对象；界面显示实际回收数量、字节数、保留/暂缓数量和失败原因。

- Add an independent, off-by-default `cleanupAttachmentsOnDelete` setting to reclaim uploaded image and file copies after session deletion, backup removal, or retry only when no session or retained backup references them. User originals are unaffected.
- Persist candidates before removal and scan all raw/compressed log generations, history, and retained backups. Referenced uploads remain protected. Candidates survive restarts; only explicit deletion candidates are collected, with no historical orphan sweep.
- Observe backend use to protect staged uploads and objects read or resolved to host paths during the backend lifetime. Display reclaimed counts and bytes, retention, deferral, and failure reasons.

### 功能调整 / Changed

- 侧栏“临时文件”入口更名为“文件清理”，分别控制登记临时文件与上传副本；已有临时文件开关不会自动授权附件回收。
- Rename the sidebar entry from “Temporary files” to “File cleanup”, with separate controls for registered artifacts and uploaded copies. Existing artifact permission never authorizes upload collection.
- 删除先尝试预备份，再停止活动、获取写租约并严格保存最终备份；仅因源持续变化无法取得一致副本时，允许已授权的停止继续，其他预检查错误立即中止。空闲删除将定时任务清理延后到最终备份成功后。缓存和工作区记录改为日志删除成功后清理，失败以警告返回，重复删除可重试。
- Attempt a preflight backup before stopping activity, then acquire the write lease and save a strict final backup. Only a changing-source consistency failure permits the authorized stop to proceed; other preflight errors abort. Idle deletion defers reminder removal until the final save succeeds. Clear caches and workspace membership after log removal; return warnings and allow idempotent cleanup retries.

### 移除功能 / Removed

- 无。
- None.

### Bug 修复 / Fixed

- 拒绝会话目录、源文件、备份存储和恢复目标路径上的符号链接，防止备份不是独立副本或清单被写入链接指向的目录。
- 持久化状态读取失败立即拒绝删除，不再误报会话已消失、清掉工作区成员关系并发出删除成功事件；目录仍存在时也不会误入残留清理。
- 损坏的归属清单逐项保留并报告，不再使设置和全部待清理重试失效；健康清单仍可清理。
- 清单已发布后，目录同步失败不会再删除已登记对象，避免留下指向已被回滚对象的清单条目。
- 恢复反馈显示清理标记警告，区分删除进行中与会话已存在，并保留恢复成功结果，即使后续列表刷新失败。
- 单删对话框切换会话时清除旧错误；批量删除中途失败保留成功统计与剩余选择，同时显示活动跳过和清理待重试信息。

- Refuse symlinks in session sources, backup stores, and restore targets to prevent linked backups and redirected manifest writes.
- Refuse deletion on persistence read errors rather than falsely reporting an absent session, removing workspace membership, and emitting success; an existing directory also prevents residual-only cleanup.
- Retain and report corrupt ownership ledgers individually while continuing settings reads and healthy pending cleanup.
- Preserve registered objects after ledger publication when directory synchronization fails, avoiding references to rolled-back objects.
- Display restore cleanup warnings, distinguish deletion in progress from an existing session, and preserve successful restore feedback if list refresh fails.
- Reset stale single-delete errors; preserve completed counts and remaining selections on batch failure while showing both active skips and pending cleanup.

### 升级说明 / Upgrade notes

- 安装或更新到此预览版后，需停止并重新启动 DSH 后端（`dsh web`），再刷新页面；仅刷新浏览器不会替换已加载的后端代码。两个文件清理开关均默认关闭，已有临时文件清理设置不会自动开启上传附件回收。
- After installing or updating to this preview, stop and restart the DSH backend (`dsh web`), then refresh the page. Refreshing the browser alone does not replace loaded backend code. Both cleanup options default to off; an existing artifact setting never enables upload collection automatically.

### 使用边界 / Limitations

- 停止事件由宿主执行且会清除活动定时行，无法回滚；若停止后最终备份才失败，日志与已有备份保留，已停止活动不会恢复。截图等生成方仍需接入登记接口，未登记产物不会自动清理。
- Host stop events also remove active reminders and cannot be rolled back. A final-backup failure after stopping preserves the log and existing backup, but does not restart stopped activity. Producers still need to adopt artifact registration; unregistered files are not imported.
- 附件回收只支持单个标准 Web Host、匹配的本地附件与会话存储，且观察器必须在 Web 监听启动前安装。首次热加载会保留附件直到 Host 重启；本次后端运行期间新上传、读取或解析过宿主路径的对象保护到后端退出。SDK/ACP、自定义启动写入方与多 Host 共用存储不在支持范围内，应保持该开关关闭。请求图片派生缓存和临时上传文件不回收。
- Upload collection supports a single standard Web Host with matching local attachment/session stores and an observer installed before listener startup. First hot activation retains objects until restart; uploads admitted, read, or resolved to host paths during this backend lifetime stay protected until it exits. SDK/ACP, custom startup writers, and multiple Hosts sharing storage are unsupported and should leave the option off. Derived request-image caches and temporary upload files are excluded.

## 0.4.5-preview.0 — 2026-11-26

预览测试版，通过 npm 的 `preview` 标签发布；正式版仍使用 `latest` 标签。

Preview release published under the npm `preview` tag; stable releases continue to use `latest`.

### 新增功能 / Added

- 在侧栏“备份”旁增加“临时文件”入口。可选择删除会话时清理已登记临时产物，默认关闭；保存后的设置对单删和批量删除均生效。
- 提供 `ctx.get('sessionArtifacts').save(sessionId, filename, bytes)`，在插件管理的独立目录创建文件并登记会话归属；生成方必须主动接入此接口。已有截图、shell 输出、Office 产物和共享附件不会被自动导入。
- 在 npm 包中包含本更新日志，并从中英文说明链接访问。

- Add “Temporary files” beside “Backups” in the sidebar, with an off-by-default option to clean registered temporary artifacts on individual or batch session deletion.
- Add `ctx.get('sessionArtifacts').save(sessionId, filename, bytes)` to allocate files in a managed directory and record ownership. Producers must opt in; existing screenshots, shell outputs, Office outputs, and shared attachments are not imported automatically.
- Include this changelog in the npm package and link it from both language versions of the README.

### 功能调整 / Changed

- 开启临时文件清理后，单个和批量删除按“最终备份成功 → 记录清理意图 → 删除会话日志成功 → 清理登记文件”的顺序执行；未开启时不执行产物清理。
- 清理失败记录保留在会话日志之外，重启后仍可在“临时文件”中重试；恢复会话时取消它的待清理标记。

- When artifact cleanup is enabled, individual and batch deletion follow this order: successful final backup → persisted cleanup intent → successful session-log deletion → registered artifact cleanup. Artifact cleanup stays disabled otherwise.
- Failed cleanup inventories survive outside session logs and remain available for retry after a restart. Restoring a session cancels its pending marker.

### 移除功能 / Removed

- 无。
- None.

### Bug 修复 / Fixed

- 修复恢复与删除并发时，等待中的删除可能误走“无日志”清理分支的问题：同一会话的恢复、删除和清理共用串行锁，并在恢复后重新检查日志。
- 修复取消待清理标记失败会打断恢复后续步骤的问题：继续完成工作区挂载与置顶，并通过 `cleanupWarning` 返回原因。
- 修复异步路径检查可能让清理越过先提交的文件登记的问题：登记队列按调用顺序入队。

- Fix queued deletion taking the no-log cleanup path after a concurrent restore: serialize restoration, deletion, and cleanup for each session and recheck log state after restoration.
- Fix cleanup-marker reset failures interrupting restoration: complete workspace attachment and pinning, returning `cleanupWarning` with the reason.
- Fix asynchronous path checks allowing cleanup to overtake an earlier file save: admit registry operations in call order.

### 升级说明 / Upgrade notes

- 安装或更新到此版本后，需停止并重新启动 DSH 后端（`dsh web`），再刷新页面。仅刷新浏览器不会替换后端已加载的插件代码，可能出现 `api/session.backup.cleanup-settings failed (404)`。
- After installing or updating this version, stop and restart the DSH backend (`dsh web`), then refresh the page. A browser refresh alone does not replace plugin code already loaded by the backend and may leave `api/session.backup.cleanup-settings failed (404)` errors.

### 使用边界 / Limitations

- 只清理登记文件，并核对路径、文件身份和内容；修改、替换、符号链接、硬链接及权限不安全的文件保留。用户工作区文件、共享附件、未登记文件和备份不在清理范围内。
- 临时产物不复制进会话备份，清理后无法通过恢复会话取回；界面开启选项前说明此行为。
- 登记存储在单个 Host 进程内串行化；不支持多个 Host 同时写入同一登记存储。
- 截图生成方接入和 DSH 核心逐版更新日志尚待核心源码工程，此插件版本不宣称它们已完成。

- Cleanup checks registered paths, file identity, and content. Modified or replaced files, symlinks, hardlinks, and unsafe permissions are retained. Workspace files, shared attachments, unregistered files, and backups stay outside its scope.
- Temporary artifacts are not copied into session backups and cannot be recovered by restoring a session after cleanup. The option explains this before it is enabled.
- Registry writes serialize within one Host process; concurrent writers from multiple Hosts are unsupported.
- Screenshot producer integration and DSH core per-version release notes still require the core source project; this plugin change does not claim to provide them.
