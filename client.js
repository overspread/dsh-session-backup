// GENERATED from src/client.mjs by scripts/build-client.mjs
// Edit src/client.mjs, then run: node scripts/build-client.mjs
window.__ModuleLoader__.load({
	id: "dsh-session-backup",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

/**
 * Session backup + permanent delete — browser face.
 *
 * Adds four things on top of the Host's routes:
 *
 *   1. A "彻底删除…" row on every session's `…` menu that raises a danger
 *      confirm dialog and drives the Host's own delete cascade (activity gate
 *      with a stop-first upgrade, scheduled reminders purged first, log +
 *      caches removed). On kernels that still ship their built-in delete row
 *      (the local alpha.3 build) that row is shadowed, so exactly one delete
 *      action renders on every version.
 *   2. A selection mode over the session list (row checkboxes + a menu row)
 *      that batches backup and delete — both through this plugin's own
 *      routes, never the kernel's `session/deleteSession` (absent upstream
 *      ≥ 0.2.1-alpha.5).
 *   3. The Host takes the final backup after stopping the Session, before
 *      deleting its files. An existing latest backup is refreshed instead of
 *      creating an extra entry; failure prevents deletion.
 *   4. A backup manager dialog listing every stored backup with one-click
 *      restore and delete. A restore consumes its backup: the copy is removed
 *      once the bytes are back in the live location, and a session whose
 *      Workspace is gone lands in the Sidebar's native 「未分组」 bucket — the
 *      status line says where it went instead of reporting a failed attach.
 *
 * The Host face owns the filesystem; this file owns only what a page can see.
 *
 * Delete-dialog flow mirrors the kernel's `session-actions/DeleteSession.tsx`
 * on purpose: a `workspace/session-active` refusal upgrades the same dialog to
 * its stop-first variant in place (the Host carries the activity list in the
 * error's `details`), and cancelling destroys nothing.
 *
 * Menu-shadow / route / leave-current primitives adapted from
 * `dsh-delete-session` (DDDMUC, MIT).
 */
const { createElement, Fragment, useEffect, useState, useSyncExternalStore } = require("react")
const { Button, Checkbox, IconArchiveOutlineRegular, IconCheckOutlineRegular, IconTrashOutlineRegular, MenuItemButton, Modal } = require("@deepseek-ai/dsh-client-ui-primitives")

/** Cordis plugin id; also the module id this file registers under. */
const name = 'session-backup'
/** Locale namespace; every dictionary key below lives in it. */
const NS = 'dsh-session-backup'
/** Document-relative form of the Host routes, as session-log-export does it. */
const ROUTE = '/api/session.backup'.slice(1)
const DELETION_SCOPES = Object.freeze(['session', 'generated', 'attachments', 'all'])

function normalizedDeletionScope(value) {
  return DELETION_SCOPES.includes(value) ? value : 'session'
}

function backupManagerBusy(state) {
  return state.removeBusy || state.restoreBusy || state.cleanupSaving || state.cleanupRemovalBusy || Boolean(state.operationBusy) || Boolean(state.verificationBusy) || Boolean(state.backupBatchBusy) || state.backupHealthLoading === true
}

function cleanupFileViewActive(state) {
  return state.dialog === 'backups' && state.backupView === 'files'
}

const zh = {
  'footer.select': '多选',
  'footer.exit': '退出多选',
  'footer.backups': '备份',
  'footer.cleanup': '清理设置',
  'cleanup.viewFiles': '文件明细',
  'cleanup.viewSettings': '清理设置',
  'cleanup.viewLabel': '切换文件明细或清理设置',
  'cleanup.rules': '范围与保护规则',
  'cleanup.filesScopeShort': '已备份且安全的生成源文件可清理，备份副本保留可恢复。记录大小不代表可释放空间。',
  'cleanup.sessionId': '会话标识：{id}',
  'cleanup.artifactHint': '此设置仅用于重试待清理项目，不控制会话或备份删除；删除范围请在各自的删除确认中选择。删除源文件后备份内副本仍保留，恢复会话时还原；删除备份才移除该备份副本。旧备份未包含文件副本时继续保护源文件。',
  'cleanup.attachmentHint': '仅回收不再被会话或备份引用的上传副本，不影响原件。',
  'cleanup.filesTitle': '按会话查看文件',
  'cleanup.fileDiagnostics': '查看检查详情（技术原因）',
  'cleanup.filesMore': '显示更多（剩余 {count} 项）',
  'cleanup.filesScope': '列出已登记临时产物、待回收上传副本，以及会话或备份的 deliverables/presented 交付记录中的实体文件。已备份且通过安全检查的生成源文件可勾选删除；未备份、已变更或不安全的生成源文件保持只读。删除源文件后备份内副本仍保留，恢复会话时还原；删除备份才移除该备份副本。不扫描工作区或历史孤儿，缺少交付记录时无法枚举所有 shell 生成文件。大小为记录大小，不是可释放空间；共享上传可能出现在多个会话中。展开会话后才检查文件和当前引用。',
  'cleanup.filesEmpty': '目前没有已登记文件、待回收上传副本或已记录的交付文件；不代表磁盘上没有其他文件。',
  'cleanup.filesLoading': '正在读取文件清单…',
  'cleanup.filesChecking': '正在检查此会话的文件、内容完整性和引用…',
  'cleanup.filesRefresh': '刷新文件清单',
  'cleanup.filesSummary': '{count} 项 · 记录大小 {bytes}',
  'cleanup.filesNoTitle': '未命名或已删除的会话',
  'cleanup.filesGone': '此会话当前没有可列出的文件记录。',
  'cleanup.fileKind.artifact': '已登记临时产物',
  'cleanup.fileKind.delivered': '实体交付文件',
  'cleanup.deliveredHint': '此项只读，不可勾选删除；有效文件仍可打开和定位。',
  'cleanup.deliveredErrors': '有 {count} 个会话的交付记录无法读取；不影响已登记副本的安全删除：',
  'cleanup.fileStatus.backed-up': '已有备份副本，可删除源文件',
  'cleanup.fileStatus.backup-only': '源文件已清理，仅保留备份副本（只读）',
  'cleanup.fileStatus.changed': '源文件内容已变化，保留（只读）',
  'cleanup.fileStatus.external': '未备份的生成源文件，只读查看，不自动删除',
  'cleanup.fileKind.image': '上传图片副本',
  'cleanup.fileKind.file': '上传文件副本',
  'cleanup.fileStatus.registered': '已登记，尚未进入清理队列',
  'cleanup.fileStatus.pending': '待清理候选；重试时再次检查',
  'cleanup.fileStatus.referenced': '仍被会话或备份引用，保留',
  'cleanup.fileStatus.deferred': '本次运行期间曾使用，暂缓',
  'cleanup.fileStatus.restart-required': '观察器启用过晚，需重启 Host',
  'cleanup.fileStatus.unverified': '暂时无法确认回收条件，保留',
  'cleanup.fileStatus.missing': '文件已不存在',
  'cleanup.fileStatus.unsafe': '文件已变化或未通过安全检查，保留',
  'cleanup.fileStatus.unknown': '状态未确认',
  'cleanup.fileUnnamed': '未记录原始名称 · {hash}',
  'cleanup.filePaths': '文件路径（点击选择打开方式）',
  'cleanup.openChoices': '打开方式',
  'cleanup.openHost': '打开目标：运行 DSH 的主机 {name}，不是浏览器所在设备。',
  'cleanup.openUnavailable': '此 Host 未提供桌面打开能力；仍可复制路径。',
  'cleanup.openReveal': '在文件管理器中定位',
  'cleanup.openFinder': '在 Finder 中定位',
  'cleanup.openDefault': '用系统默认应用打开',
  'cleanup.openCopy': '复制完整路径',
  'cleanup.openBusy': '正在处理…',
  'cleanup.opened': '已交给主机应用打开。',
  'cleanup.revealed': '已请求在主机文件管理器中定位。',
  'cleanup.copied': '已复制完整路径。',
  'cleanup.copyFailed': '复制失败，请选中路径手动复制。',
  'cleanup.openError': '操作失败：{message}',
  'cleanup.filesError': '清单读取失败：{message}',
  'cleanup.title': '会话文件清理',
  'cleanup.description': '这些设置仅用于重试待清理项目，不控制会话或备份删除；删除范围由各自的删除确认选项决定。生成内容包括已有完整备份的明确交付文件、有可验证原生创建记录的文件及其归属空文件夹，以及登记临时文件，不扫描整个工作区。删除源文件后备份内副本仍保留，恢复会话时还原；删除备份才移除该备份副本。未备份、共享、已变更或无法确认安全/归属的内容会保留；预存文件夹、无归属证据的工作区内容和上传原件不受影响。',
  'cleanup.enabled': '重试清理时回收有归属证据的生成内容和登记临时文件',
  'cleanup.attachmentsEnabled': '重试清理时回收上传图片和文件副本',
  'cleanup.attachmentsDescription': '仅回收已登记的上传副本，不影响原件，也不会扫描历史孤儿文件。此设置仅用于重试待清理项目，不控制会话或备份删除；删除范围请在各自的删除确认中选择。仍被备份或其他会话引用的副本会保留；当前 Host 运行期间正在处理或已被使用过的副本会暂缓到 Host 完全重启后再试。若观察器启用过晚，单纯重试无效，需先更新插件并重启 Host。',
  'cleanup.loading': '正在读取设置…',
  'cleanup.saving': '正在保存…',
  'cleanup.default': '两个开关默认关闭、独立保存，仅用于重试待清理文件。会话和备份删除范围由各自的删除确认选项决定。',
  'cleanup.readOnly': '当前配置无法在此保存，请在插件配置中分别设置 cleanupOnDelete 和 cleanupAttachmentsOnDelete。',
  'cleanup.pending': '有 {count} 个会话的临时文件等待清理重试。',
  'cleanup.pendingErrors': '有 {count} 个临时文件清理账本无法读取：',
  'cleanup.attachmentPending': '有 {count} 个会话的上传文件副本等待回收重试。',
  'cleanup.attachmentPendingErrors': '有 {count} 个上传文件候选清单无法读取：',
  'cleanup.pendingError': '{sessionId}：{reason}',
  'cleanup.selectFile': '选择此文件',
  'cleanup.selectSession': '选择此会话全部已加载的可清理文件',
  'cleanup.selectedCount': '已选择 {count} 个文件',
  'cleanup.removeSelected': '删除已选文件',
  'cleanup.clearSelection': '取消选择',
  'cleanup.removeAll': '删除全部可清理文件',
  'cleanup.removePreviewTitle': '确认删除文件',
  'cleanup.removePreviewDescription': '主机已冻结这次删除预览；确认后将删除可安全回收的源文件。删除源文件后备份内副本仍保留，恢复会话时还原；删除备份才移除该备份副本。',
  'cleanup.removePreviewScopeSelected': '范围：已选文件',
  'cleanup.removePreviewScopeAll': '范围：全部可清理源文件（包括未展开的会话，不含只读文件和备份内副本）',
  'cleanup.removePreviewFiles': '本次涉及 {count} 个文件（{bytes}）。',
  'cleanup.removePreviewNames': '文件名称',
  'cleanup.removeWarning': '所列源文件将从当前位置删除。仍被引用、受保护、已变化或检查失败的文件会保留，并在结果中明确列出。上传原件不受影响。',
  'cleanup.removeAcknowledge': '我已核对本次清单，并确认删除所列源文件。',
  'cleanup.removeCancel': '取消',
  'cleanup.removeConfirm': '确认永久删除',
  'cleanup.removeBusy': '正在删除，请勿关闭此窗口…',
  'cleanup.removeError': '删除预览或确认失败：{message}',
  'cleanup.removeResult': '删除结果',
  'cleanup.removeResultRemoved': '已删除 {count} 个文件（{bytes}）。',
  'cleanup.removeResultRetained': '保留或未确认删除 {count} 项，详见文件状态与原因。',
  'cleanup.removeResultFailed': '发生 {count} 项删除或登记更新失败，请查看原因。',
  'cleanup.removeResultFailure': '{id}：{reason}',
  'cleanup.removeResultRetry': '请修复原因后重新打开文件明细并再次预览。',
  'cleanup.removeResultEmpty': '没有文件被删除；保留和失败项见上方说明。',
  'cleanup.retry': '重试待清理文件',
  'cleanup.saved': '已保存',
  'cleanup.none': '没有待清理文件。',
  'cleanup.done': '重试完成：已回收 {count} 个文件或文件夹。仍保留的项目见下方说明。',
  'cleanup.partial': '部分文件清理失败；未能确认安全的文件已保留。原因：{message}。修复原因后可重试。',
  'status.deletedCleanupPending': '会话已删除；部分文件清理失败，可在「文件清理」中查看并重试。',
  'status.deletedOneCleaned': '已删除「{title}」，清理了 {count} 个文件或文件夹',
  'status.deletedManyCleaned': '已删除 {count} 个会话，清理了 {files} 个文件或文件夹',
  'status.attachmentsCleaned': '已回收 {count} 个上传文件副本（{bytes}）。',
  'status.attachmentsMissing': '{count} 个上传副本已不存在，不计入保留或回收。',
  'status.deleteCleanupChanged': '会话 {sessionId} 已删除；执行期间文件清单或状态变化，已跳过本次全部附加文件清理，未确认保留数量。原因：{message}',
  'status.attachmentsRetained': '有 {count} 个上传副本未回收，可能仍被备份或其他会话引用；原件不受影响。这是正常保留，不是清理失败。',
  'status.attachmentsDeferred': '其中 {count} 个副本因本次 Host 运行期间仍在处理或曾被使用而暂缓。文件已保留；Host 完全退出并重新启动后可重试。',
  'status.attachmentsRestartRequired': '其中 {count} 个副本因观察器在 Web 服务启动后才启用而暂缓。文件已保留；单纯重试无效，请更新插件并完整重启 Host 后再试。',
  'status.attachmentsFailed': '{count} 项上传副本检查或回收失败，清理结果未确认。原因：{message}。修复原因后可重试。',
  'footer.count': '已选 {count} 个',
  'footer.backupSelected': '备份选中',
  'footer.deleteSelected': '删除选中',
  'footer.clear': '清空',
  'row.toggle': '选择此会话',
  'menu.select': '加入选择',
  'menu.deselect': '移出选择',
  'menu.backup': '立即备份',
  'dialog.delete.title': '删除选中的会话？',
  'dialog.delete.description': '将删除选中的 {count} 个会话，运行中的会话会跳过。删除前自动备份，可在「备份」中恢复。',
  'deleteScope.legend': '同时清理（可选）',
  'deleteScope.count': '（{count} 项）',
  'deleteScope.unknown': '（未确认）',
  'deleteScope.attachmentsOption': '清理上传附件副本',
  'deleteScope.attachmentsOptionDesc': '保留上传原件；被引用的副本保留。',
  'deleteScope.generatedOption': '清理生成文件',
  'deleteScope.generatedOptionDesc': '共享、已变化或无法确认安全的文件保留。',
  'deleteScope.action.session': '删除会话',
  'deleteScope.action.generated': '删除会话并清理文件',
  'deleteScope.action.attachments': '删除会话并清理副本',
  'deleteScope.action.all': '删除会话并清理文件',
  'deleteScope.action.files': '删除会话并清理 {count} 项',
  'deleteScope.stopPrefix': '停止并',
  'deleteScope.batchAction': '删除 {count} 个会话',
  'deleteScope.batchFilesAction': '删除 {count} 个会话并清理 {files} 项',
  'deleteImpact.title': '关联文件',
  'deleteImpact.partial': '文件检查未完成，可仅删除会话。',
  'deleteImpact.reason.verify-at-execution': '备份后核验，通过才清理。',
  'deleteImpact.reason.generated-directory': '仅移除本会话创建的空文件夹。',
  'deleteImpact.reason.final-backup-reference': '恢复备份仍引用此副本，本次保留。',
  'deleteImpact.reason.upload-reference-checks': '仍须检查引用和使用状态。',
  'deleteImpact.reason.user-input': '用户原件，保留。',
  'deleteImpact.reason.outside-owned-workspace': '不属于本会话可清理范围，保留。',
  'deleteImpact.reason.read-only-source': '只读文件，保留。',
  'deleteImpact.reason.original-missing': '原文件已不存在。',
  'deleteImpact.reason.source-unverified': '尚未确认安全，保留。',
  'deleteImpact.reason.upload-unverified': '附件检查未完成，保留。',
  'deleteImpact.loading': '正在检查关联文件…',
  'deleteImpact.notLoaded': '文件尚未检查，可仅删除会话。',
  'deleteImpact.retry': '重新检查',
  'deleteImpact.changed': '文件预览已变化或过期，请重新检查后确认。',
  'deleteImpact.batchChanged': '文件预览已变化，批量删除已暂停。请重新检查剩余会话。',
  'deleteImpact.files': '查看文件（{count} 项）',
  'deleteImpact.more': '显示更多（剩余 {count} 项）',
  'deleteImpact.source.attachments': '上传附件副本',
  'deleteImpact.source.artifacts': '已登记生成对象',
  'deleteImpact.source.delivered': '工作目录中的生成文件',
  'deleteImpact.source.generated': '本会话创建的文件或空文件夹',
  'deleteImpact.source.unknown': '来源未确认',
  'deleteImpact.decision.candidate': '核验后清理',
  'deleteImpact.decision.retained': '本次保留',
  'deleteImpact.decision.unselected': '保留（未勾选）',
  'deleteImpact.decision.missing': '文件已不存在',
  'deleteImpact.decision.unknown': '未确认，保留',
  'deleteImpact.blocked': '所选文件未能确认，请取消勾选或重新检查。',
  'deleteImpact.backupRemoval': '此备份及其中全部快照会删除；原位置文件只按下列范围尝试清理。删除快照不等于已回收原位置文件。',
  'deleteScope.session': '仅删除会话',
  'deleteScope.sessionDesc': '不处理生成文件或上传附件。',
  'deleteScope.generated': '删除会话及生成内容',
  'deleteScope.generatedDesc': '生成内容仅指可验证归属本会话的生成项目、文件及文件夹；共享、已变更或无法确认归属的内容会保留并说明原因。',
  'deleteScope.attachments': '删除会话、上传附件',
  'deleteScope.attachmentsDesc': '保留生成项目、文件及文件夹；仅处理 DSH 保存的上传附件副本，不删除本地上传原件。仍被备份引用的副本会保留，移除最后一份引用备份后才可按清理设置回收。',
  'deleteScope.all': '删除会话、上传附件及生成内容',
  'deleteScope.allDesc': '额外处理 DSH 保存的上传附件副本，不删除本地上传原件；仍被备份引用的副本会保留，移除最后一份引用备份后才可按清理设置回收。生成内容仅限可验证归属本会话的生成项目、文件及文件夹；共享、已变更或无法确认安全/归属的项目会保留并说明原因。',
  'dialog.delete.confirm': '删除',
  'dialog.delete.cancel': '取消',
  'dialog.backups.title': '会话备份',
  'dialog.backups.viewBackups': '备份记录',
  'dialog.backups.viewLabel': '切换备份记录、文件明细或操作记录',
  'dialog.backups.viewOperations': '操作记录',
  'dialog.backups.keepBackup': '恢复后保留这份备份',
  'dialog.backups.verify': '验证备份',
  'dialog.backups.verifying': '正在验证…',
  'dialog.backups.select': '选择「{title}」',
  'dialog.backups.selectAll': '全选',
  'dialog.backups.selected': '已选择 {count} 份备份',
  'dialog.backups.clearSelection': '取消选择',
  'dialog.backups.removeSelected': '删除所选',
  'dialog.backups.batchRemoveTitle': '删除所选 {count} 份备份？',
  'dialog.backups.batchRemoveConfirm': '删除 {count} 份备份',
  'dialog.backups.batchProgress.prepare': '读取清单 {done}/{total}…',
  'dialog.backups.batchProgress.remove': '删除备份 {done}/{total}…',
  'dialog.backups.selectionChanged': '备份列表已变化，请重新选择。',
  'dialog.backups.batchResult.remove': '删除完成：成功 {succeeded} 份，失败 {failed} 份',
  'dialog.backups.batchResult.prepare': '清单读取完成：可确认 {succeeded} 份，读取失败 {failed} 份',
  'dialog.backups.batchResult.details': '查看逐项结果（{count}）',
  'dialog.backups.batchResult.removed': '已删除',
  'dialog.backups.batchResult.failed': '失败：{message}',
  'dialog.backups.removalDetails': '查看关联文件',
  'dialog.backups.healthScan': '扫描备份库',
  'dialog.backups.healthScanning': '正在扫描并校验备份…',
  'dialog.backups.healthAnnounced': '扫描完成：{status}，检查 {count} 份备份',
  'dialog.backups.healthNote': '只读校验全部备份，不会修改或删除文件；备份库较大时可能需要一些时间。',
  'dialog.backups.healthStatus.empty': '备份库为空',
  'dialog.backups.healthStatus.healthy': '全部备份校验通过',
  'dialog.backups.healthStatus.limited': '扫描完成，但部分内容无法完整核验',
  'dialog.backups.healthStatus.invalid': '发现损坏或不安全条目',
  'dialog.backups.healthStatus.unavailable': '备份库不可读取',
  'dialog.backups.healthRoot.present': '备份目录可读取',
  'dialog.backups.healthRoot.absent': '备份目录尚不存在',
  'dialog.backups.healthStat.discovered': '备份',
  'dialog.backups.healthStat.healthy': '通过',
  'dialog.backups.healthStat.limited': '有限核验',
  'dialog.backups.healthStat.invalid': '异常',
  'dialog.backups.healthStat.unreadable': '不可读',
  'dialog.backups.healthDetails': '查看扫描明细（{count}）',
  'dialog.backups.healthDetailsMeta': '暂存项 {pending} · 问题 {issues}',
  'dialog.backups.healthChecked': '扫描时间：{time}',
  'dialog.backups.healthBackup': '{path} · {status}',
  'dialog.backups.healthIssue': '{path} · {kind}：{reason}',
  'dialog.backups.healthMore': '另有 {count} 条异常未展开。',
  'verification.healthy': '验证通过',
  'verification.invalid': '验证未通过',
  'verification.limited': '仅能验证部分内容',
  'verification.unverified': '未验证',
  'verification.legacy': '旧版备份未提供此清单',
  'verification.summary': '{status} · {time}',
  'verification.details': '查看校验明细（{count}）',
  'verification.error': '验证失败：{message}',
  'verification.part.logs': '会话日志',
  'verification.part.generated': '生成文件',
  'verification.part.artifacts': '登记对象',
  'verification.part.attachments': '上传附件副本',
  'operations.loading': '正在读取操作记录…',
  'operations.empty': '还没有可读取的操作记录。',
  'operations.refresh': '刷新操作记录',
  'operations.error': '操作记录读取失败：{message}',
  'operations.recordError': '有操作记录无法读取：{message}',
  'operations.kind.create': '备份会话',
  'operations.kind.delete': '删除会话',
  'operations.kind.restore': '恢复备份',
  'operations.kind.remove': '删除备份',
  'operations.status.running': '尚未确认完成',
  'operations.status.completed': '已完成',
  'operations.status.failed': '发生错误',
  'operations.id': '操作编号：{id}',
  'operations.stage': '最后阶段：{stage}',
  'operations.check': '核验当前状态',
  'operations.checking': '正在核验…',
  'operations.retryCaches': '重试缓存清理',
  'operations.retryAttachment': '重试工作区登记',
  'operations.recoverBackup': '恢复上一份备份',
  'operations.retrying': '正在重试…',
  'operations.retryHint': '仅重试这里列出的后续步骤，文件删除范围不会扩大。',
  'operations.actionError': '核验或重试失败：{message}',
  'operations.failureId': '可在备份窗口的操作记录中核对，操作编号：{id}',
  'operations.recordingWarning': '操作已完成，但操作记录未保存：{message}。操作编号：{id}',
  'operations.stage.backup-capturing': '读取并复制备份内容',
  'operations.stage.backup-reused': '复用内容一致的备份',
  'operations.stage.backup-publishing': '准备保存新备份',
  'operations.stage.backup-previous-staged': '已暂存上一份备份',
  'operations.stage.backup-published': '新备份已保存',
  'operations.stage.delete-inspected': '已检查会话状态',
  'operations.stage.delete-stopping': '正在停止会话活动',
  'operations.stage.delete-final-backup-complete': '最终备份已保存',
  'operations.stage.delete-removing-log': '正在删除会话日志',
  'operations.stage.delete-log-removed': '会话日志已删除',
  'operations.stage.delete-caches-complete': '后续缓存检查已结束',
  'operations.stage.restore-validated': '备份内容已核验',
  'operations.stage.restore-files-starting': '开始恢复文件',
  'operations.stage.restore-log-created': '已建立恢复目录',
  'operations.stage.restore-log-complete': '会话日志已恢复',
  'operations.stage.restore-attached': '工作区登记已处理',
  'operations.stage.remove-backup-starting': '开始移除备份',
  'operations.stage.remove-backup-complete': '备份已移除',
  'operations.authorization': '本次授权：{details}',
  'operations.stopActivity': '停止会话活动',
  'operations.keepBackup': '恢复后保留备份',
  'operations.consumeBackup': '恢复后移除备份',
  'dialog.backups.empty': '还没有备份。删除会话时会自动备份，也可以勾选会话后点「备份选中」。',
  'dialog.backups.loading': '正在读取备份…',
  'dialog.backups.restore': '恢复',
  'dialog.backups.remove': '删除备份',
  'dialog.backups.removeConfirm': '确认删除',
  'dialog.backups.removeTitle': '删除备份「{title}」？',
  'dialog.backups.removeDescription': '备份及其中快照将永久删除。',
  'dialog.backups.removing': '正在删除备份…',
  'dialog.backups.restoring': '正在恢复…',
  'dialog.backups.version': '备份 v{version}',
  'dialog.backups.metadata': '备份详情',
  'dialog.backups.versionUnknown': '备份版本未知',
  'dialog.backups.generatedPayload': '含生成内容快照清单',
  'dialog.backups.artifactPayload': '含登记对象快照清单',
  'dialog.backups.attachmentPayload': '含上传附件实体快照清单',
  'dialog.backups.attachmentMissing': '未声明上传附件实体快照，恢复时会检查必需清单',
  'dialog.backups.attachmentReferences': '旧版上传附件仅有引用，未包含附件实体快照',
  'dialog.backups.noPayload': '未声明文件快照；旧版恢复可能仅限会话日志',
  'dialog.backups.payloadUnknown': '文件快照信息不可用',
  'dialog.backups.payloadUnchecked': '以上为备份清单声明，尚未完整验证文件；恢复时会检查。',
  'backupFiles.title': '备份文件清单',
  'backupFiles.loading': '读取文件清单…',
  'backupFiles.loadFailed': '无法读取清单：{message}。请重试后再确认。',
  'backupFiles.retry': '重试',
  'backupFiles.unavailable': '旧备份无文件清单，无法判断关联文件；仍会删除备份及快照。',
  'backupFiles.partial': '缺少部分类别清单；相关项目显示为“无法判断”。',
  'backupFiles.group.generated': '生成文件与文件夹',
  'backupFiles.group.artifacts': '登记对象',
  'backupFiles.group.attachments': '上传副本（不含原件）',
  'backupFiles.kind.file': '文件',
  'backupFiles.kind.directory': '文件夹',
  'backupFiles.kind.artifact': '登记对象',
  'backupFiles.kind.image': '上传图片副本',
  'backupFiles.unnamed': '未记录名称',
  'backupFiles.tryClean': '尝试清理',
  'backupFiles.retain': '保留（范围外）',
  'backupFiles.notIncluded': '保留（快照未收录）',
  'backupFiles.unknown': '无法判断（缺少清单）',
  'backupFiles.empty': '该类别为空。',
  'backupFiles.categoryTruncated': '共 {count} 项，超出显示上限。',
  'backupFiles.truncated': '共 {count} 项，仅显示前 {shown} 项。',
  'backupFiles.moreNames': '另有 {count} 个名称',
  'backupDeleteScope.legend': '是否同时清理原位置文件',
  'backupDeleteScope.base': '固定操作：删除此备份及其中全部快照；这些归档副本不受下方勾选影响。',
  'backupDeleteScope.attachmentsOption': '同时尝试清理上传附件副本',
  'backupDeleteScope.attachmentsOptionDesc': '仅处理 DSH 保存的副本。活会话、其他会话或备份仍引用时保留；本机原件不动。',
  'backupDeleteScope.generatedOption': '同时尝试清理生成文件',
  'backupDeleteScope.generatedOptionDesc': '涉及原位置的实际文件与登记对象；原会话仍存在、共享、已变化或安全状态未确认时保留。',
  'backupDeleteScope.selection.session': '本次只删除此备份及快照，原位置文件保留。',
  'backupDeleteScope.selection.generated': '本次删除此备份及快照，并尝试清理原位置生成内容。',
  'backupDeleteScope.selection.attachments': '本次删除此备份及快照，并尝试清理上传附件副本。',
  'backupDeleteScope.selection.all': '本次删除此备份及快照，并分别尝试清理原位置生成内容和上传附件副本。',
  'backupDeleteScope.action.session': '删除此备份',
  'backupDeleteScope.action.generated': '删除备份并尝试清理生成文件',
  'backupDeleteScope.action.attachments': '删除备份并尝试清理附件副本',
  'backupDeleteScope.action.all': '删除备份并尝试清理所选文件',
  'backupDeleteScope.session': '仅备份',
  'backupDeleteScope.sessionDesc': '只删除备份及快照，不处理关联文件。',
  'backupDeleteScope.generated': '备份及生成内容',
  'backupDeleteScope.generatedDesc': '另尝试清理生成文件和登记对象；被引用、已变更或不安全的会保留。',
  'backupDeleteScope.attachments': '备份及上传附件',
  'backupDeleteScope.attachmentsDesc': '另尝试清理上传副本；不删原件，被引用副本会保留。',
  'backupDeleteScope.all': '备份、上传附件及生成内容',
  'backupDeleteScope.allDesc': '尝试清理生成内容和上传副本；被引用、已变更或不安全的会保留，不删原件。',
  'dialog.backups.notRestorable': '缺少清单，无法恢复',
  'dialog.backups.inconsistent': '有 {count} 个文件在复制时仍在写入',
  'dialog.close': '关闭',
  'error.title': '操作失败',
  'error.dismiss': '知道了',
  'status.backupCreated': '已备份 {count} 个会话',
  'status.backupOneReused': '内容与已有备份一致，未重复备份',
  'status.backupUpdated': '已更新现有备份，未新增副本',
  'status.backupManyReused': '这 {count} 个会话都已有一致的备份，未重复写入',
  'status.backupBeforeDelete': '已备份「{title}」',
  'status.backupReusedDelete': '已有内容相同的备份，未重复备份「{title}」',
  'status.deleted': '已删除 {count} 个会话',
  'status.deletedWithSkipped': '已删除 {deleted} 个会话，{active} 个正在运行的已跳过',
  'status.activeSkipped': '{count} 个会话正在运行，未删除',
  'status.batchDeleteProgress': '已删除 {deleted} 个；{active} 个运行中的会话已跳过；{pending} 个会话待清理；已清理 {files} 个文件或文件夹。',
  'status.deleteWarning': '会话已删除，但后续检查或清理失败：{message}',
  'status.restoreRefreshFailed': '会话已恢复，但备份列表刷新失败：{message}',
  'status.restoreGenerated.restored': '已恢复生成项目、文件或文件夹：{count} 项。',
  'status.restoreGenerated.existing': '已存在且内容相同的生成项目、文件或文件夹：{count} 项。',
  'status.restoreArtifacts.restored': '已恢复登记对象：{count} 项。',
  'status.restoreArtifacts.existing': '已存在且内容相同的登记对象：{count} 项。',
  'status.restoreAttachments.restored': '已恢复 DSH 上传附件副本：{count} 个。',
  'status.restoreAttachments.existing': '已存在且内容相同的 DSH 上传附件副本：{count} 个。',
  'status.restoreAttachmentsLegacy': '旧版备份没有附件实体快照清单，无法保证上传副本可恢复。',
  'status.restored': '已恢复「{title}」，它已重新出现在工作区列表里',
  'status.restoredDone': '已恢复「{title}」，它已重新出现在工作区列表里，本次备份已删除',
  'status.restoredUngrouped': '已恢复「{title}」，它显示在侧栏「未分组」分组下',
  'status.restoredUngroupedDone': '已恢复「{title}」，它显示在侧栏「未分组」分组下，本次备份已删除',
  'status.restoredDetached': '已恢复「{title}」的文件，但没能把它重新挂回工作区：{reason}',
  'status.backupRemoved': '已删除该备份',
  'status.artifactsCleaned': '已回收 {count} 项生成内容（{bytes}）。',
  'status.artifactsMissing': '{count} 项生成内容已不存在，不计入保留或回收。',
  'status.artifactsRetained': '保留 {count} 项生成内容；会话或备份引用、清理未授权或安全条件不满足时不会回收。',
  'status.artifactsFailed': '{count} 项生成内容检查或回收失败，清理结果未确认。原因：{message}。',
  'status.backupCleanupSkipped.persistence': '仍检测到原会话记录，未执行额外文件或缓存清理。',
  'status.backupCleanupSkipped.memory': '仍检测到内存中的会话对象，未执行额外文件或缓存清理。',
  'status.backupCleanupSkipped.directory': '仍检测到原会话日志目录，未执行额外文件或缓存清理。',
  'status.backupCleanupSkipped.backup': '仍有其他备份，未执行额外文件或缓存清理。',
  'status.backupCleanupWarning': '备份已删除，但后续清理检查或操作失败：{message}',
  'status.backupRemoveRefreshFailed': '备份已删除，但备份列表刷新失败：{message}',
  'error.requestFailed': '请求失败：{message}',
  'error.restoreExists': '无法恢复：该会话已经在列表里了（可能已恢复过，或删除没有完成）。需要的话请先彻底删除它，再恢复这份备份。',
  'error.restoreDeleting': '该会话正在删除，请等待删除完成后再恢复备份。',
  'error.deleteFailed': '删除失败：{message}',
  'error.backupBlockedDelete': '备份失败，已取消删除：{message}',
  'menu.deleteOne': '彻底删除…',
  'deleteOne.title': '删除此会话？',
  'deleteOne.stopTitle': '停止并删除此会话？',
  'deleteOne.desc': '将删除“{title}”的会话记录。删除前自动备份，可在「备份」中恢复。',
  'deleteOne.activity': '删除前将停止的工作',
  'deleteOne.action': '删除',
  'deleteOne.stopAction': '停止并删除',
  'deleteOne.pending': '正在删除会话…',
  'deleteOne.leaseBusy': '会话日志仍被占用：可能有正在收尾的运行，或被其它进程持有。已持续等待仍未释放，请稍等几秒后重试。',
  'status.deletedOne': '已删除「{title}」',
}

const en = {
  'footer.select': 'Select',
  'footer.exit': 'Exit select',
  'footer.backups': 'Backups',
  'footer.cleanup': 'Cleanup settings',
  'cleanup.viewFiles': 'File details',
  'cleanup.viewSettings': 'Cleanup settings',
  'cleanup.viewLabel': 'Choose file details or cleanup settings',
  'cleanup.rules': 'Scope and protection rules',
  'cleanup.filesScopeShort': 'Safe, backed-up generated source files can be cleaned up; backup copies remain restorable. Recorded size is not reclaimable space.',
  'cleanup.sessionId': 'Session ID: {id}',
  'cleanup.artifactHint': 'This setting only controls pending cleanup retries; it does not control session or backup deletion. Choose each deletion scope in its own confirmation. Deleting a source file keeps its backup copy for session restoration; deleting that backup removes its copy. Older backups without file copies still protect the source.',
  'cleanup.attachmentHint': 'Only unreferenced uploaded copies are reclaimed; originals are unaffected.',
  'cleanup.filesTitle': 'Files by session',
  'cleanup.fileDiagnostics': 'Inspection details (technical reason)',
  'cleanup.filesMore': 'Show more ({count} remaining)',
  'cleanup.filesScope': 'Lists registered temporary artifacts, queued upload copies, and delivered files from session or backup deliverables/presented records. Backed-up generated source files that pass safety checks can be selected for deletion; unbacked, changed, or unsafe generated sources remain read-only. Deleting a source file keeps its backup copy for session restoration; deleting that backup removes its copy. The workspace and historical orphans are not scanned; without delivery records, all shell-generated files cannot be enumerated. Sizes are recorded sizes, not reclaimable space; shared uploads may appear in multiple sessions. Files and current references are checked only when a session is expanded.',
  'cleanup.filesEmpty': 'No registered files, queued upload copies, or recorded delivered files. Other files may still exist on disk.',
  'cleanup.filesLoading': 'Loading file inventory…',
  'cleanup.filesChecking': 'Checking this session’s files, contents, and references…',
  'cleanup.filesRefresh': 'Refresh files',
  'cleanup.filesSummary': '{count} items · recorded size {bytes}',
  'cleanup.filesNoTitle': 'Untitled or deleted session',
  'cleanup.filesGone': 'This session has no file records to list.',
  'cleanup.fileKind.artifact': 'Registered temporary artifact',
  'cleanup.fileKind.delivered': 'Delivered file',
  'cleanup.deliveredHint': 'This item is read-only and cannot be selected for deletion. Valid files can still be opened or revealed.',
  'cleanup.deliveredErrors': 'Delivery records for {count} sessions could not be read. Safe deletion of registered copies is still available:',
  'cleanup.fileStatus.backed-up': 'Backup copy available; source file can be deleted',
  'cleanup.fileStatus.backup-only': 'Source cleaned up; backup copy only (read-only)',
  'cleanup.fileStatus.changed': 'Source content changed; retained (read-only)',
  'cleanup.fileStatus.external': 'Unbacked generated source; read-only, never automatically deleted',
  'cleanup.fileKind.image': 'Uploaded image copy',
  'cleanup.fileKind.file': 'Uploaded file copy',
  'cleanup.fileStatus.registered': 'Registered, not queued for cleanup',
  'cleanup.fileStatus.pending': 'Cleanup candidate; checked again on retry',
  'cleanup.fileStatus.referenced': 'Referenced by a session or backup; retained',
  'cleanup.fileStatus.deferred': 'Used during this Host run; deferred',
  'cleanup.fileStatus.restart-required': 'Observer started late; restart Host first',
  'cleanup.fileStatus.unverified': 'Cleanup conditions not confirmed; retained',
  'cleanup.fileStatus.missing': 'File no longer exists',
  'cleanup.fileStatus.unsafe': 'File changed or failed safety checks; retained',
  'cleanup.fileStatus.unknown': 'Status not confirmed',
  'cleanup.fileUnnamed': 'Original name not recorded · {hash}',
  'cleanup.filePaths': 'File paths (click to choose how to open)',
  'cleanup.openChoices': 'Open with',
  'cleanup.openHost': 'Opens on the DSH Host {name}, not necessarily on the device running this browser.',
  'cleanup.openUnavailable': 'This Host cannot open desktop files. You can still copy the path.',
  'cleanup.openReveal': 'Show in file manager',
  'cleanup.openFinder': 'Show in Finder',
  'cleanup.openDefault': 'Open with default application',
  'cleanup.openCopy': 'Copy full path',
  'cleanup.openBusy': 'Working…',
  'cleanup.opened': 'Handed to the Host application.',
  'cleanup.revealed': 'Requested reveal in the Host file manager.',
  'cleanup.copied': 'Full path copied.',
  'cleanup.copyFailed': 'Copy failed. Select the path to copy it manually.',
  'cleanup.openError': 'Action failed: {message}',
  'cleanup.filesError': 'Inventory could not be read: {message}',
  'cleanup.title': 'Session file cleanup',
  'cleanup.description': 'These settings only control pending cleanup retries; they do not control session or backup deletion. Choose each deletion scope in its own confirmation. Generated content includes completely backed-up delivered files, files with verified native creation records and their owned empty folders, and registered temporary files. The whole workspace is not scanned. Deleting a source file keeps its backup copy for session restoration; deleting that backup removes its copy. Unbacked, shared, changed, or safety/ownership-unverified content is retained. Pre-existing folders, workspace content without ownership evidence, and upload originals are unaffected.',
  'cleanup.enabled': 'Reclaim evidenced generated content and registered temporary files on cleanup retries',
  'cleanup.attachmentsEnabled': 'Reclaim uploaded image and file copies on cleanup retries',
  'cleanup.attachmentsDescription': 'Only registered upload copies are reclaimed; originals are unaffected and historical orphan files are not scanned. This setting only controls pending cleanup retries; it does not control session or backup deletion. Choose each deletion scope in its own confirmation. Copies still referenced by backups or other sessions remain. Copies used or processed during this Host run are deferred until the Host fully restarts. If the observer started too late, retrying alone will not help; update the plugin and restart the Host.',
  'cleanup.loading': 'Loading settings…',
  'cleanup.saving': 'Saving…',
  'cleanup.default': 'Both settings are off by default and saved independently. They only control pending cleanup retries. Session and backup deletion scopes are selected in their own confirmations.',
  'cleanup.readOnly': 'This profile cannot save configuration here. Set cleanupOnDelete and cleanupAttachmentsOnDelete separately in the plugin configuration.',
  'cleanup.pending': '{count} sessions have temporary files awaiting a cleanup retry.',
  'cleanup.pendingErrors': '{count} temporary-file cleanup ledgers could not be read:',
  'cleanup.attachmentPending': '{count} sessions have uploaded file copies awaiting a cleanup retry.',
  'cleanup.attachmentPendingErrors': '{count} upload candidate inventories could not be read:',
  'cleanup.pendingError': '{sessionId}: {reason}',
  'cleanup.selectFile': 'Select this file',
  'cleanup.selectSession': 'Select all loaded cleanable files in this session',
  'cleanup.selectedCount': '{count} files selected',
  'cleanup.removeSelected': 'Delete selected files',
  'cleanup.clearSelection': 'Clear selection',
  'cleanup.removeAll': 'Delete all cleanable files',
  'cleanup.removePreviewTitle': 'Confirm file deletion',
  'cleanup.removePreviewDescription': 'The Host froze this deletion preview. Confirm to remove source files that pass its safety checks. Deleting a source file keeps its backup copy for session restoration; deleting that backup removes its copy.',
  'cleanup.removePreviewScopeSelected': 'Scope: selected files',
  'cleanup.removePreviewScopeAll': 'Scope: all cleanable source files, including unexpanded sessions and excluding read-only files and backup copies',
  'cleanup.removePreviewFiles': '{count} files in this preview ({bytes}).',
  'cleanup.removePreviewNames': 'File names',
  'cleanup.removeWarning': 'The listed source files will be removed from their current locations. Referenced, protected, changed, or failed-check files remain and are listed in the result. Upload originals are unaffected.',
  'cleanup.removeAcknowledge': 'I have checked this list and confirm deletion of the listed source files.',
  'cleanup.removeCancel': 'Cancel',
  'cleanup.removeConfirm': 'Permanently delete',
  'cleanup.removeBusy': 'Deleting; keep this window open…',
  'cleanup.removeError': 'Preview or confirmation failed: {message}',
  'cleanup.removeResult': 'Deletion result',
  'cleanup.removeResultRemoved': 'Removed {count} files ({bytes}).',
  'cleanup.removeResultRetained': '{count} items retained or not confirmed removed; see their status and reasons.',
  'cleanup.removeResultFailed': '{count} removal or ledger updates failed; check the reasons below.',
  'cleanup.removeResultFailure': '{id}: {reason}',
  'cleanup.removeResultRetry': 'Fix the cause, then reopen file details and preview again.',
  'cleanup.removeResultEmpty': 'No files were removed; retained and failed items are listed above.',
  'cleanup.retry': 'Retry pending cleanup',
  'cleanup.saved': 'Saved',
  'cleanup.none': 'There are no files awaiting cleanup.',
  'cleanup.done': 'Retry complete: reclaimed {count} files or folders. See below for anything retained.',
  'cleanup.partial': 'Some file cleanup failed. Files that could not be verified as safe were kept. Reason: {message}. Fix the cause and retry.',
  'status.deletedCleanupPending': 'Sessions deleted; some file cleanup failed. Review and retry under “File cleanup”.',
  'status.deletedOneCleaned': 'Deleted “{title}” and cleaned up {count} files or folders',
  'status.deletedManyCleaned': 'Deleted {count} sessions and cleaned up {files} files or folders',
  'status.attachmentsCleaned': 'Reclaimed {count} uploaded file copies ({bytes}).',
  'status.attachmentsMissing': '{count} uploaded copies are already missing; not counted as retained or reclaimed.',
  'status.deleteCleanupChanged': 'Session {sessionId} was deleted. Its file list or state changed during execution; all additional cleanup was skipped and retained totals are unverified. Reason: {message}',
  'status.attachmentsRetained': '{count} uploaded copies were not reclaimed because backups or other sessions may still reference them. Originals are unaffected. This is normal retention, not a cleanup failure.',
  'status.attachmentsDeferred': '{count} copies were deferred because they were processed or used during this Host run. The files were kept; retry after the Host fully exits and restarts.',
  'status.attachmentsRestartRequired': '{count} copies were deferred because the observer started after the Web service. The files were kept; retrying alone will not help. Update the plugin and fully restart the Host first.',
  'status.attachmentsFailed': 'Verification or reclamation failed for {count} uploaded-copy items; cleanup is unconfirmed. Reason: {message}. Fix the cause and retry.',
  'footer.count': '{count} selected',
  'footer.backupSelected': 'Back up selected',
  'footer.deleteSelected': 'Delete selected',
  'footer.clear': 'Clear',
  'row.toggle': 'Select this session',
  'menu.select': 'Add to selection',
  'menu.deselect': 'Remove from selection',
  'menu.backup': 'Back up now',
  'dialog.delete.title': 'Delete the selected sessions?',
  'dialog.delete.description': 'Delete {count} selected sessions, skipping running ones. A backup is saved first; restore from Backups.',
  'deleteScope.legend': 'Also clean up (optional)',
  'deleteScope.count': ' ({count} items)',
  'deleteScope.unknown': ' (unverified)',
  'deleteScope.attachmentsOption': 'Clean up uploaded copies',
  'deleteScope.attachmentsOptionDesc': 'Original uploads stay. Referenced copies are kept.',
  'deleteScope.generatedOption': 'Clean up generated files',
  'deleteScope.generatedOptionDesc': 'Shared, changed or unverified files are kept.',
  'deleteScope.action.session': 'Delete session',
  'deleteScope.action.generated': 'Delete session and clean up files',
  'deleteScope.action.attachments': 'Delete session and clean up copies',
  'deleteScope.action.all': 'Delete session and clean up files',
  'deleteScope.action.files': 'Delete session and clean up {count} items',
  'deleteScope.stopPrefix': 'Stop work, then ',
  'deleteScope.batchAction': 'Delete {count} sessions',
  'deleteScope.batchFilesAction': 'Delete {count} sessions and clean up {files} items',
  'deleteImpact.title': 'Associated files',
  'deleteImpact.partial': 'File checks are incomplete. You can delete the session only.',
  'deleteImpact.reason.verify-at-execution': 'Clean up only after backup and verification.',
  'deleteImpact.reason.generated-directory': 'Remove only empty folders created by this session.',
  'deleteImpact.reason.final-backup-reference': 'Kept: the recovery backup still references this copy.',
  'deleteImpact.reason.upload-reference-checks': 'Reference and usage checks still apply.',
  'deleteImpact.reason.user-input': 'Original user file; kept.',
  'deleteImpact.reason.outside-owned-workspace': 'Outside this session’s cleanup scope; kept.',
  'deleteImpact.reason.read-only-source': 'Read-only file; kept.',
  'deleteImpact.reason.original-missing': 'The original file is already missing.',
  'deleteImpact.reason.source-unverified': 'Unverified file; kept.',
  'deleteImpact.reason.upload-unverified': 'Attachment checks are incomplete; kept.',
  'deleteImpact.loading': 'Checking associated files…',
  'deleteImpact.notLoaded': 'Files have not been checked. You can delete the session only.',
  'deleteImpact.retry': 'Check again',
  'deleteImpact.changed': 'The file preview changed or expired. Check again before confirming.',
  'deleteImpact.batchChanged': 'The preview changed; batch deletion paused. Check the remaining sessions again.',
  'deleteImpact.files': 'View files ({count})',
  'deleteImpact.more': 'Show more ({count} remaining)',
  'deleteImpact.source.attachments': 'Uploaded attachment copy',
  'deleteImpact.source.artifacts': 'Registered generated object',
  'deleteImpact.source.delivered': 'Generated workspace file',
  'deleteImpact.source.generated': 'Session-created file or empty directory',
  'deleteImpact.source.unknown': 'Unverified origin',
  'deleteImpact.decision.candidate': 'Clean up after verification',
  'deleteImpact.decision.retained': 'Kept in this operation',
  'deleteImpact.decision.unselected': 'Kept (not selected)',
  'deleteImpact.decision.missing': 'Already missing',
  'deleteImpact.decision.unknown': 'Unverified; kept',
  'deleteImpact.blocked': 'Selected files could not be verified. Uncheck them or check again.',
  'deleteImpact.backupRemoval': 'This backup and all embedded snapshots will be removed. Original-location files are considered only under the selected scope; removing snapshots does not prove original files were reclaimed.',
  'deleteScope.session': 'Session only',
  'deleteScope.sessionDesc': 'Generated files and uploaded copies are not included.',
  'deleteScope.generated': 'Session and generated content',
  'deleteScope.generatedDesc': 'Generated content means only files, folders, or projects verifiably owned by this session. Shared, changed, or ownership-unverified items are retained with a reason.',
  'deleteScope.attachments': 'Session and uploaded attachments',
  'deleteScope.attachmentsDesc': 'Keeps generated projects, files, and folders. Only DSH-stored copies of uploaded attachments are included, not your original local uploads. Backup-referenced copies are retained until the last referring backup is removed, with later cleanup controlled by the cleanup setting.',
  'deleteScope.all': 'Session, uploaded attachments, and generated content',
  'deleteScope.allDesc': 'Also includes DSH-stored copies of uploaded attachments, not your original local uploads. Backup-referenced copies are retained until the last referring backup is removed, with later cleanup controlled by the cleanup setting. Generated content means only files, folders, or projects verifiably owned by this session; shared, changed, or unsafe/unverified items are retained with a reason.',
  'dialog.delete.confirm': 'Delete',
  'dialog.delete.cancel': 'Cancel',
  'dialog.backups.title': 'Session backups',
  'dialog.backups.viewBackups': 'Backup history',
  'dialog.backups.viewLabel': 'Choose backup history, file details, or operation history',
  'dialog.backups.viewOperations': 'Operation history',
  'dialog.backups.keepBackup': 'Keep this backup after restoring',
  'dialog.backups.verify': 'Verify backup',
  'dialog.backups.verifying': 'Verifying…',
  'dialog.backups.select': 'Select “{title}”',
  'dialog.backups.selectAll': 'Select all',
  'dialog.backups.selected': '{count} backups selected',
  'dialog.backups.clearSelection': 'Clear selection',
  'dialog.backups.removeSelected': 'Delete selected',
  'dialog.backups.batchRemoveTitle': 'Delete {count} selected backups?',
  'dialog.backups.batchRemoveConfirm': 'Delete {count} backups',
  'dialog.backups.batchProgress.prepare': 'Reading lists {done}/{total}…',
  'dialog.backups.batchProgress.remove': 'Deleting backups {done}/{total}…',
  'dialog.backups.selectionChanged': 'The backup list changed. Select backups again.',
  'dialog.backups.batchResult.remove': 'Deletion complete: {succeeded} succeeded, {failed} failed',
  'dialog.backups.batchResult.prepare': 'List read complete: {succeeded} ready, {failed} unreadable',
  'dialog.backups.batchResult.details': 'View individual results ({count})',
  'dialog.backups.batchResult.removed': 'Deleted',
  'dialog.backups.batchResult.failed': 'Failed: {message}',
  'dialog.backups.removalDetails': 'View associated files',
  'dialog.backups.healthScan': 'Scan backup library',
  'dialog.backups.healthScanning': 'Scanning and verifying backups…',
  'dialog.backups.healthAnnounced': 'Scan complete: {status}, {count} backups checked',
  'dialog.backups.healthNote': 'Read-only verification of all backups; large libraries may take time.',
  'dialog.backups.healthStatus.empty': 'Backup library is empty',
  'dialog.backups.healthStatus.healthy': 'All backups passed verification',
  'dialog.backups.healthStatus.limited': 'Scan completed with items that could not be fully verified',
  'dialog.backups.healthStatus.invalid': 'Damaged or unsafe entries found',
  'dialog.backups.healthStatus.unavailable': 'Backup library is unavailable',
  'dialog.backups.healthRoot.present': 'Backup directory is readable',
  'dialog.backups.healthRoot.absent': 'Backup directory does not exist yet',
  'dialog.backups.healthStat.discovered': 'Backups',
  'dialog.backups.healthStat.healthy': 'Passed',
  'dialog.backups.healthStat.limited': 'Limited',
  'dialog.backups.healthStat.invalid': 'Invalid',
  'dialog.backups.healthStat.unreadable': 'Unreadable',
  'dialog.backups.healthDetails': 'View scan details ({count})',
  'dialog.backups.healthDetailsMeta': '{pending} staged entries · {issues} findings',
  'dialog.backups.healthChecked': 'Scanned at {time}',
  'dialog.backups.healthBackup': '{path} · {status}',
  'dialog.backups.healthIssue': '{path} · {kind}: {reason}',
  'dialog.backups.healthMore': '{count} additional findings are not expanded.',
  'verification.healthy': 'Verification passed',
  'verification.invalid': 'Verification failed',
  'verification.limited': 'Only partially verifiable',
  'verification.unverified': 'Not verified',
  'verification.legacy': 'This legacy backup does not include this manifest',
  'verification.summary': '{status} · {time}',
  'verification.details': 'View verification details ({count})',
  'verification.error': 'Verification failed: {message}',
  'verification.part.logs': 'Session logs',
  'verification.part.generated': 'Generated files',
  'verification.part.artifacts': 'Registered objects',
  'verification.part.attachments': 'Uploaded attachment copies',
  'operations.loading': 'Loading operation history…',
  'operations.empty': 'No readable operation records yet.',
  'operations.refresh': 'Refresh operation history',
  'operations.error': 'Could not load operation history: {message}',
  'operations.recordError': 'An operation record could not be read: {message}',
  'operations.kind.create': 'Back up session',
  'operations.kind.delete': 'Delete session',
  'operations.kind.restore': 'Restore backup',
  'operations.kind.remove': 'Delete backup',
  'operations.status.running': 'Completion not confirmed',
  'operations.status.completed': 'Completed',
  'operations.status.failed': 'Error reported',
  'operations.id': 'Operation ID: {id}',
  'operations.stage': 'Last stage: {stage}',
  'operations.check': 'Check current state',
  'operations.checking': 'Checking…',
  'operations.retryCaches': 'Retry cache cleanup',
  'operations.retryAttachment': 'Retry workspace registration',
  'operations.recoverBackup': 'Recover previous backup',
  'operations.retrying': 'Retrying…',
  'operations.retryHint': 'Retry only the listed follow-up steps without expanding file deletion.',
  'operations.actionError': 'Check or retry failed: {message}',
  'operations.failureId': 'Check this operation in the backup window’s operation history. Operation ID: {id}',
  'operations.recordingWarning': 'The operation completed, but its record could not be saved: {message}. Operation ID: {id}',
  'operations.stage.backup-capturing': 'Reading and copying backup contents',
  'operations.stage.backup-reused': 'Reused an identical backup',
  'operations.stage.backup-publishing': 'Preparing to save the new backup',
  'operations.stage.backup-previous-staged': 'Previous backup staged',
  'operations.stage.backup-published': 'New backup saved',
  'operations.stage.delete-inspected': 'Session state checked',
  'operations.stage.delete-stopping': 'Stopping session activity',
  'operations.stage.delete-final-backup-complete': 'Final backup saved',
  'operations.stage.delete-removing-log': 'Removing the session log',
  'operations.stage.delete-log-removed': 'Session log removed',
  'operations.stage.delete-caches-complete': 'Follow-up cache checks finished',
  'operations.stage.restore-validated': 'Backup contents checked',
  'operations.stage.restore-files-starting': 'Starting file restoration',
  'operations.stage.restore-log-created': 'Restore directory created',
  'operations.stage.restore-log-complete': 'Session log restored',
  'operations.stage.restore-attached': 'Workspace registration handled',
  'operations.stage.remove-backup-starting': 'Starting backup removal',
  'operations.stage.remove-backup-complete': 'Backup removed',
  'operations.authorization': 'Authorized scope: {details}',
  'operations.stopActivity': 'stop session activity',
  'operations.keepBackup': 'keep backup after restore',
  'operations.consumeBackup': 'remove backup after restore',
  'dialog.backups.empty': 'No backups yet. Deleting a session backs it up first; you can also select sessions and press “Back up selected”.',
  'dialog.backups.loading': 'Loading backups…',
  'dialog.backups.restore': 'Restore',
  'dialog.backups.remove': 'Delete backup',
  'dialog.backups.removeConfirm': 'Confirm delete',
  'dialog.backups.removeTitle': 'Delete backup “{title}”?',
  'dialog.backups.removeDescription': 'Permanently deletes the backup and its snapshots.',
  'dialog.backups.removing': 'Deleting backup…',
  'dialog.backups.restoring': 'Restoring…',
  'dialog.backups.version': 'Backup v{version}',
  'dialog.backups.metadata': 'Backup details',
  'dialog.backups.versionUnknown': 'Backup version unknown',
  'dialog.backups.generatedPayload': 'Generated-content snapshots declared',
  'dialog.backups.artifactPayload': 'Registered-file snapshots declared',
  'dialog.backups.attachmentPayload': 'Upload attachment snapshots declared',
  'dialog.backups.attachmentMissing': 'Upload attachment snapshots not declared; required manifests are checked during restore',
  'dialog.backups.attachmentReferences': 'Legacy uploads are references only; attachment snapshots were not included',
  'dialog.backups.noPayload': 'No file snapshots declared; legacy restoration may be limited to the session log',
  'dialog.backups.payloadUnknown': 'File snapshot information unavailable',
  'dialog.backups.payloadUnchecked': 'These are manifest declarations, not full file validation. Files are checked during restore.',
  'backupFiles.title': 'Backup file list',
  'backupFiles.loading': 'Loading file list…',
  'backupFiles.loadFailed': 'Could not read the list: {message}. Retry before confirming.',
  'backupFiles.retry': 'Retry',
  'backupFiles.unavailable': 'This older backup has no file list, so associated files are unknown. The backup and snapshots will still be deleted.',
  'backupFiles.partial': 'Some category lists are missing; affected items are marked “unknown”.',
  'backupFiles.group.generated': 'Generated files and folders',
  'backupFiles.group.artifacts': 'Registered objects',
  'backupFiles.group.attachments': 'Upload copies (not originals)',
  'backupFiles.kind.file': 'File',
  'backupFiles.kind.directory': 'Folder',
  'backupFiles.kind.artifact': 'Registered object',
  'backupFiles.kind.image': 'Uploaded image copy',
  'backupFiles.unnamed': 'Name not recorded',
  'backupFiles.tryClean': 'Cleanup attempted',
  'backupFiles.retain': 'Retained (out of scope)',
  'backupFiles.notIncluded': 'Retained (not in snapshot)',
  'backupFiles.unknown': 'Unknown (list missing)',
  'backupFiles.empty': 'This category is empty.',
  'backupFiles.categoryTruncated': '{count} items total; some are hidden.',
  'backupFiles.truncated': '{count} items total; showing {shown}.',
  'backupFiles.moreNames': '{count} more names',
  'backupDeleteScope.legend': 'Also clean up original-location files',
  'backupDeleteScope.base': 'Always remove this backup and all embedded snapshots, regardless of the optional choices below.',
  'backupDeleteScope.attachmentsOption': 'Also attempt cleanup of uploaded attachment copies',
  'backupDeleteScope.attachmentsOptionDesc': 'Only DSH-managed copies are considered. Keep copies referenced by a live session or another backup; local originals stay untouched.',
  'backupDeleteScope.generatedOption': 'Also attempt cleanup of generated files',
  'backupDeleteScope.generatedOptionDesc': 'Includes actual original-location files and registered objects. Keep files when the session is live, references remain, contents changed, or safety is unverified.',
  'backupDeleteScope.selection.session': 'Remove only this backup and its snapshots; keep original-location files.',
  'backupDeleteScope.selection.generated': 'Remove this backup and its snapshots, and attempt cleanup of original-location generated contents.',
  'backupDeleteScope.selection.attachments': 'Remove this backup and its snapshots, and attempt cleanup of uploaded attachment copies.',
  'backupDeleteScope.selection.all': 'Remove this backup and its snapshots, and separately attempt cleanup of generated contents and uploaded copies.',
  'backupDeleteScope.action.session': 'Delete this backup',
  'backupDeleteScope.action.generated': 'Delete backup and attempt generated-file cleanup',
  'backupDeleteScope.action.attachments': 'Delete backup and attempt uploaded-copy cleanup',
  'backupDeleteScope.action.all': 'Delete backup and attempt selected-file cleanup',
  'backupDeleteScope.session': 'Backup only',
  'backupDeleteScope.sessionDesc': 'Deletes only the backup and snapshots; associated files are untouched.',
  'backupDeleteScope.generated': 'Backup and generated content',
  'backupDeleteScope.generatedDesc': 'Also attempts generated files and registered objects; referenced, changed, or unsafe items remain.',
  'backupDeleteScope.attachments': 'Backup and uploaded attachments',
  'backupDeleteScope.attachmentsDesc': 'Also attempts upload copies; originals stay untouched and referenced copies remain.',
  'backupDeleteScope.all': 'Backup, uploads, and generated content',
  'backupDeleteScope.allDesc': 'Attempts generated content and upload copies; referenced, changed, or unsafe items remain. Originals stay untouched.',
  'dialog.backups.notRestorable': 'Manifest missing; cannot restore',
  'dialog.backups.inconsistent': '{count} files were still being written during the copy',
  'dialog.close': 'Close',
  'error.title': 'Operation failed',
  'error.dismiss': 'Dismiss',
  'status.backupCreated': 'Backed up {count} sessions',
  'status.backupOneReused': 'Already backed up identically; nothing new was written',
  'status.backupUpdated': 'Updated the existing backup without adding another copy',
  'status.backupManyReused': 'All {count} sessions already have identical backups; nothing new was written',
  'status.backupBeforeDelete': 'Backed up “{title}”',
  'status.backupReusedDelete': 'An identical backup already existed; “{title}” was not copied again',
  'status.deleted': 'Deleted {count} sessions',
  'status.deletedWithSkipped': 'Deleted {deleted} sessions; skipped {active} still running',
  'status.activeSkipped': '{count} sessions are running and were not deleted',
  'status.batchDeleteProgress': 'Deleted {deleted}; skipped {active} running sessions; {pending} sessions need cleanup; cleaned {files} files or folders.',
  'status.deleteWarning': 'The session was deleted, but a follow-up check or cleanup failed: {message}',
  'status.restoreRefreshFailed': 'The session was restored, but refreshing the backup list failed: {message}',
  'status.restoreGenerated.restored': 'Generated projects, files, or folders restored: {count}.',
  'status.restoreGenerated.existing': 'Identical generated projects, files, or folders already present: {count}.',
  'status.restoreArtifacts.restored': 'Registered files restored: {count}.',
  'status.restoreArtifacts.existing': 'Identical registered files already present: {count}.',
  'status.restoreAttachments.restored': 'DSH upload copies restored: {count}.',
  'status.restoreAttachments.existing': 'Identical DSH upload copies already present: {count}.',
  'status.restoreAttachmentsLegacy': 'This legacy backup has no attachment snapshot manifest; upload copies are not guaranteed to be recoverable.',
  'status.restored': 'Restored “{title}”; it is listed under its workspace again',
  'status.restoredDone': 'Restored “{title}”; it is listed under its workspace again, and this backup was removed',
  'status.restoredUngrouped': 'Restored “{title}”; it appears under “Ungrouped” in the sidebar',
  'status.restoredUngroupedDone': 'Restored “{title}”; it appears under “Ungrouped” in the sidebar, and this backup was removed',
  'status.restoredDetached': 'Restored the files for “{title}”, but could not re-attach it to a workspace: {reason}',
  'status.backupRemoved': 'Backup deleted',
  'status.artifactsCleaned': 'Reclaimed {count} generated items ({bytes}).',
  'status.artifactsMissing': '{count} generated items are already missing; not counted as retained or reclaimed.',
  'status.artifactsRetained': 'Retained {count} generated items because of session or backup references, unselected cleanup, or unmet safety conditions.',
  'status.artifactsFailed': 'Verification or reclamation failed for {count} generated items; cleanup is unconfirmed. Reason: {message}.',
  'status.backupCleanupSkipped.persistence': 'The original session record is still present; additional file or cache cleanup was skipped.',
  'status.backupCleanupSkipped.memory': 'A session object is still loaded in memory; additional file or cache cleanup was skipped.',
  'status.backupCleanupSkipped.directory': 'The original session log directory is still present; additional file or cache cleanup was skipped.',
  'status.backupCleanupSkipped.backup': 'Another backup is still present; additional file or cache cleanup was skipped.',
  'status.backupCleanupWarning': 'The backup was deleted, but a follow-up cleanup check or operation failed: {message}',
  'status.backupRemoveRefreshFailed': 'The backup was deleted, but refreshing the backup list failed: {message}',
  'error.requestFailed': 'Request failed: {message}',
  'error.restoreExists': 'Cannot restore: that session already exists in the list (it may already be restored, or the delete never completed). Delete it first if you want to restore this backup.',
  'error.restoreDeleting': 'This session is being deleted. Wait for deletion to finish, then retry restoring the backup.',
  'error.deleteFailed': 'Delete failed: {message}',
  'error.backupBlockedDelete': 'Backup failed; the delete was cancelled: {message}',
  'menu.deleteOne': 'Delete session…',
  'deleteOne.title': 'Delete this session?',
  'deleteOne.stopTitle': 'Stop and delete this session?',
  'deleteOne.desc': 'Delete the session record for “{title}”? A backup is saved first; restore from Backups.',
  'deleteOne.activity': 'Work that will be stopped before deletion',
  'deleteOne.action': 'Delete',
  'deleteOne.stopAction': 'Stop and delete',
  'deleteOne.pending': 'Deleting session…',
  'deleteOne.leaseBusy': "The session's log is still held — work may be finishing, or another process owns it. It did not release in time; wait a few seconds and retry.",
  'status.deletedOne': 'Deleted “{title}”',
}

const CSS = `
.dshsb-footer { display: flex; flex-direction: column; gap: 4px; width: 100%; min-width: 0; }
.dshsb-bar { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.dshsb-count, .dshsb-status { font-size: 11px; line-height: 16px; opacity: .7; margin: 0; overflow-wrap: anywhere; }
.dshsb-status:empty { display: none; }
.dshsb-row { display: inline-flex; align-items: center; }
.dshsb-rowCheckbox { padding: 2px; }
.dshsb-rowCheckbox > span { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
.dshsb-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.dshsb-backups { max-height: 56vh; overflow: auto; }
.dshsb-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px; border: 1px solid rgba(127,127,127,.28); border-radius: 8px; }
.dshsb-backup-row { align-items: flex-start; flex-wrap: wrap; }
.dshsb-backup-row > .dshsb-itemMain { flex: 1 1 220px; }
.dshsb-backup-row > .dshsb-itemActions { flex: 1 1 100%; justify-content: flex-end; }
.dshsb-backup-check { display: flex; align-items: flex-start; justify-content: center; flex: none; min-width: 44px; min-height: 44px; padding: 8px; box-sizing: border-box; cursor: pointer; }
.dshsb-backup-check input, .dshsb-backup-select-all input { width: 18px; height: 18px; margin: 0; accent-color: var(--dsw-alias-accent-primary); }
.dshsb-backup-check input:focus-visible, .dshsb-backup-select-all input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 3px; }
.dshsb-backup-row[data-selected="true"] { border-color: var(--dsw-alias-brand-primary); }
.dshsb-backup-selection { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin: 8px 0; padding: 8px 0; border-top: 1px solid var(--dsw-alias-border-l1); border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dshsb-backup-select-all { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; cursor: pointer; font-size: 12px; }
.dshsb-backup-selected-count { flex: 1 1 160px; margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dshsb-backup-batch-results { margin: 8px 0; padding: 8px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; }
.dshsb-backup-batch-results > p { margin: 4px 0; }
.dshsb-backup-batch-details > summary, .dshsb-backup-impact-details > summary { min-height: 44px; padding: 10px 0; box-sizing: border-box; cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dshsb-backup-batch-details > ul { margin: 0; padding-inline-start: 18px; }
.dshsb-backup-batch-details li { margin: 8px 0; font-size: 12px; overflow-wrap: anywhere; }
.dshsb-backup-batch-details li > p { margin: 4px 0; }
.dshsb-backup-batch-remove { margin: 12px 0; padding: 12px; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 8px; }
.dshsb-item[data-remove-pending="true"] { flex-wrap: wrap; }
.dshsb-backup-remove { flex: 1 1 100%; min-width: 0; padding-top: 8px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-backup-remove > .dshsb-itemTitle { margin: 0; }
.dshsb-backup-files { margin: 12px 0; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-backup-files-title { margin: 0 0 6px; font-size: 12px; font-weight: 600; }
.dshsb-backup-file-list { display: flex; flex-direction: column; gap: 4px; max-height: 240px; overflow: auto; margin: 6px 0; padding: 0; list-style: none; }
.dshsb-backup-file-list:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshsb-backup-file { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; }
.dshsb-backup-file[data-cleanup="attempt"] { border-inline-start: 3px solid var(--dsw-alias-brand-primary); }
.dshsb-backup-file-name { min-width: 0; overflow-wrap: anywhere; font-size: 12px; }
.dshsb-backup-file-status { flex: none; max-width: 45%; font-size: 11px; color: var(--dsw-alias-label-secondary); text-align: end; overflow-wrap: anywhere; }
.dshsb-backup-file-status[data-cleanup="attempt"] { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.dshsb-backup-files-note { margin: 6px 0; font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.dshsb-backup-files-category { margin: 8px 0 4px; font-size: 12px; font-weight: 600; }
.dshsb-itemMain { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dshsb-itemTitle { font-size: 12px; overflow-wrap: anywhere; }
.dshsb-itemMeta, .dshsb-itemWarn { font-size: 11px; opacity: .7; }
.dshsb-itemWarn { color: var(--dsw-alias-state-error-primary); opacity: 1; }
.dshsb-backup-metadata, .dshsb-verification-details { margin-top: 4px; }
.dshsb-backup-metadata > summary, .dshsb-verification-details > summary { min-height: 44px; padding: 8px 0; box-sizing: border-box; cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dshsb-backup-metadata > summary:focus-visible, .dshsb-verification-details > summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshsb-backup-metadata > .dshsb-itemMeta { display: block; }
.dshsb-verification-details { border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-verification-details > p { overflow-wrap: anywhere; }
.dshsb-visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.dshsb-backup-health-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 8px 0; }
.dshsb-backup-health-toolbar .dshsb-backup-files-note { flex: 1 1 260px; margin: 0; }
.dshsb-backup-health { margin: 12px 0; padding: 12px; border: 1px solid var(--dsw-alias-border-l1); border-inline-start: 3px solid var(--dsw-alias-brand-primary); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.dshsb-backup-health[data-status="invalid"], .dshsb-backup-health[data-status="unavailable"] { border-inline-start-color: var(--dsw-alias-state-error-primary); }
.dshsb-backup-health-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; }
.dshsb-backup-health-meta { margin: 3px 0 10px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dshsb-backup-health-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(80px, 1fr)); gap: 6px; margin: 0; }
.dshsb-backup-health-stat { min-width: 0; padding: 7px 8px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2); }
.dshsb-backup-health-stat dt { font-size: 10px; color: var(--dsw-alias-label-secondary); }
.dshsb-backup-health-stat dd { margin: 2px 0 0; font-size: 16px; font-weight: 600; line-height: 1.2; font-variant-numeric: tabular-nums; }
.dshsb-backup-health-details { margin-top: 8px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-backup-health-details > summary { min-height: 44px; padding: 8px 0; box-sizing: border-box; cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshsb-backup-health-details > summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshsb-backup-health-details .dshsb-impact-files { overflow-wrap: anywhere; }
.dshsb-backup-health-details code { white-space: normal; overflow-wrap: anywhere; }
.dshsb-itemActions { display: flex; flex-wrap: wrap; gap: 4px; flex: none; }
.dshsb-operation { display: block; }
.dshsb-operation .dshsb-itemActions { margin-top: 8px; }
.dshsb-restore-keep { display: flex; align-items: center; gap: 6px; min-height: 44px; font-size: 12px; }
.dshsb-empty { font-size: 12px; opacity: .7; margin: 0; }
.dshsb-danger:not(:disabled) { color: var(--dsw-alias-state-error-primary); }
.dshsb-pending { font-size: 12px; opacity: .7; margin: 4px 0 0; }
.dshsb-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; margin: 4px 0 0; }
.dshsb-activity { margin: 8px 0 0; padding-left: 18px; font-size: 12px; opacity: .85; }
.dshsb-delete-scope { margin: 12px 0; padding: 0; border: 0; min-width: 0; color: var(--dsw-alias-label-primary); }
.dshsb-delete-scope legend { padding: 0; font-size: 12px; font-weight: 600; }
.dshsb-delete-scope-option { display: flex; align-items: flex-start; gap: 10px; min-height: 44px; padding: 8px 0; box-sizing: border-box; cursor: pointer; }
.dshsb-delete-scope-option input { flex: none; width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--dsw-alias-accent-primary); }
.dshsb-delete-scope-option input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshsb-delete-scope-option > span { min-width: 0; line-height: 1.5; }
.dshsb-delete-scope-option small { display: block; margin-top: 2px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshsb-delete-base { margin: 8px 0; font-size: 13px; line-height: 1.5; font-weight: 600; }
.dshsb-delete-impact { min-width: 0; max-height: min(45vh, 420px); overflow: auto; overscroll-behavior: contain; overflow-wrap: anywhere; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 12px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.dshsb-delete-impact summary { cursor: pointer; min-height: 44px; display: list-item; align-content: center; padding: 8px 0; box-sizing: border-box; }
.dshsb-delete-impact summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshsb-delete-impact .dshsb-backup-files-note { font-size: 12px; }
.dshsb-delete-impact-group + .dshsb-delete-impact-group { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-impact-files { margin: 0; padding-left: 20px; }
.dshsb-impact-files > li { margin: 0 0 12px; }
.dshsb-impact-decision { margin: 4px 0; }
.dshsb-impact-path { display: block; white-space: normal; overflow-wrap: anywhere; user-select: text; }
.dshsb-cleanup-setting { display: flex; align-items: flex-start; gap: 10px; padding: 16px 0; cursor: pointer; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dshsb-cleanup-setting input { flex: none; width: 18px; height: 18px; margin-top: 2px; accent-color: var(--dsw-alias-accent-primary); }
.dshsb-cleanup-setting > span { min-width: 0; line-height: 1.5; }
.dshsb-cleanup-setting small { display: block; margin-top: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshsb-cleanup-errors { margin: 4px 0 0; padding-left: 18px; overflow-wrap: anywhere; }
.dshsb-cleanup-dialog[role="dialog"] { width: min(780px, calc(100vw - 32px)); max-width: 100%; box-sizing: border-box; max-height: calc(100vh - 48px); max-height: calc(100dvh - 48px); overflow: hidden; }
.dshsb-cleanup-dialog > :last-child { flex-shrink: 0; }
.dshsb-cleanup { flex: 1 1 auto; min-width: 0; min-height: 0; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; scrollbar-gutter: stable; }
.dshsb-cleanup-views { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; padding-bottom: 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dshsb-cleanup-view { flex: 1 1 140px; padding: 10px 16px; min-height: 44px; font: inherit; font-size: 14px; font-weight: 600; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dshsb-cleanup-view[aria-pressed="true"] { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.dshsb-cleanup-view:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshsb-cleanup-view:disabled { opacity: .5; cursor: default; }
.dshsb-cleanup-panel[hidden] { display: none; }
.dshsb-cleanup-panel { min-width: 0; }
.dshsb-cleanup-rules { margin: 12px 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.dshsb-cleanup-rules > summary { cursor: pointer; padding: 8px 0; }
.dshsb-files { color: var(--dsw-alias-label-primary); }
.dshsb-files-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.dshsb-files h3 { margin: 0; font-size: 14px; }
.dshsb-files-note { margin: 8px 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dshsb-file-session { margin-top: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; min-width: 0; }
.dshsb-session-toggle { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 12px; padding: 14px; min-height: 60px; box-sizing: border-box; border: 0; border-radius: 8px; text-align: left; font: inherit; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); cursor: pointer; }
.dshsb-file-session { position: relative; }
.dshsb-file-select-session { position: absolute; left: 14px; top: 18px; width: 24px; height: 24px; margin: 0; cursor: pointer; }
.dshsb-file-session > .dshsb-session-toggle { padding-left: 50px; }
.dshsb-file-selection { display: flex; align-items: center; gap: 10px; min-height: 32px; cursor: pointer; }
.dshsb-file-selection input { flex: 0 0 18px; width: 18px; height: 18px; margin: 0; }
.dshsb-session-toggle:hover { background: var(--dsw-alias-bg-layer-2); }
.dshsb-session-toggle > span:first-child { min-width: 0; overflow-wrap: anywhere; }
.dshsb-session-toggle strong { font-size: 14px; font-weight: 600; }
.dshsb-file-session-meta { display: block; margin-top: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dshsb-session-content { padding: 0 14px 14px; min-width: 0; }
.dshsb-file-records { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 16px; }
.dshsb-file-record { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 16px; min-width: 0; }
.dshsb-file-record h4 { margin: 0; font-size: 14px; font-weight: 500; overflow-wrap: anywhere; }
.dshsb-file-diagnostics > summary { cursor: pointer; padding: 8px 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshsb-file-state { margin: 8px 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dshsb-path-choice { margin-top: 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; min-width: 0; }
.dshsb-path-trigger { display: flex; width: 100%; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 12px; min-height: 48px; box-sizing: border-box; border: 0; border-radius: 6px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); text-align: left; font: inherit; font-size: 12px; cursor: pointer; }
.dshsb-path-trigger:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.dshsb-path-choice code { flex: 1 1 280px; min-width: 0; white-space: normal; line-height: 1.6; overflow-wrap: anywhere; user-select: text; }
.dshsb-path-label { flex: none; color: var(--dsw-alias-brand-primary); }
.dshsb-path-options { padding: 12px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-path-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dshsb-file-button { font: inherit; font-size: 12px; text-align: left; min-height: 40px; padding: 8px 12px; cursor: pointer; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.dshsb-file-button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.dshsb-file-button:disabled, .dshsb-cleanup-view:disabled { cursor: not-allowed; color: var(--dsw-alias-label-secondary); }
.dshsb-file-button:focus-visible, .dshsb-path-trigger:focus-visible, .dshsb-session-toggle:focus-visible, .dshsb-cleanup-view:focus-visible, .dshsb-cleanup summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
@media (max-width: 520px) { .dshsb-path-actions .dshsb-file-button { flex: 1 1 100%; } .dshsb-file-button { min-height: 44px; } }
@media (max-width: 520px) { .dshsb-backup-row > .dshsb-itemMain { flex-basis: calc(100% - 60px); } .dshsb-backup-row > .dshsb-itemActions { justify-content: flex-start; } .dshsb-backup-row .dshsb-itemActions > * { flex: 1 1 0; min-height: 44px; } .dshsb-backup-selection .dshsb-itemActions { flex: 1 1 100%; } .dshsb-backup-selection .dshsb-itemActions > * { flex: 1 1 auto; min-height: 44px; } }
@media (max-width: 360px) { .dshsb-backup-row .dshsb-itemActions > :first-child { flex-basis: 100%; } }
`

/**
 * Insert this plugin's stylesheet once per page. Guarded by the same
 * `style[data-plugin-css]` marker first-party packages use, so a second
 * evaluation (HMR) does not stack a duplicate tag.
 */
function injectStyles() {
  const tagId = `${NS}.css`
  if (typeof document === 'undefined') return
  const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`)
  if (existing !== null) {
    existing.textContent = CSS
    return
  }
  const tag = document.createElement('style')
  tag.dataset.plugin = NS
  tag.dataset.pluginCss = tagId
  tag.textContent = CSS
  document.head.appendChild(tag)
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * One page-wide store: selection mode, the checked ids, the open dialog, the
 * last status line, and the loaded backup list. The snapshot object only ever
 * changes identity inside `set`, which is what `useSyncExternalStore` needs to
 * avoid render loops.
 */
function cleanupFileKey(file, sessionId = file?.sessionId) {
  return [sessionId, file?.source, file?.id].map(value => encodeURIComponent(String(value ?? ''))).join(':')
}

function cleanupFileSelectable(file) {
  return file != null && file.readOnly !== true
}

function cleanupGroupFingerprint(group) {
  return typeof group?.fingerprint === 'string' && group.fingerprint !== '' ? group.fingerprint : null
}

function createStore() {
  let state = {
    selecting: false,
    ids: [],
    dialog: null,
    deleteReq: null,
    batchDeleteScope: 'session',
    deletionPreviews: {},
    deletionPreviewRevision: 0,
    removePending: null,
    removeScope: 'session',
    removeBusy: false,
    status: null,
    error: null,
    backups: null,
    backupView: 'backups',
    backupsLoading: false,
    backupContents: {},
    backupSelection: [],
    backupRemovalPending: null,
    backupBatchBusy: null,
    backupBatchResult: null,
    backupStatus: null,
    backupError: null,
    restoreKeepBackup: {},
    backupVerifications: {},
    verificationBusy: null,
    backupHealthScan: null,
    backupHealthLoading: false,
    operations: null,
    operationsLoading: false,
    operationsError: null,
    operationsReadErrors: [],
    operationAssessments: {},
    operationErrors: {},
    operationBusy: null,
    operationFailureId: null,
    operationWarning: null,
    restoreBusy: false,
    restoringPath: null,
    cleanupSettings: null,
    cleanupLoading: false,
    cleanupSaving: false,
    cleanupError: null,
    cleanupStatus: null,
    cleanupFileRevision: 0,
    cleanupDialogRevision: 0,
    cleanupSettingsError: null,
    cleanupLoadedFiles: {},
    cleanupFileDetails: {},
    cleanupSelection: [],
    cleanupRemovalPlan: null,
    cleanupRemovalBusy: false,
    cleanupRemovalError: null,
    cleanupRemovalResult: null,
  }
  const listeners = new Set()
  const set = (patch) => {
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }
  const toggleId = (id) =>
    set({ ids: state.ids.includes(id) ? state.ids.filter((value) => value !== id) : [...state.ids, id] })
  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => state,
    set,
    enterSelecting: () => set({ selecting: true }),
    exitSelecting: () => {
      if (backupManagerBusy(state)) return
      set({ selecting: false, ids: [], dialog: null })
    },
    toggleId,
    toggleFromMenu: (id) => set({ selecting: true, ids: state.ids.includes(id) ? state.ids.filter((value) => value !== id) : [...state.ids, id] }),
    clearSelection: () => set({ ids: [] }),
    toggleBackup: (path) => {
      if (backupManagerBusy(state) || state.backupRemovalPending !== null || !(state.backups ?? []).some(backup => backup.path === path)) return
      set({ backupSelection: state.backupSelection.includes(path) ? state.backupSelection.filter(value => value !== path) : [...state.backupSelection, path] })
    },
    toggleAllBackups: () => {
      if (backupManagerBusy(state) || state.backupRemovalPending !== null) return
      const paths = (state.backups ?? []).map(backup => backup.path)
      set({ backupSelection: paths.every(path => state.backupSelection.includes(path)) ? [] : paths })
    },
    clearBackupSelection: () => {
      if (backupManagerBusy(state) || state.backupRemovalPending !== null) return
      set({ backupSelection: [] })
    },
    setCleanupFiles: (sessionId, files) => {
      const loaded = Object.fromEntries(Object.entries(state.cleanupLoadedFiles).filter(([, file]) => file.sessionId !== sessionId))
      for (const file of Array.isArray(files) ? files : []) loaded[cleanupFileKey(file, sessionId)] = { ...file, sessionId }
      set({ cleanupLoadedFiles: loaded, cleanupSelection: state.cleanupSelection.filter(key => cleanupFileSelectable(loaded[key])) })
    },
    setCleanupFileDetails: (sessionId, payload, fingerprint, revision) => set({
      cleanupFileDetails: { ...state.cleanupFileDetails, [sessionId]: { payload, fingerprint, revision } },
    }),
    reconcileCleanupFiles: (groups, errors = []) => {
      const present = new Set(groups.map(group => group.sessionId))
      const uncertain = new Set(errors.map(issue => issue.sessionId))
      const loaded = Object.fromEntries(Object.entries(state.cleanupLoadedFiles).filter(([, file]) => present.has(file.sessionId)))
      const details = Object.fromEntries(Object.entries(state.cleanupFileDetails)
        .filter(([id]) => present.has(id) || uncertain.has(id) || uncertain.has(undefined)))
      set({ cleanupLoadedFiles: loaded, cleanupFileDetails: details, cleanupSelection: state.cleanupSelection.filter(key => cleanupFileSelectable(loaded[key])) })
    },
    clearCleanupSelection: () => set({ cleanupSelection: [] }),
    toggleCleanupFile: (file, sessionId) => {
      if (state.cleanupRemovalBusy || !cleanupFileSelectable(file)) return
      const key = cleanupFileKey(file, sessionId)
      if (!cleanupFileSelectable(state.cleanupLoadedFiles[key])) return
      set({ cleanupSelection: state.cleanupSelection.includes(key) ? state.cleanupSelection.filter(value => value !== key) : [...state.cleanupSelection, key] })
    },
    toggleCleanupSession: (sessionId, files) => {
      if (state.cleanupRemovalBusy) return
      const keys = (Array.isArray(files) ? files : []).filter(cleanupFileSelectable)
        .map(file => cleanupFileKey(file, sessionId)).filter(key => cleanupFileSelectable(state.cleanupLoadedFiles[key]))
      const all = keys.length > 0 && keys.every(key => state.cleanupSelection.includes(key))
      set({ cleanupSelection: all ? state.cleanupSelection.filter(key => !keys.includes(key)) : [...new Set([...state.cleanupSelection, ...keys])] })
    },
    clearCleanupRemoval: () => set({ cleanupRemovalPlan: null, cleanupRemovalError: null }),

    removeIds: (ids) => set({ ids: state.ids.filter((id) => !ids.includes(id)) }),
    openDialog: (dialog) => {
      if (backupManagerBusy(state)) return
      set({
        dialog,
        ...(dialog === 'confirmDelete' ? { batchDeleteScope: 'session', deletionPreviews: {}, deletionPreviewRevision: state.deletionPreviewRevision + 1 } : {}),
        ...(dialog === 'backups' ? { backupView: 'backups', backupStatus: null, backupError: null, restoreKeepBackup: {}, backupSelection: [], backupBatchResult: null, operationFailureId: null, operationWarning: null } : {}),
        removePending: null,
        backupRemovalPending: null,
        removeScope: 'session',
        cleanupDialogRevision: state.cleanupDialogRevision + 1,
        cleanupRemovalPlan: null,
      })
    },
    setBatchDeleteScope: (deletionScope) => {
      if (!DELETION_SCOPES.includes(deletionScope)) return
      set({ batchDeleteScope: deletionScope })
    },
    setBackupView: (view) => {
      if (state.dialog !== 'backups' || backupManagerBusy(state) || !['backups', 'files', 'operations'].includes(view) || state.backupView === view) return
      set({ backupView: view, removePending: null, backupRemovalPending: null, removeScope: 'session',
        cleanupDialogRevision: state.cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalError: null })
    },
    closeDialog: () => {
      if (backupManagerBusy(state)) return
      set({ dialog: null, removePending: null, backupRemovalPending: null, removeScope: 'session', cleanupDialogRevision: state.cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalBusy: false })
    },
    /** Open a single-session confirm with a fresh, narrow default scope. */
    openDeleteOne: (sessionId, displayTitle) => {
      if (backupManagerBusy(state)) return
      set({ dialog: 'deleteOne', deletionPreviews: {}, deletionPreviewRevision: state.deletionPreviewRevision + 1, deleteReq: { sessionId, displayTitle, activity: [], deletionScope: 'session' } })
    },
    setDeleteScope: (deletionScope) => {
      if (state.deleteReq === null || !DELETION_SCOPES.includes(deletionScope)) return
      set({ deleteReq: { ...state.deleteReq, deletionScope } })
    },
    /** Upgrade the open dialog to its stop-first variant (Host busy refusal). */
    setDeleteActivity: (activity) => set({ deleteReq: state.deleteReq === null ? null : { ...state.deleteReq, activity } }),
    closeDeleteOne: () => set({ dialog: null, deleteReq: null }),
    setRemovePending: (path) => {
      if (backupManagerBusy(state)) return
      set({ removePending: path, backupRemovalPending: null, removeScope: 'session' })
    },
    setBackupRemovalPending: (backups) => {
      if (backupManagerBusy(state)) return
      set({ backupRemovalPending: Array.isArray(backups) ? [...backups] : null, removePending: null, removeScope: 'session' })
    },
    setRemoveScope: (deletionScope) => {
      if (backupManagerBusy(state) || (state.removePending === null && state.backupRemovalPending === null) || !DELETION_SCOPES.includes(deletionScope)) return
      set({ removeScope: deletionScope })
    },
    setStatus: (status) => set({ status }),
    fail: (error) => set({ error, status: error }),
    dismissError: () => set({ error: null }),
  }
}

const store = createStore()

const useStore = () => useSyncExternalStore(store.subscribe, store.getSnapshot)

// ---------------------------------------------------------------------------
// Host API
// ---------------------------------------------------------------------------

/**
 * Call one Host route. Failures carry the transport facts the delete wrapper
 * needs to tell "the Host refused" apart from "this profile has no Host face".
 */
async function call(action, body) {
  const init =
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  const response = await fetch(`${ROUTE}.${action}`, init)
  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  const code = payload?.error?.code
  if (!response.ok || code !== undefined) {
    const error = new Error(payload?.error?.message ?? `${ROUTE}.${action} failed (${response.status})`)
    error.code = code
    error.status = response.status
    error.details = payload?.error?.details
    error.routeMissing = code === undefined && (response.status === 404 || response.status === 405)
    throw error
  }
  return payload
}

function messageOf(error) {
  return String(error?.message ?? error)
}

/** True when the Host refused because the session has running work. */
function busyActivityOf(error) {
  if (error?.code !== 'workspace/session-active') return null
  const activity = Array.isArray(error?.details?.activity) ? error.details.activity : []
  // An empty list is the lease refusal (a writer no provider reported): show it
  // as the failure it is instead of a stop-first variant that lists nothing —
  // exactly the kernel's rule.
  return activity.length > 0 ? activity : null
}

// ---------------------------------------------------------------------------
// Post-delete housekeeping (menu-shadow / route / leave-current adapted from
// dsh-delete-session by DDDMUC, MIT)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/** The browser context captured at apply; post-delete helpers read services
 * (the session list refresh) through it without threading ctx everywhere. */
let hostCtx = null

/** Refresh the sidebar list; the Host's `api-session/removed` event already
 * drops the row — this is the belt for profiles whose listener lags. */
function refreshList() {
  try {
    const svc = hostCtx?.get?.('sessions')
    if (svc && typeof svc.refresh === 'function') {
      svc.refresh()
      return
    }
  } catch {
    // fall through
  }
  try {
    window.location.reload()
  } catch {
    // ignore
  }
}

/** Both id spellings the current-selection key may use. */
function deletedVariants(id) {
  return id.startsWith('session-') ? [id, id.slice('session-'.length)] : [id, `session-${id}`]
}

/** Deleting the session the main view is showing would leave a stale
 * neighbour selected: open a fresh session instead (or reload once the
 * selection key is cleared). */
function leaveIfCurrent(id) {
  let current = null
  try {
    const raw = localStorage.getItem('dsh.sessions.current')
    current = raw ? (JSON.parse(raw) || {}).sessionId || null : null
  } catch {
    return
  }
  if (!current || !deletedVariants(id).includes(current)) return
  const btn = document.querySelector(
    'button[class*="newSession"], button[aria-label*="New session" i], button[aria-label*="新会话"]',
  )
  if (btn) {
    try {
      btn.click()
      return
    } catch {
      // fall through to the state reset
    }
  }
  try {
    localStorage.removeItem('dsh.sessions.current')
    window.location.reload()
  } catch {
    // ignore
  }
}

/** Normalize older Hosts without borrowing the temporary-file permission. */
function cleanupSettingsOf(settings) {
  if (typeof settings?.cleanupOnDelete !== 'boolean'
    || (settings.cleanupAttachmentsOnDelete !== undefined && typeof settings.cleanupAttachmentsOnDelete !== 'boolean')) {
    throw new Error('Invalid cleanup settings response')
  }
  return {
    ...settings,
    cleanupAttachmentsOnDelete: settings.cleanupAttachmentsOnDelete === true,
    attachmentPending: Array.isArray(settings.attachmentPending) ? settings.attachmentPending : [],
  }
}

/** Temporary artifacts and attachment rows share these result fields. */
function cleanupSummary(results) {
  return results.reduce((summary, result) => ({
    removed: summary.removed + (result?.removed ?? 0),
    bytes: summary.bytes + (result?.bytes ?? 0),
    retained: summary.retained + (result?.retained ?? 0),
    missing: summary.missing + (result?.missing ?? 0),
    deferred: summary.deferred + (result?.deferred ?? 0),
    restartRequired: summary.restartRequired + (result?.restartRequired ?? 0),
    failed: [...summary.failed, ...(Array.isArray(result?.failed) ? result.failed : [])],
  }), { removed: 0, bytes: 0, retained: 0, missing: 0, deferred: 0, restartRequired: 0, failed: [] })
}

function artifactCleanupDetails(results) {
  const present = results.filter(result => result != null)
  if (present.length === 0) return []
  const summary = cleanupSummary(present)
  return [
    ...(summary.removed > 0 ? [{ key: 'status.artifactsCleaned', params: { count: summary.removed, bytes: formatBytes(summary.bytes) } }] : []),
    ...(summary.retained > 0 ? [{ key: 'status.artifactsRetained', params: { count: summary.retained } }] : []),
    ...(summary.missing > 0 ? [{ key: 'status.artifactsMissing', params: { count: summary.missing } }] : []),
    ...(summary.failed.length > 0 ? [{ key: 'status.artifactsFailed', params: {
      count: summary.failed.length,
      message: [...new Set(summary.failed.map(failure => failure?.reason ?? failure?.code ?? failure?.id ?? 'Unknown error'))].join('; '),
    } }] : []),
  ]
}

/** Retention is normal; only failed candidates receive a warning. */
function attachmentCleanupDetails(results) {
  const present = results.filter(result => result != null)
  if (present.length === 0) return []
  const summary = cleanupSummary(present)
  return [
    ...(summary.removed > 0 ? [{ key: 'status.attachmentsCleaned', params: { count: summary.removed, bytes: formatBytes(summary.bytes) } }] : []),
    ...(summary.retained > 0 ? [{ key: 'status.attachmentsRetained', params: { count: summary.retained } }] : []),
    ...(summary.missing > 0 ? [{ key: 'status.attachmentsMissing', params: { count: summary.missing } }] : []),
    ...(summary.deferred > summary.restartRequired ? [{ key: 'status.attachmentsDeferred', params: { count: summary.deferred - summary.restartRequired } }] : []),
    ...(summary.restartRequired > 0 ? [{ key: 'status.attachmentsRestartRequired', params: { count: summary.restartRequired } }] : []),
    ...(summary.failed.length > 0 ? [{ key: 'status.attachmentsFailed', params: {
      count: summary.failed.length,
      message: [...new Set(summary.failed.map(failure => failure?.reason ?? failure?.code ?? failure?.id ?? 'Unknown error'))].join('; '),
    } }] : []),
  ]
}

// ---------------------------------------------------------------------------
// Batch actions
// ---------------------------------------------------------------------------

/** Build the actions the injected components receive as props. */
function createActions(ctx) {
  const mutate = async (action, body, onOperationId) => {
    const crypto = globalThis.crypto
    let operationId
    if (typeof crypto?.randomUUID === 'function') operationId = `op-${crypto.randomUUID()}`
    else if (typeof crypto?.getRandomValues === 'function') {
      const bytes = crypto.getRandomValues(new Uint8Array(16))
      bytes[6] = (bytes[6] & 15) | 64
      bytes[8] = (bytes[8] & 63) | 128
      const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
      operationId = `op-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    } else throw new Error('Secure operation identifiers are unavailable; reload this page from a secure or local Host')
    if (typeof onOperationId === 'function') onOperationId(operationId)
    store.set({ operationFailureId: null, operationWarning: null,
      ...(['create', 'delete', 'restore', 'remove'].includes(action) ? { backupVerifications: {} } : {}) })
    try {
      const payload = await call(action, { ...body, operationId })
      if (payload?.recordingWarning) {
        const warning = payload.recordingWarning
        store.set({ operationWarning: { id: operationId, message: String(warning?.message ?? warning) } })
      }
      return payload
    } catch (error) {
      // Keep Host error identity, codes, and activity details for the busy upgrade.
      try { error.operationId = operationId } catch {}
      store.set({ operationFailureId: operationId })
      throw error
    }
  }
  /** A preview is read-only; each response must still belong to this dialog/request. */
  const loadDeletionPreview = async (sessionIds, { force = false } = {}) => {
    const snapshot = store.getSnapshot()
    const ids = [...new Set(sessionIds)].filter(id => typeof id === 'string' && id.length > 0).filter(id => {
      const entry = snapshot.deletionPreviews?.[id]
      return !entry?.loading && (force || !entry?.data || entry.error || entry.data.expiresAt <= Date.now())
    })
    if (ids.length === 0) return
    const pending = Object.fromEntries(ids.map(id => [id, { loading: true, data: null, error: null }]))
    store.set({ deletionPreviews: { ...snapshot.deletionPreviews, ...pending } })
    const publish = updates => {
      const current = store.getSnapshot().deletionPreviews ?? {}
      const relevant = Object.fromEntries(Object.entries(updates).filter(([id]) => current[id] === pending[id]))
      if (Object.keys(relevant).length > 0) store.set({ deletionPreviews: { ...current, ...relevant } })
    }
    for (let offset = 0; offset < ids.length; offset += 100) {
      const chunk = ids.slice(offset, offset + 100)
      try {
        const payload = await call('delete-preview', { sessionIds: chunk })
        if (!Array.isArray(payload?.preview?.groups)) throw new Error('Invalid deletion preview response')
        const issues = Array.isArray(payload.preview.errors) ? payload.preview.errors : []
        publish(Object.fromEntries(chunk.map(id => {
          const group = payload.preview.groups.find(item => item?.sessionId === id)
          if (!group || !Array.isArray(group.files) || !Array.isArray(group.errors)
            || !(group.backups === null || Array.isArray(group.backups)) || typeof group.token !== 'string' || !group.token
            || !Number.isFinite(group.expiresAt) || group.expiresAt <= Date.now()) {
            const issue = issues.find(item => item?.sessionId === id)
            return [id, { loading: false, data: null, error: issue?.reason ?? issue?.message ?? 'Deletion preview is missing or incomplete' }]
          }
          return [id, { loading: false, data: { ...group, errors: [...group.errors, ...issues.filter(item => item?.sessionId === id || !item?.sessionId)] }, error: null }]
        })))
      } catch (error) {
        publish(Object.fromEntries(chunk.map(id => [id, { loading: false, data: null, error: messageOf(error) }])))
      }
    }
  }
  /** The Host stops work, refreshes the existing backup, then deletes the log. */
  const deleteOne = async (sessionId, options = {}) => {
    const payload = await mutate('delete', {
      sessionId,
      deletionScope: normalizedDeletionScope(options?.deletionScope),
      ...(typeof options?.previewToken === 'string' && options.previewToken ? { previewToken: options.previewToken } : {}),
      ...(options?.stopActivity === true ? { stopActivity: true } : {}),
    })
    return payload?.deleted ?? { deleted: true }
  }

  const deletionWarnings = (result) => [
    ...(Array.isArray(result?.warnings) ? result.warnings : []),
  ].map((warning) => String(warning ?? '').trim()).filter(Boolean)
  const warningDetails = (warnings) => warnings.length > 0
    ? [{ key: 'status.deleteWarning', params: { message: warnings.join('; ') } }]
    : []

  const backupOne = async (sessionId) => {
    try {
      const { backup } = await mutate('create', { sessionId })
      publishBackupStatus({
        key: backup?.reused === true ? 'status.backupOneReused'
          : backup?.updated === true ? 'status.backupUpdated' : 'status.backupCreated',
        params: { count: 1 },
      })
    } catch (error) {
      publishBackupError({ key: 'error.requestFailed', params: { message: messageOf(error) } })
    }
  }

  const backupMany = async (sessionIds) => {
    if (sessionIds.length === 0) return
    try {
      let created = 0
      for (const sessionId of sessionIds) {
        const { backup } = await mutate('create', { sessionId })
        if (backup?.reused !== true) created += 1
      }
      publishBackupStatus({
        key: created === 0 ? 'status.backupManyReused' : 'status.backupCreated',
        params: { count: sessionIds.length },
      })
    } catch (error) {
      publishBackupError({ key: 'error.requestFailed', params: { message: messageOf(error) } })
    }
  }

  /** Batch delete through this plugin's own route — never the kernel's
   * `session/deleteSession`, which upstream rc.2 does not have. Running
   * sessions are skipped, not stopped: batch is a cleanup sweep, and the
   * single-row flow owns the stop-first upgrade. */
  const deleteMany = async (sessionIds, deletionScope = 'session', { previewTokens = {} } = {}) => {
    if (sessionIds.length === 0) return
    const scope = normalizedDeletionScope(deletionScope)
    let deleted = 0
    let active = 0
    let files = 0
    let pending = 0
    const warnings = []
    const attachments = []
    const generated = []
    const protections = []
    for (const sessionId of sessionIds) {
      try {
        const result = await deleteOne(sessionId, { deletionScope: scope, previewToken: previewTokens[sessionId] })
        files += (result.cleanup?.removed ?? 0) + (result.attachments?.removed ?? 0)
        if ((result.cleanup?.failed?.length ?? 0) > 0 || (result.attachments?.failed?.length ?? 0) > 0) pending += 1
        warnings.push(...deletionWarnings(result))
        if (result.attachments) attachments.push(result.attachments)
        if (result.cleanup) generated.push(result.cleanup)
        if (result.cleanupSkipped?.code === 'preview-stale') protections.push({ key: 'status.deleteCleanupChanged', params: { sessionId, message: result.cleanupSkipped.reason ?? '' } })
      } catch (error) {
        if (error?.cause?.code === 'workspace/session-active' || error?.code === 'workspace/session-active') {
          active += 1
          continue
        }
        const details = [
          ...(deleted > 0 || active > 0 || pending > 0
            ? [{ key: 'status.batchDeleteProgress', params: { deleted, active, pending, files } }]
            : []),
          ...warningDetails(warnings),
          ...artifactCleanupDetails(generated),
          ...attachmentCleanupDetails(attachments),
          ...protections,
        ]
        const previewChanged = (error?.cause ?? error)?.code === 'session-backup/preview-stale'
        if (previewChanged) {
          const current = store.getSnapshot().deletionPreviews ?? {}
          const remaining = sessionIds.slice(sessionIds.indexOf(sessionId))
          store.set({ deletionPreviews: { ...current, ...Object.fromEntries(remaining.map(id => [id, { loading: false, data: null, error: messageOf(error), errorKey: 'deleteImpact.changed' }])) } })
        }
        store.fail({
          key: previewChanged ? 'deleteImpact.batchChanged' : 'error.deleteFailed',
          params: { message: messageOf(error) },
          ...(details.length > 0 ? { details } : {}),
        })
        return
      }
      refreshList()
      leaveIfCurrent(sessionId)
      deleted += 1
      store.removeIds([sessionId])
    }
    const details = [
      ...(active > 0 || pending > 0
        ? [{ key: 'status.batchDeleteProgress', params: { deleted, active, pending, files } }]
        : []),
      ...warningDetails(warnings),
      ...artifactCleanupDetails(generated),
      ...attachmentCleanupDetails(attachments),
      ...protections,
    ]
    if (pending > 0) {
      store.setStatus({ key: 'status.deletedCleanupPending', ...(details.length > 0 ? { details } : {}) })
    } else if (active > 0) {
      store.setStatus({
        key: deleted > 0 ? 'status.deletedWithSkipped' : 'status.activeSkipped',
        params: { deleted, active, count: active },
        ...(details.length > 0 ? { details } : {}),
      })
    } else {
      store.setStatus({
        key: files > 0 ? 'status.deletedManyCleaned' : 'status.deleted',
        params: { count: deleted, files },
        ...(details.length > 0 ? { details } : {}),
      })
    }
  }

  const publishBackupStatus = (status) => {
    const inBackupDialog = store.getSnapshot().dialog === 'backups'
    if (!inBackupDialog) store.setStatus(status)
    store.set({ backupStatus: status, backupError: null, error: null })
  }
  const publishBackupError = (error) => {
    if (store.getSnapshot().dialog === 'backups') {
      store.set({ backupError: error, backupStatus: null, error: null })
    } else {
      store.fail(error)
      store.set({ backupError: error, backupStatus: null })
    }
  }

  let backupsRevision = 0
  const backupContentsRevision = new Map()
  const backupContentsRequests = new Map()
  const refreshBackups = async ({ silent = false } = {}) => {
    const revision = ++backupsRevision
    store.set({ backupsLoading: true })
    try {
      const payload = await call('list')
      if (revision !== backupsRevision) return null
      const backups = Array.isArray(payload?.backups) ? payload.backups : []
      const paths = new Set(backups.map(backup => backup?.path).filter(path => typeof path === 'string'))
      for (const [path, current] of backupContentsRevision) if (!paths.has(path)) backupContentsRevision.set(path, current + 1)
      const snapshot = store.getSnapshot()
      const confirmationChanged = Array.isArray(snapshot.backupRemovalPending)
        && snapshot.backupRemovalPending.some(backup => !paths.has(backup?.path))
      store.set({
        backups,
        backupsLoading: false,
        backupSelection: snapshot.backupSelection.filter(path => paths.has(path)),
        ...(confirmationChanged ? { backupRemovalPending: null, removeScope: 'session',
          backupStatus: { key: 'dialog.backups.selectionChanged' }, backupError: null } : {}),
        backupContents: Object.fromEntries(Object.entries(snapshot.backupContents ?? {}).filter(([path]) => paths.has(path))),
      })
      return null
    } catch (error) {
      if (revision !== backupsRevision) return null
      store.set({ backupsLoading: false })
      if (!silent) publishBackupError({ key: 'error.requestFailed', params: { message: messageOf(error) } })
      return error
    }
  }

  const loadBackupContents = async (backup, { force = false } = {}) => {
    const path = backup?.path
    if (typeof path !== 'string' || path === '') return null
    const previous = store.getSnapshot().backupContents?.[path]
    if (previous?.loading === true && !force) return backupContentsRequests.get(path) ?? null
    if (!force && previous?.data) return previous.data
    const revision = (backupContentsRevision.get(path) ?? 0) + 1
    backupContentsRevision.set(path, revision)
    store.set({ backupContents: {
      ...(store.getSnapshot().backupContents ?? {}),
      [path]: { loading: true, data: null, error: null },
    } })
    let request
    request = (async () => { try {
      const payload = await call('contents', { path })
      const contents = payload?.contents
      if (!contents || typeof contents.available !== 'boolean' || !contents.declared || !Array.isArray(contents.items)) {
        throw new Error('Invalid backup file-list response')
      }
      if (backupContentsRevision.get(path) !== revision) return null
      store.set({ backupContents: {
        ...(store.getSnapshot().backupContents ?? {}),
        [path]: { loading: false, data: contents, error: null },
      } })
      return contents
    } catch (error) {
      if (backupContentsRevision.get(path) !== revision) return null
      store.set({ backupContents: {
        ...(store.getSnapshot().backupContents ?? {}),
        [path]: { loading: false, data: null, error: messageOf(error) },
      } })
      return null
    } finally {
      if (backupContentsRequests.get(path) === request) backupContentsRequests.delete(path)
    } })()
    backupContentsRequests.set(path, request)
    return request
  }

  const restoreOne = async (backup, { keepBackup = false } = {}) => {
    const state = store.getSnapshot()
    if (backupManagerBusy(state)) return
    backupsRevision += 1
    store.set({ restoreBusy: true, restoringPath: backup.path, removePending: null, backupRemovalPending: null, removeScope: 'session', backupsLoading: false, backupStatus: null, backupError: null, status: null, error: null })
    try {
      const payload = await mutate('restore', { path: backup.path, keepBackup: keepBackup === true })
      const restored = payload?.restored ?? {}
      const title = restored.title ?? backup.title
      // A restore whose cwd matches no Workspace lands in the Sidebar's native
      // 「未分组」 bucket — that is a success, so say where the session went
      // instead of reporting the attach step as a failure. `backupConsumed`
      // reports the copy this restore just removed.
      const consumed = restored.backupConsumed === true
      const key =
        restored.placement === 'ungrouped'
          ? consumed ? 'status.restoredUngroupedDone' : 'status.restoredUngrouped'
          : restored.attached === false
            ? 'status.restoredDetached'
            : consumed ? 'status.restoredDone' : 'status.restored'
      const status = { key, params: { title, reason: restored.reason ?? '' } }
      const details = [
        ...[['generatedFiles', 'status.restoreGenerated'], ['artifactFiles', 'status.restoreArtifacts'], ['attachmentFiles', 'status.restoreAttachments']]
          .flatMap(([field, prefix]) => ['restored', 'existing'].filter(metric => Number.isSafeInteger(restored[field]?.[metric]) && restored[field][metric] >= 0)
            .map(metric => ({ key: `${prefix}.${metric}`, params: { count: restored[field][metric] } }))),
        ...(restored.attachmentFiles?.legacy === true ? [{ key: 'status.restoreAttachmentsLegacy', params: {} }] : []),
        ...(restored.cleanupWarning ? [String(restored.cleanupWarning)] : []),
      ]
      if (consumed) {
        const backups = store.getSnapshot().backups
        if (Array.isArray(backups)) store.set({ backups: backups.filter(item => item.path !== backup.path),
          backupSelection: store.getSnapshot().backupSelection.filter(path => path !== backup.path) })
      }
      publishBackupStatus({ ...status, ...(details.length > 0 ? { details } : {}) })
      // The Host event feed only announces removals; a restore has no event,
      // so push the sidebar list refresh here or the row appears only after
      // the user reloads the page.
      refreshList()
      const refreshError = await refreshBackups({ silent: true })
      if (refreshError) {
        publishBackupStatus({
          ...status,
          details: [...details, { key: 'status.restoreRefreshFailed', params: { message: messageOf(refreshError) } }],
        })
      }
    } catch (error) {
      // Match only the session-exists refusal; file conflicts keep their reason.
      const sessionAlreadyExists = error?.code === 'session-backup/conflict'
        && /^session "[^"]+" already exists at .+/i.test(messageOf(error))
      if (error?.code === 'session-backup/deleting') {
        publishBackupError({ key: 'error.restoreDeleting', params: {} })
      } else if (sessionAlreadyExists) {
        // This backup-specific conflict belongs only in the backup workflow.
        // Never route it through the global error dialog when that context is gone.
        if (store.getSnapshot().dialog === 'backups') {
          publishBackupError({ key: 'error.restoreExists', params: {} })
        }
      } else {
        publishBackupError({ key: 'error.requestFailed', params: { message: messageOf(error) } })
      }
    } finally {
      store.set({ restoreBusy: false, restoringPath: null })
    }
  }

  const removeBackupRequest = async (backup, deletionScope) => {
    let operationId = null
    const payload = await mutate('remove', { path: backup.path, deletionScope }, id => { operationId = id })
    const removed = payload?.removed
    const warnings = [...new Set((Array.isArray(removed?.warnings) ? removed.warnings : [])
      .map(warning => String(warning ?? '').trim()).filter(Boolean))]
    const skipped = removed?.cleanupSkipped
    const skippedKey = skipped?.code === 'session-exists' && ['persistence', 'memory', 'directory'].includes(skipped.source)
      ? `status.backupCleanupSkipped.${skipped.source}`
      : skipped?.code === 'retained-backup' ? 'status.backupCleanupSkipped.backup' : undefined
    const details = [
      ...artifactCleanupDetails([removed?.cleanup]),
      ...attachmentCleanupDetails([removed?.attachments]),
      ...(skippedKey === undefined ? [] : [{ key: skippedKey, params: {} }]),
      ...(warnings.length > 0 ? [{ key: 'status.backupCleanupWarning', params: { message: warnings.join('; ') } }] : []),
    ]
    return { path: backup.path, title: backup.title ?? backup.path, success: true, operationId, warning: payload?.recordingWarning?.message ?? payload?.recordingWarning ?? null, details, removed }
  }
  const forgetBackup = path => {
    const current = store.getSnapshot()
    store.set({
      ...(Array.isArray(current.backups) ? { backups: current.backups.filter(item => item.path !== path) } : {}),
      backupSelection: current.backupSelection.filter(value => value !== path),
      backupContents: Object.fromEntries(Object.entries(current.backupContents ?? {}).filter(([key]) => key !== path)),
    })
  }
  const removeOne = async (backup, deletionScope = 'session') => {
    const state = store.getSnapshot()
    if (backupManagerBusy(state) || typeof backup?.path !== 'string') return
    backupsRevision += 1
    store.set({ removeBusy: true, backupsLoading: false, backupStatus: null, backupError: null, status: null, error: null })
    let status = { key: 'status.backupRemoved', params: {} }
    let details = []
    try {
      await loadBackupContents(backup)
      const options = backupFileOptions(store.getSnapshot(), [backup.path])
      const scope = backupDeletionScopeForFiles(normalizedDeletionScope(deletionScope), options)
      const result = await removeBackupRequest(backup, scope)
      details = result.details
      forgetBackup(backup.path)
      store.set({ removePending: null, removeScope: 'session' })
      publishBackupStatus({ ...status, ...(details.length > 0 ? { details } : {}),
        ...(result.warning ? { warning: result.warning } : {}), ...(result.operationId ? { operationId: result.operationId } : {}) })
      const refreshError = await refreshBackups({ silent: true })
      if (refreshError) publishBackupStatus({ ...status, details: [...details, { key: 'status.backupRemoveRefreshFailed', params: { message: messageOf(refreshError) } }] })
    } catch (error) {
      publishBackupError({ key: 'error.requestFailed', params: { message: messageOf(error) } })
    } finally {
      store.set({ removeBusy: false })
    }
  }

  let operationsRevision = 0
  const refreshOperations = async () => {
    const revision = ++operationsRevision
    store.set({ operationsLoading: true, operationsError: null })
    try {
      const payload = await call('operations')
      if (!Array.isArray(payload?.operations) || !Array.isArray(payload?.errors)) throw new Error('Invalid operation-history response')
      if (revision !== operationsRevision) return
      store.set({ operations: payload.operations, operationsReadErrors: payload.errors, operationsLoading: false })
    } catch (error) {
      if (revision !== operationsRevision) return
      store.set({ operationsLoading: false, operationsError: messageOf(error) })
    }
  }
  const assessOperation = async (operation, retry = false) => {
    const operationId = operation?.operationId
    const snapshot = store.getSnapshot()
    if (typeof operationId !== 'string' || !operationId || backupManagerBusy(snapshot)) return
    const assessed = snapshot.operationAssessments?.[operationId]
    if (retry && assessed?.canRetryCaches !== true && assessed?.canRetryAttachment !== true && assessed?.canRecoverBackup !== true) return
    operationsRevision += 1
    store.set({ operationBusy: { id: operationId, retry }, operationsLoading: false,
      operationErrors: { ...snapshot.operationErrors, [operationId]: null } })
    try {
      const payload = await call(retry ? 'operation-retry' : 'operation-check', { operationId })
      if (payload?.operation?.operationId !== operationId || typeof payload?.assessment?.status !== 'string'
        || typeof payload.assessment.summary !== 'string') throw new Error('Invalid operation-assessment response')
      const current = store.getSnapshot()
      store.set({ operations: (current.operations ?? []).some(item => item.operationId === operationId)
          ? current.operations.map(item => item.operationId === operationId ? payload.operation : item)
          : [payload.operation, ...(current.operations ?? [])],
        operationAssessments: { ...current.operationAssessments, [operationId]: payload.assessment } })
      if (retry) refreshList()
      return payload.assessment
    } catch (error) {
      store.set({ operationErrors: { ...store.getSnapshot().operationErrors, [operationId]: messageOf(error) } })
      return null
    } finally {
      store.set({ operationBusy: null })
    }
  }
  const checkOperation = operation => assessOperation(operation)
  const retryOperation = operation => assessOperation(operation, true)
  const verifyBackup = async backup => {
    const path = backup?.path
    if (typeof path !== 'string' || !path || backupManagerBusy(store.getSnapshot())) return null
    store.set({ verificationBusy: path, backupVerifications: { ...store.getSnapshot().backupVerifications,
      [path]: { loading: true, data: null, error: null } } })
    try {
      const payload = await call('verify', { path })
      const verification = payload?.verification
      if (verification?.path !== path || !['healthy', 'invalid', 'limited'].includes(verification.status)
        || typeof verification.verifiedAt !== 'string' || !Array.isArray(verification.errors)
        || !verification.checks || typeof verification.checks !== 'object') throw new Error('Invalid backup-verification response')
      store.set({ backupVerifications: { ...store.getSnapshot().backupVerifications,
        [path]: { loading: false, data: verification, error: null } } })
      return verification
    } catch (error) {
      const message = messageOf(error)
      store.set({ backupVerifications: { ...store.getSnapshot().backupVerifications,
        [path]: { loading: false, data: null, error: message } } })
      return null
    } finally {
      store.set({ verificationBusy: null })
    }
  }
  const selectedBackupSnapshot = () => {
    const snapshot = store.getSnapshot()
    const byPath = new Map((snapshot.backups ?? []).map(backup => [backup.path, backup]))
    return snapshot.backupSelection.map(path => byPath.get(path)).filter(backup => backup && typeof backup.path === 'string')
  }
  const prepareBackupRemoval = async () => {
    const initial = store.getSnapshot()
    if (backupManagerBusy(initial) || initial.dialog !== 'backups' || initial.backupView !== 'backups') return null
    const targets = selectedBackupSnapshot()
    if (targets.length === 0) return null
    const selected = targets.map(backup => backup.path)
    store.set({ backupBatchBusy: { kind: 'prepare', done: 0, total: targets.length }, backupBatchResult: null, backupError: null, removePending: null })
    const failures = []
    for (let index = 0; index < targets.length; index += 1) {
      const backup = targets[index]
      const contents = await loadBackupContents(backup)
      if (!contents) failures.push({ path: backup.path, title: backup.title ?? backup.path, success: false, error: store.getSnapshot().backupContents?.[backup.path]?.error ?? 'Backup contents unavailable' })
      store.set({ backupBatchBusy: { kind: 'prepare', done: index + 1, total: targets.length } })
    }
    const current = store.getSnapshot()
    const stillSelected = selected.every(path => current.backupSelection.includes(path))
    const live = new Map((current.backups ?? []).map(backup => [backup.path, backup]))
    const frozen = targets.map(backup => live.get(backup.path)).filter(Boolean)
    store.set({ backupBatchBusy: null })
    if (!stillSelected || frozen.length !== targets.length || current.dialog !== 'backups' || current.backupView !== 'backups') return null
    if (failures.length > 0) {
      store.set({ backupBatchResult: { kind: 'prepare', total: targets.length, succeeded: targets.length - failures.length, failed: failures.length, items: failures } })
      return null
    }
    store.set({ backupRemovalPending: frozen, removePending: null, removeScope: 'session', backupBatchResult: null })
    return frozen
  }
  const removeSelectedBackups = async () => {
    const initial = store.getSnapshot()
    const pending = Array.isArray(initial.backupRemovalPending) ? [...initial.backupRemovalPending] : []
    if (backupManagerBusy(initial) || initial.dialog !== 'backups' || initial.backupView !== 'backups' || pending.length === 0) return null
    const currentByPath = new Map((initial.backups ?? []).map(backup => [backup.path, backup]))
    const targets = pending.map(backup => currentByPath.get(backup?.path)).filter(Boolean)
    if (targets.length !== pending.length || targets.some(backup => {
      const entry = initial.backupContents?.[backup.path]
      return entry?.loading === true || entry?.error || !entry?.data
    })) {
      const items = pending.map(backup => ({ path: backup?.path, title: backup?.title ?? backup?.path, success: false,
        error: initial.backupContents?.[backup?.path]?.error ?? 'Backup contents are not ready' }))
      store.set({ backupBatchResult: { kind: 'remove', total: pending.length, succeeded: 0, failed: pending.length, items } })
      return null
    }
    const scopes = targets.map(backup => backupDeletionScopeForFiles(initial.removeScope, backupFileOptions(initial, [backup.path])))
    backupsRevision += 1
    store.set({ backupBatchBusy: { kind: 'remove', done: 0, total: targets.length }, backupsLoading: false, backupRemovalPending: null, backupStatus: null, backupError: null, backupBatchResult: null })
    const items = []
    for (let index = 0; index < targets.length; index += 1) {
      const backup = targets[index]
      try {
        const result = await removeBackupRequest(backup, scopes[index])
        items.push(result)
        forgetBackup(backup.path)
      } catch (error) {
        items.push({ path: backup.path, title: backup.title ?? backup.path, success: false,
          error: messageOf(error), operationId: error?.operationId ?? null })
      }
      store.set({ backupBatchBusy: { kind: 'remove', done: index + 1, total: targets.length } })
    }
    const succeeded = items.filter(item => item.success).length
    let result = { kind: 'remove', total: items.length, succeeded, failed: items.length - succeeded, items }
    store.set({ removeScope: 'session', removePending: null, backupRemovalPending: null, backupBatchResult: result })
    const refreshError = await refreshBackups({ silent: true })
    if (refreshError) result = { ...result, refreshError: messageOf(refreshError) }
    store.set({ backupBatchBusy: null, backupBatchResult: result })
    return result
  }
  const scanBackupLibrary = async () => {
    if (backupManagerBusy(store.getSnapshot())) return null
    store.set({ backupHealthLoading: true, backupHealthScan: null })
    try {
      const payload = await call('health', {})
      const health = payload?.health
      const counts = health?.summary
      if (!health || !['empty', 'healthy', 'limited', 'invalid', 'unavailable'].includes(health.status)
        || !['present', 'absent', 'unavailable'].includes(health.rootStatus)
        || typeof health.scannedAt !== 'string' || !Number.isFinite(Date.parse(health.scannedAt))
        || !counts || !['discovered', 'healthy', 'limited', 'invalid', 'unreadable', 'pending', 'issues'].every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0)
        || !Array.isArray(health.backups) || !Array.isArray(health.issues)) throw new Error('Invalid backup-library scan response')
      store.set({ backupHealthScan: health })
      return health
    } catch (error) {
      store.set({ backupHealthScan: { error: messageOf(error) } })
      return null
    } finally {
      store.set({ backupHealthLoading: false })
    }
  }

  const refreshCleanup = async () => {
    store.set({ cleanupLoading: true, cleanupError: null, cleanupSettingsError: null, cleanupStatus: null })
    try {
      const payload = await call('cleanup-settings')
      store.set({ cleanupSettings: cleanupSettingsOf(payload?.settings), cleanupLoading: false })
    } catch (error) {
      store.set({ cleanupLoading: false, cleanupSettings: null, cleanupError: messageOf(error), cleanupSettingsError: messageOf(error) })
    }
  }

  const previewCleanupRemoval = async (scope = 'selected') => {
    const snapshot = store.getSnapshot()
    if (backupManagerBusy(snapshot) || !cleanupFileViewActive(snapshot)) return null
    const revision = snapshot.cleanupDialogRevision
    const isCurrent = () => cleanupFileViewActive(store.getSnapshot()) && store.getSnapshot().cleanupDialogRevision === revision
    const body = scope === 'all'
      ? { scope: 'all' }
      : {
        scope: 'selected',
        items: [...new Set(snapshot.cleanupSelection)]
          .map(key => snapshot.cleanupLoadedFiles[key])
          .filter(cleanupFileSelectable)
          .map(file => ({ sessionId: file.sessionId, source: file.source, id: file.id })),
      }
    if (body.scope === 'selected' && body.items.length === 0) {
      store.set({ cleanupRemovalError: 'No files are selected' })
      return null
    }
    store.set({ cleanupRemovalBusy: true, cleanupRemovalError: null, cleanupRemovalResult: null })
    try {
      const payload = await call('cleanup-remove-preview', body)
      const plan = payload?.plan
      if (!isCurrent()) return null
      if (!plan || typeof plan.token !== 'string' || !plan.token || !Array.isArray(plan.files) || plan.files.length === 0
        || plan.count !== plan.files.length || plan.scope !== body.scope
        || !plan.files.every(cleanupFileSelectable)) throw new Error('Invalid cleanup removal preview')
      store.set({ cleanupRemovalPlan: plan, cleanupRemovalBusy: false, cleanupRemovalError: null })
      return plan
    } catch (error) {
      if (isCurrent()) store.set({ cleanupRemovalBusy: false, cleanupRemovalError: messageOf(error) })
      return null
    }
  }

  const confirmCleanupRemoval = async (acknowledged = false) => {
    const snapshot = store.getSnapshot()
    if (acknowledged !== true || !cleanupFileViewActive(snapshot) || backupManagerBusy(snapshot) || !snapshot.cleanupRemovalPlan?.token) return null
    store.set({ cleanupRemovalBusy: true, cleanupRemovalError: null })
    try {
      const payload = await call('cleanup-remove', { token: snapshot.cleanupRemovalPlan.token, confirmed: true })
      const result = payload?.result
      if (!result || !['removed', 'bytes', 'retained'].every(key => Number.isSafeInteger(result[key]) && result[key] >= 0)
        || !Array.isArray(result.failed)) throw new Error('Invalid cleanup removal result')
      store.set({
        cleanupRemovalBusy: false,
        cleanupRemovalPlan: null,
        cleanupRemovalResult: result,
        cleanupRemovalError: null,
        cleanupLoadedFiles: {},
        cleanupFileDetails: {},
        cleanupSelection: [],
        cleanupFileRevision: store.getSnapshot().cleanupFileRevision + 1,
      })
      await refreshCleanup()
      return result
    } catch (error) {
      store.set({ cleanupRemovalBusy: false, cleanupRemovalError: messageOf(error), cleanupRemovalPlan: null })
      return null
    }
  }

  const cancelCleanupRemoval = () => {
    if (store.getSnapshot().cleanupRemovalBusy) return
    store.set({ cleanupRemovalPlan: null, cleanupRemovalError: null })
  }

  const saveCleanupSetting = async (key, enabled) => {
    store.set({ cleanupSaving: true, cleanupError: null, cleanupSettingsError: null, cleanupStatus: null })
    try {
      const payload = await call('cleanup-settings', { [key]: enabled })
      if (typeof payload?.settings?.[key] !== 'boolean' || payload.settings[key] !== enabled) throw new Error('Cleanup setting was not saved')
      store.set({ cleanupSettings: cleanupSettingsOf(payload.settings), cleanupSaving: false, cleanupStatus: { key: 'cleanup.saved' } })
    } catch (error) {
      // Preserve the previous acknowledged setting; a failed save must not show
      // the proposed checkbox value as though the Host had accepted it.
      store.set({ cleanupSaving: false, cleanupError: messageOf(error), cleanupSettingsError: messageOf(error) })
    }
  }

  const saveCleanup = enabled => saveCleanupSetting('cleanupOnDelete', enabled)
  const saveAttachmentCleanup = enabled => saveCleanupSetting('cleanupAttachmentsOnDelete', enabled)

  const retryCleanup = async () => {
    store.set({ cleanupSaving: true, cleanupError: null, cleanupStatus: null })
    try {
      const payload = await call('cleanup-retry', {})
      if (!Array.isArray(payload?.results)) throw new Error('Invalid cleanup result')
      const summary = cleanupSummary(payload.results)
      const details = attachmentCleanupDetails(payload.results.filter(result => result?.kind === 'attachments'))
      const status = summary.failed.length > 0
        ? { key: 'cleanup.partial', params: { message: [...new Set(summary.failed.map(failure => failure?.reason ?? failure?.code ?? failure?.id ?? 'Unknown error'))].join('; ') } }
        : payload.results.length === 0
          ? { key: 'cleanup.none' }
          : { key: 'cleanup.done', params: { count: summary.removed } }
      store.set({
        cleanupSettings: cleanupSettingsOf(payload.settings),
        cleanupFileRevision: store.getSnapshot().cleanupFileRevision + 1,
        cleanupSaving: false,
        cleanupStatus: {
          ...status,
          ...(details.length > 0 ? { details } : {}),
        },
      })
    } catch (error) {
      store.set({ cleanupSaving: false, cleanupError: messageOf(error) })
    }
  }

  const loadCleanupInventory = () => call('cleanup-inventory')
  const loadCleanupFiles = sessionId => call('cleanup-files', { sessionId })
  const cleanupFileAction = (reference, action) => call('cleanup-file-action', {
    ...reference, action,
  })
  return { deleteOne, loadDeletionPreview, backupOne, backupMany, deleteMany, refreshBackups, loadBackupContents, restoreOne, removeOne, prepareBackupRemoval, removeSelectedBackups, refreshOperations, checkOperation, retryOperation, verifyBackup, scanBackupLibrary, refreshCleanup, saveCleanup, saveAttachmentCleanup, retryCleanup, previewCleanupRemoval, confirmCleanupRemoval, cancelCleanupRemoval, loadCleanupInventory, loadCleanupFiles, cleanupFileAction }
}

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 1024) return `${Math.max(0, Math.round(value || 0))} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let scaled = value / 1024
  let unit = 0
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024
    unit += 1
  }
  return `${scaled.toFixed(scaled >= 10 ? 0 : 1)} ${units[unit]}`
}

function formatWhen(iso) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return String(iso ?? '')
  return at.toLocaleString()
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

/** `sidebar.session.row.leading`: a checkbox on rows that show no status dots. */
function RowSelectCheckbox({ sessionId, t }) {
  const state = useStore()
  if (!state.selecting) return null
  return createElement(
    'div',
    {
      className: 'dshsb-row',
      // The row's own onClick opens the session; selecting must not navigate.
      onClick: (event) => event.stopPropagation(),
    },
    createElement(Checkbox, {
      checked: state.ids.includes(sessionId),
      onChange: () => store.toggleId(sessionId),
      label: t('row.toggle'),
      title: t('row.toggle'),
      className: 'dshsb-rowCheckbox',
    }),
  )
}

/** `sidebar.workspaces.session.menu.item`: select toggle + immediate backup. */
function SessionMenuItems({ sessionId, t, actions }) {
  const state = useStore()
  const selected = state.ids.includes(sessionId)
  return createElement(
    Fragment,
    null,
    createElement(MenuItemButton, {
      key: 'select',
      separatorBefore: true,
      icon: createElement(IconCheckOutlineRegular, { size: 14 }),
      onSelect: () => store.toggleFromMenu(sessionId),
      children: selected ? t('menu.deselect') : t('menu.select'),
    }),
    createElement(MenuItemButton, {
      key: 'backup',
      icon: createElement(IconArchiveOutlineRegular, { size: 14 }),
      onSelect: () => void actions.backupOne(sessionId),
      children: t('menu.backup'),
    }),
  )
}

/** `sidebar.footer.action`: the select-mode switch and the batch action bar. */
function FooterActions({ wide, t, actions }) {
  const state = useStore()
  const statusDetails = Array.isArray(state.status?.details)
    ? state.status.details
    : state.status?.details == null ? [] : [state.status.details]
  const announce = state.dialog !== 'backups'
  const count = state.ids.length
  const children = []
  if (!state.selecting) {
    children.push(
      createElement(
        Button,
        {
          key: 'select',
          size: 'sm',
          variant: 'outline',
          onClick: () => store.enterSelecting(),
          children: t('footer.select'),
        },
      ),
    )
    children.push(
      createElement(
        Button,
        {
          key: 'backups',
          size: 'sm',
          variant: 'outline',
          icon: createElement(IconArchiveOutlineRegular, { size: 14 }),
          onClick: () => store.openDialog('backups'),
          children: t('footer.backups'),
        },
      ),
    )
    children.push(createElement(Button, {
      key: 'cleanup', size: 'sm', variant: 'outline',
      onClick: () => store.openDialog('cleanup'),
      children: t('footer.cleanup'),
    }))
  } else {
    children.push(createElement('span', { key: 'count', className: 'dshsb-count' }, t('footer.count', { count })))
    children.push(
      createElement(
        Button,
        {
          key: 'backup',
          size: 'sm',
          disabled: count === 0,
          onClick: () => void actions.backupMany(state.ids),
          children: t('footer.backupSelected'),
        },
      ),
    )
    children.push(
      createElement(
        Button,
        {
          key: 'delete',
          size: 'sm',
          disabled: count === 0,
          onClick: () => store.openDialog('confirmDelete'),
          children: t('footer.deleteSelected'),
        },
      ),
    )
    children.push(
      createElement(
        Button,
        {
          key: 'clear',
          size: 'sm',
          disabled: count === 0,
          onClick: () => store.clearSelection(),
          children: t('footer.clear'),
        },
      ),
    )
    children.push(
      createElement(
        Button,
        { key: 'exit', size: 'sm', onClick: () => store.exitSelecting(), children: t('footer.exit') },
      ),
    )
  }
  return createElement(
    'div',
    { className: 'dshsb-footer', 'data-wide': wide === true ? 'true' : undefined },
    createElement('div', { className: 'dshsb-bar' }, ...children),
    createElement(
      'p',
      { className: 'dshsb-status', role: announce ? 'status' : undefined, 'aria-live': announce ? undefined : 'off' },
      state.status === null ? '' : t(state.status.key, state.status.params ?? {}),
    ),
    ...statusDetails.map((detail, index) => createElement('p', {
      key: `status-detail-${index}`,
      className: ['status.attachmentsFailed', 'status.artifactsFailed', 'status.backupCleanupWarning'].includes(detail?.key) ? 'dshsb-error' : 'dshsb-status',
      role: announce && ['status.attachmentsFailed', 'status.artifactsFailed', 'status.backupCleanupWarning'].includes(detail?.key) ? 'alert' : undefined,
      'aria-live': announce ? undefined : 'off',
    }, typeof detail === 'string' ? detail : t(detail.key, detail.params ?? {})),
    ),
    state.operationWarning && state.dialog !== 'backups' ? createElement('p', { className: 'dshsb-status', role: 'status' },
      t('operations.recordingWarning', state.operationWarning)) : null,
  )
}

function deletionFileDecision(file, scope) {
  if (file?.disposition === 'unknown') return 'unknown'
  if (file?.disposition === 'missing' || file?.status === 'missing') return 'missing'
  if (!['attachments', 'artifacts', 'delivered', 'generated'].includes(file?.source)
    || !['candidate', 'retained'].includes(file?.disposition)) return 'unknown'
  const selected = file.source === 'attachments' ? scope === 'attachments' || scope === 'all'
    : scope === 'generated' || scope === 'all'
  return selected ? file.disposition : 'unselected'
}

function deletionPreviewSummary(state, sessionIds, scope) {
  const summary = { count: 0, candidates: 0, retained: 0, missing: 0, unknown: 0, ready: true, blocked: false }
  const selectedSource = source => source === 'attachments' ? scope === 'attachments' || scope === 'all'
    : ['artifacts', 'delivered', 'generated'].includes(source) ? scope === 'generated' || scope === 'all' : scope !== 'session'
  for (const sessionId of sessionIds) {
    const entry = state.deletionPreviews?.[sessionId]
    if (!entry?.data || entry.loading || entry.error || (Number.isFinite(entry.data.expiresAt) && entry.data.expiresAt <= Date.now())) { summary.ready = false; continue }
    const group = entry.data
    if (scope !== 'session' && (typeof group.token !== 'string' || !group.token || !Array.isArray(group.backups) || (group.errors ?? []).some(issue => selectedSource(issue?.source)))) summary.blocked = true
    for (const file of Array.isArray(group.files) ? group.files : []) {
      summary.count += 1
      const decision = deletionFileDecision(file, scope)
      if (decision === 'candidate') summary.candidates += 1
      else if (decision === 'missing') summary.missing += 1
      else if (decision === 'unknown') { summary.unknown += 1; if (selectedSource(file?.source)) summary.blocked = true }
      else summary.retained += 1
    }
  }
  if (scope === 'session') summary.blocked = false
  else if (!summary.ready) summary.blocked = true
  return summary
}

function deletionActionLabel(state, sessionIds, scope, t, stop = false, batch = false) {
  const summary = deletionPreviewSummary(state, sessionIds, scope)
  if (batch) return t(summary.ready && summary.candidates > 0 ? 'deleteScope.batchFilesAction' : 'deleteScope.batchAction', { count: sessionIds.length, files: summary.candidates })
  const action = summary.ready && summary.candidates > 0 ? t('deleteScope.action.files', { count: summary.candidates }) : t(`deleteScope.action.${scope}`)
  return `${stop ? t('deleteScope.stopPrefix') : ''}${action}`
}

function deletionFileOptions(state, sessionIds) {
  const options = { attachments: { count: 0, unknown: false }, generated: { count: 0, unknown: false } }
  const category = source => source === 'attachments' ? 'attachments' : ['artifacts', 'delivered', 'generated'].includes(source) ? 'generated' : null
  const uncertain = source => { for (const kind of category(source) ? [category(source)] : Object.keys(options)) options[kind].unknown = true }
  for (const id of sessionIds) {
    const entry = state.deletionPreviews?.[id]
    const group = entry?.data
    if (!group || entry.loading || entry.error || !Array.isArray(group.files) || (Number.isFinite(group.expiresAt) && group.expiresAt <= Date.now())) { uncertain(); continue }
    for (const file of group.files) {
      if (file.disposition === 'missing' || (file.disposition !== 'unknown' && ['missing', 'backup-only'].includes(file.status))) continue
      const kind = category(file.source)
      if (kind) options[kind].count += 1
      if (!kind || !['candidate', 'retained'].includes(file.disposition) || ['unsafe', 'unverified'].includes(file.status)) uncertain(file.source)
    }
    for (const issue of group.errors ?? []) uncertain(issue.source)
    if (!Array.isArray(group.backups)) uncertain()
  }
  return options
}

function deletionScopeForFiles(value, options) {
  const included = kind => (value === kind || value === 'all') && (options[kind].count > 0 || options[kind].unknown)
  return included('generated') ? included('attachments') ? 'all' : 'generated' : included('attachments') ? 'attachments' : 'session'
}

/** Count only files actually included in a backup, keeping legacy gaps explicit. */
function backupFileOptions(state, paths) {
  const options = { attachments: { count: 0, unknown: false }, generated: { count: 0, unknown: false } }
  for (const path of paths) {
    const entry = state.backupContents?.[path]
    const contents = entry?.data
    for (const category of ['attachments', 'generated', 'artifacts']) {
      const option = options[category === 'artifacts' ? 'generated' : category]
      if (entry?.loading || entry?.error || contents?.available !== true || contents.declared?.[category] !== true) {
        option.unknown = true
        continue
      }
      const count = contents.includedCounts?.[category]
      if (Number.isSafeInteger(count) && count >= 0) option.count += count
      else if (contents.truncated !== true && Array.isArray(contents.items)) {
        option.count += contents.items.filter(item => item?.category === category && item.included === true).length
      } else option.unknown = true
    }
  }
  return options
}

/** Additional source cleanup needs a known, nonempty category in each backup. */
function backupDeletionScopeForFiles(value, options) {
  const included = kind => (value === kind || value === 'all') && options[kind].count > 0 && !options[kind].unknown
  return included('generated') ? included('attachments') ? 'all' : 'generated' : included('attachments') ? 'attachments' : 'session'
}

function DeletionImpact({ sessionIds, scope, t, actions, open = true }) {
  const state = useStore()
  const [limit, setLimit] = useState(50)
  const key = JSON.stringify(sessionIds)
  useEffect(() => {
    setLimit(50)
    if (open && sessionIds.length > 0 && typeof actions.loadDeletionPreview === 'function') void actions.loadDeletionPreview(sessionIds)
  }, [key, open, state.deletionPreviewRevision])
  const summary = deletionPreviewSummary(state, sessionIds, scope)
  const loading = sessionIds.some(id => state.deletionPreviews?.[id]?.loading)
  const retry = () => { void actions.loadDeletionPreview(sessionIds, { force: true }) }
  if (Object.values(deletionFileOptions(state, sessionIds)).every(option => option.count === 0 && !option.unknown)) return null
  return createElement('section', { className: 'dshsb-delete-impact', 'aria-label': t('deleteImpact.title'), 'aria-busy': loading },
    loading ? createElement('p', { className: 'dshsb-pending', role: 'status' }, t('deleteImpact.loading')) : null,
    ...sessionIds.map(sessionId => {
      const entry = state.deletionPreviews?.[sessionId]
      const group = entry?.data
      if (!group) return entry?.loading ? null : createElement('div', { key: sessionId },
        createElement('p', { className: entry?.error ? 'dshsb-error' : 'dshsb-pending', role: entry?.error ? 'alert' : 'status' },
          entry?.errorKey ? t(entry.errorKey) : t(entry?.error ? 'deleteImpact.partial' : 'deleteImpact.notLoaded')),
        entry?.error ? createElement(Button, { size: 'sm', onClick: retry, children: t('deleteImpact.retry') }) : null,
      )
      const files = (Array.isArray(group.files) ? group.files : []).filter(file => file.disposition === 'unknown' || (file.disposition !== 'missing' && !['missing', 'backup-only'].includes(file.status)))
      const errors = Array.isArray(group.errors) ? group.errors : []
      const expired = Number.isFinite(group.expiresAt) && group.expiresAt <= Date.now()
      const incomplete = errors.length > 0 || !Array.isArray(group.backups) || files.some(file => deletionFileDecision(file, 'all') === 'unknown')
      if (files.length === 0 && !incomplete && !expired) return null
      return createElement('div', { key: sessionId, className: 'dshsb-delete-impact-group' },
        sessionIds.length > 1 ? createElement('p', { className: 'dshsb-itemTitle' }, group.title || sessionId) : null,
        incomplete || expired ? createElement('p', { className: 'dshsb-error', role: 'alert' }, t(expired ? 'deleteImpact.changed' : 'deleteImpact.partial')) : null,
        errors.length > 0 ? createElement('details', { className: 'dshsb-impact-diagnostics' },
          createElement('summary', null, t('cleanup.fileDiagnostics')),
          ...errors.map((issue, index) => createElement('p', { key: index }, issue.reason ?? issue.message ?? String(issue))),
        ) : null,
        files.length > 0 ? createElement('details', null,
          createElement('summary', null, t('deleteImpact.files', { count: files.length })),
          createElement('ul', { className: 'dshsb-impact-files' }, ...files.slice(0, limit).map(file => {
            const decision = deletionFileDecision(file, scope)
            const source = ['artifacts', 'attachments', 'delivered', 'generated'].includes(file.source) ? file.source : 'unknown'
            const reasonCodes = ['verify-at-execution', 'final-backup-reference', 'upload-reference-checks', 'user-input', 'outside-owned-workspace', 'read-only-source', 'original-missing', 'source-unverified', 'upload-unverified']
            const reasonKey = file.reasonCode === 'verify-at-execution' && file.kind === 'generated-directory' ? 'generated-directory' : file.reasonCode
            const reason = reasonCodes.includes(file.reasonCode) ? t(`deleteImpact.reason.${reasonKey}`) : file.reason
            return createElement('li', { key: `${file.source}:${file.id}`, 'data-decision': decision },
              createElement('strong', null, file.name || file.names?.[0] || t('backupFiles.unnamed')),
              createElement('span', { className: 'dshsb-backup-files-note' }, ` · ${t(`deleteImpact.source.${source}`)}${Number.isSafeInteger(file.bytes) && file.bytes >= 0 ? ` · ${formatBytes(file.bytes)}` : ''}`),
              createElement('p', { className: 'dshsb-impact-decision' }, t(`deleteImpact.decision.${decision}`)),
              decision !== 'unselected' && reason ? createElement('p', { className: 'dshsb-backup-files-note' }, reason) : null,
              decision !== 'unselected' && file.reason && reason !== file.reason ? createElement('details', { className: 'dshsb-impact-diagnostics' },
                createElement('summary', null, t('cleanup.fileDiagnostics')),
                createElement('p', { className: 'dshsb-backup-files-note' }, file.reason),
              ) : null,
              ...[...new Set(Array.isArray(file.paths) ? file.paths : [])].map(path => createElement('code', { key: path, className: 'dshsb-impact-path' }, path)),
            )
          })),
          files.length > limit ? createElement(Button, { size: 'sm', onClick: () => setLimit(value => value + 50), children: t('deleteImpact.more', { count: files.length - limit }) }) : null,
        ) : null,
        incomplete || expired ? createElement(Button, { size: 'sm', disabled: loading, onClick: retry, children: t('deleteImpact.retry') }) : null,
      )
    }),
    summary.blocked ? createElement('p', { className: 'dshsb-error' }, t('deleteImpact.blocked')) : null,
  )
}

function DeleteScopeOptions({ value, onChange, t, disabled = false, name = 'deletionScope', localePrefix = 'deleteScope', options = null }) {
  const kinds = ['attachments', 'generated'].filter(kind => !options || (localePrefix === 'backupDeleteScope'
    ? options[kind].count > 0 && !options[kind].unknown
    : options[kind].count > 0 || options[kind].unknown))
  if (kinds.length === 0) return null
  const selected = { attachments: value === 'attachments' || value === 'all', generated: value === 'generated' || value === 'all' }
  const toggle = (kind, event) => {
    if (disabled) return
    const next = { ...selected, [kind]: typeof event?.target?.checked === 'boolean' ? event.target.checked : !selected[kind] }
    if (next[kind] && options?.[kind].unknown) return
    onChange(next.generated ? next.attachments ? 'all' : 'generated' : next.attachments ? 'attachments' : 'session')
  }
  return createElement('fieldset', { className: 'dshsb-delete-scope', disabled },
    createElement('legend', null, t(`${localePrefix}.legend`)),
    ...kinds.map(kind => createElement('label',
      { key: kind, className: 'dshsb-delete-scope-option' },
      createElement('input', {
        type: 'checkbox', name: `${name}-${kind}`, value: kind, checked: selected[kind], disabled: disabled || (!!options?.[kind].unknown && !selected[kind]),
        onChange: event => toggle(kind, event),
      }),
      createElement('span', null, t(`${localePrefix}.${kind}Option`), options ? t(options[kind].unknown ? 'deleteScope.unknown' : 'deleteScope.count', { count: options[kind].count }) : null,
        createElement('small', null, t(`${localePrefix}.${kind}OptionDesc`))),
    )),
  )
}

/** The batch-delete confirmation. */
function ConfirmDeleteDialog({ open, t, actions }) {
  const state = useStore()
  const [busy, setBusy] = useState(false)
  const options = deletionFileOptions(state, state.ids)
  const scope = deletionScopeForFiles(state.batchDeleteScope, options)
  const close = () => {
    if (!busy) store.closeDialog()
  }
  const confirm = () => {
    const snapshot = store.getSnapshot()
    const ids = snapshot.ids
    const scope = deletionScopeForFiles(snapshot.batchDeleteScope, deletionFileOptions(snapshot, ids))
    if (busy || ids.length === 0) return
    if (deletionPreviewSummary(snapshot, ids, scope).blocked) {
      void actions.loadDeletionPreview(ids, { force: true })
      return
    }
    const previewTokens = scope === 'session' ? {} : Object.fromEntries(ids.map(id => [id, snapshot.deletionPreviews[id].data.token]))
    setBusy(true)
    store.closeDialog()
    void actions.deleteMany(ids, scope, { previewTokens }).finally(() => setBusy(false))
  }
  return createElement(Modal, {
    open,
    onClose: close,
    title: t('dialog.delete.title'),
    description: t('dialog.delete.description', { count: state.ids.length }),
    closeLabel: t('dialog.close'),
    children: createElement(Fragment, null,
      createElement(DeleteScopeOptions, {
        name: 'batch-deletionScope', value: scope, options, onChange: store.setBatchDeleteScope, t, disabled: busy,
      }),
      createElement(DeletionImpact, { sessionIds: state.ids, scope, t, actions, open }),
    ),
    footer: createElement(
      Fragment,
      null,
      createElement(
        Button,
        { key: 'cancel', onClick: close, disabled: busy, 'data-modal-autofocus': true, children: t('dialog.delete.cancel') },
      ),
      createElement(Button, {
        key: 'confirm',
        variant: 'primary',
        onClick: confirm,
        disabled: busy || state.ids.length === 0 || deletionPreviewSummary(state, state.ids, scope).blocked,
        children: deletionActionLabel(state, state.ids, scope, t, false, true),
      }),
    ),
  })
}

/** Read-only manifest snapshot; scope changes alter every per-item status. */
function BackupContents({ contents, backup, scope, t, actions }) {
  const section = (children) => createElement('section', { className: 'dshsb-backup-files', 'aria-label': t('backupFiles.title') },
    createElement('h4', { className: 'dshsb-backup-files-title' }, t('backupFiles.title')),
    ...children,
  )
  if (!contents || contents.loading) return section([
    createElement('p', { className: 'dshsb-backup-files-note', role: 'status' }, t('backupFiles.loading')),
  ])
  if (contents.error) return section([
    createElement('p', { className: 'dshsb-error', role: 'alert' }, t('backupFiles.loadFailed', { message: contents.error })),
    createElement(Button, { key: 'retry', size: 'sm', onClick: () => { void actions.loadBackupContents(backup, { force: true }) }, children: t('backupFiles.retry') }),
  ])
  const data = contents.data
  if (data?.available !== true) return section([
    createElement('p', { className: 'dshsb-backup-files-note' }, t('backupFiles.unavailable')),
  ])
  const items = Array.isArray(data.items) ? data.items : []
  const categories = ['generated', 'artifacts', 'attachments']
  const partial = categories.some(category => data.declared?.[category] !== true)
  if (!partial && items.length === 0 && categories.every(category => data.counts?.[category] === 0)) return null
  const groups = categories.map(category => {
    const heading = createElement('h5', { key: `${category}-heading`, className: 'dshsb-backup-files-category' }, t(`backupFiles.group.${category}`))
    if (data.declared?.[category] !== true) return createElement(Fragment, { key: category },
      heading,
      createElement('p', { className: 'dshsb-backup-files-note' }, t('backupFiles.unknown')),
    )
    const groupItems = items.filter(item => item?.category === category)
    if (groupItems.length === 0) return data.truncated === true && Number.isSafeInteger(data.counts?.[category]) && data.counts[category] > 0
      ? createElement(Fragment, { key: category }, heading,
        createElement('p', { className: 'dshsb-backup-files-note' }, t('backupFiles.categoryTruncated', { count: data.counts[category] })))
      : null
    const shouldAttemptCategory = category === 'attachments'
      ? scope === 'attachments' || scope === 'all'
      : scope === 'generated' || scope === 'all'
    return createElement(Fragment, { key: category }, heading,
      createElement('ul', {
        className: 'dshsb-backup-file-list',
        tabIndex: 0,
        'aria-label': t(`backupFiles.group.${category}`),
      }, ...groupItems.map(item => {
        const attempt = item.included === true && shouldAttemptCategory
        const statusKey = item.included !== true ? 'backupFiles.notIncluded' : attempt ? 'backupFiles.tryClean' : 'backupFiles.retain'
        const names = Array.isArray(item.names) && item.names.length > 0 ? item.names : [t('backupFiles.unnamed')]
        const text = [t(`backupFiles.kind.${item.kind}`), ...names].join(' · ')
        return createElement('li', {
          key: item.id,
          className: 'dshsb-backup-file',
          'data-cleanup': attempt ? 'attempt' : 'retain',
        },
        createElement('span', { className: 'dshsb-backup-file-name' },
          text,
          Number.isSafeInteger(item.bytes) && item.bytes > 0 ? ` · ${formatBytes(item.bytes)}` : '',
          Number.isSafeInteger(item.moreNames) && item.moreNames > 0 ? ` · ${t('backupFiles.moreNames', { count: item.moreNames })}` : '',
        ),
        createElement('span', { className: 'dshsb-backup-file-status', 'data-cleanup': attempt ? 'attempt' : 'retain' }, t(statusKey)),
        )
      })),
    )
  })
  const total = Object.values(data.counts ?? {}).reduce((sum, count) => sum + (Number.isSafeInteger(count) && count > 0 ? count : 0), 0)
  return section([
    ...(partial ? [createElement('p', { key: 'partial', className: 'dshsb-backup-files-note' }, t('backupFiles.partial'))] : []),
    ...groups,
    ...(data.truncated === true ? [createElement('p', { key: 'truncated', className: 'dshsb-backup-files-note' }, t('backupFiles.truncated', { count: total, shown: items.length }))] : []),
  ])
}

/** Read-only assessments expose only the limited follow-up actions offered by the Host. */
function OperationHistory({ t, actions }) {
  const state = useStore()
  const busy = backupManagerBusy(state)
  const errors = Array.isArray(state.operationsReadErrors) ? state.operationsReadErrors : []
  const records = Array.isArray(state.operations) ? state.operations : []
  return createElement('div', { className: 'dshsb-operations', 'aria-busy': state.operationsLoading || busy },
    createElement(Button, { key: 'refresh-operations', size: 'sm', disabled: busy || state.operationsLoading,
      onClick: () => void actions.refreshOperations(), children: t('operations.refresh') }),
    state.operationsLoading ? createElement('p', { role: 'status', className: 'dshsb-pending' }, t('operations.loading')) : null,
    state.operationsError ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('operations.error', { message: state.operationsError })) : null,
    ...errors.map((issue, index) => createElement('p', { key: `read-error-${index}`, className: 'dshsb-error' },
      t('operations.recordError', { message: String(issue?.reason ?? issue?.message ?? issue) }))),
    records.length === 0 && !state.operationsLoading && !state.operationsError && errors.length === 0
      ? createElement('p', { className: 'dshsb-empty' }, t('operations.empty')) : null,
    createElement('ul', { className: 'dshsb-list' }, ...records.map(record => {
      const id = record?.operationId
      const assessment = state.operationAssessments?.[id]
      const issue = state.operationErrors?.[id]
      const working = state.operationBusy?.id === id
      const status = ['running', 'completed', 'failed'].includes(record.status) ? t(`operations.status.${record.status}`) : String(record.status ?? '')
      const stageKey = `operations.stage.${record.stage}`
      const translatedStage = t(stageKey)
      const stage = translatedStage === stageKey ? String(record.stage ?? '') : translatedStage
      const authorization = record.authorization ?? record.request
      const authorizationDetails = authorization && typeof authorization === 'object' ? [
        ...(DELETION_SCOPES.includes(authorization.deletionScope) ? [t(`deleteScope.${authorization.deletionScope}`)] : []),
        ...(authorization.stopActivity === true ? [t('operations.stopActivity')] : []),
        ...(typeof authorization.keepBackup === 'boolean'
          ? [t(authorization.keepBackup ? 'operations.keepBackup' : 'operations.consumeBackup')] : []),
      ] : []
      const retry = (flag, label) => assessment?.[flag] === true ? createElement(Button, {
        key: flag, size: 'sm', disabled: busy, onClick: () => void actions.retryOperation(record), children: t(label),
      }) : null
      return createElement('li', { key: id, className: 'dshsb-item dshsb-operation', 'data-operation-id': id },
        createElement('div', { className: 'dshsb-itemMain' },
          createElement('span', { className: 'dshsb-itemTitle' }, t(`operations.kind.${record.kind}`), ' · ', status),
          createElement('span', { className: 'dshsb-itemMeta' }, formatWhen(record.updatedAt ?? record.createdAt)),
          createElement('code', { className: 'dshsb-impact-path' }, String(record.sessionId ?? record.path ?? '')),
          createElement('span', { className: 'dshsb-itemMeta' }, t('operations.id', { id })),
          createElement('span', { className: 'dshsb-itemMeta' }, t('operations.stage', { stage })),
          authorizationDetails.length > 0 ? createElement('span', { className: 'dshsb-itemMeta' },
            t('operations.authorization', { details: authorizationDetails.join(' · ') })) : null,
          record.error ? createElement('p', { className: 'dshsb-error' }, messageOf(record.error)) : null,
          assessment ? createElement('p', { role: 'status', className: 'dshsb-status' }, assessment.summary) : null,
          issue ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('operations.actionError', { message: issue })) : null,
          assessment?.canRetryCaches === true || assessment?.canRetryAttachment === true || assessment?.canRecoverBackup === true
            ? createElement('p', { className: 'dshsb-pending' }, t('operations.retryHint')) : null,
          createElement('div', { className: 'dshsb-itemActions' },
            createElement(Button, { key: 'check-operation', size: 'sm', disabled: busy,
              onClick: () => void actions.checkOperation(record),
              children: t(working ? state.operationBusy.retry ? 'operations.retrying' : 'operations.checking' : 'operations.check') }),
            retry('canRetryCaches', 'operations.retryCaches'),
            retry('canRetryAttachment', 'operations.retryAttachment'),
            retry('canRecoverBackup', 'operations.recoverBackup'),
          ),
        ),
      )
    })),
  )
}

/** Actions for the independent backup-snapshot selection. */
function BackupSelectionToolbar({ t, actions }) {
  const state = useStore()
  const backups = Array.isArray(state.backups) ? state.backups : []
  const paths = backups.map(backup => backup.path).filter(path => typeof path === 'string' && path !== '')
  const selected = (state.backupSelection ?? []).filter(path => paths.includes(path))
  const locked = backupManagerBusy(state) || Array.isArray(state.backupRemovalPending) || state.removePending !== null
  const all = paths.length > 0 && selected.length === paths.length
  const progress = state.backupBatchBusy
  const result = state.backupBatchResult
  return createElement('div', { className: 'dshsb-backup-selection', 'aria-busy': progress ? true : undefined },
    createElement('label', { className: 'dshsb-backup-select-all' },
      createElement('input', { type: 'checkbox', name: 'backupSelectAll', checked: all,
        disabled: locked || paths.length === 0, onChange: () => store.toggleAllBackups() }),
      t('dialog.backups.selectAll'),
    ),
    createElement('p', { className: 'dshsb-backup-selected-count', 'aria-live': 'polite' },
      t('dialog.backups.selected', { count: selected.length })),
    createElement('div', { className: 'dshsb-itemActions' },
      createElement(Button, { key: 'removeSelected', size: 'sm', className: 'dshsb-danger', disabled: locked || selected.length === 0,
        onClick: () => { if (!locked) void actions.prepareBackupRemoval() },
        children: t('dialog.backups.removeSelected') }),
      selected.length > 0 ? createElement(Button, { key: 'clearSelection', size: 'sm', disabled: locked,
        onClick: () => { if (!locked) store.clearBackupSelection() }, children: t('dialog.backups.clearSelection') }) : null,
    ),
    progress ? createElement('p', { className: 'dshsb-pending', role: 'status' },
      t(`dialog.backups.batchProgress.${progress.kind}`, { done: progress.done, total: progress.total })) : null,
    result ? createElement('section', { className: 'dshsb-backup-batch-results', 'data-kind': result.kind, role: 'status' },
      createElement('p', null, t(`dialog.backups.batchResult.${result.kind}`, { succeeded: result.succeeded, failed: result.failed })),
      result.refreshError ? createElement('p', { className: 'dshsb-error' }, result.refreshError) : null,
      Array.isArray(result.items) && result.items.length > 0 ? createElement('details', { className: 'dshsb-backup-batch-details' },
        createElement('summary', null, t('dialog.backups.batchResult.details', { count: result.items.length })),
        createElement('ul', null, ...result.items.map((item, index) => createElement('li', { key: `${item.path ?? index}:${index}` },
          createElement('strong', null, item.title || item.path || ''), ' · ',
          item.success === true && result.kind === 'remove' ? t('dialog.backups.batchResult.removed')
            : item.success !== true ? t('dialog.backups.batchResult.failed', { message: item.error ?? item.warning ?? '' }) : '',
          item.operationId ? createElement('p', { className: 'dshsb-itemMeta' }, t('operations.failureId', { id: item.operationId })) : null,
          item.warning ? createElement('p', { className: 'dshsb-itemWarn' }, item.warning) : null,
          Array.isArray(item.details) ? item.details.map((detail, detailIndex) => createElement('p', { key: detailIndex, className: 'dshsb-itemMeta' },
            typeof detail === 'string' ? detail : t(detail.key, detail.params ?? {}))) : null,
        ))),
      ) : null,
    ) : null,
  )
}

/** A frozen batch snapshot list, with optional cleanup choices for known contents. */
function BackupRemovalConfirmation({ t, actions }) {
  const state = useStore()
  const backups = Array.isArray(state.backupRemovalPending) ? state.backupRemovalPending : null
  if (!backups) return null
  const paths = backups.map(backup => backup.path)
  const contents = paths.map(path => state.backupContents?.[path])
  const ready = backups.length > 0 && contents.every(entry => entry && entry.loading !== true && entry.error == null && entry.data != null)
  const optionsByBackup = backups.map(backup => backupFileOptions(state, [backup.path]))
  const options = { attachments: { count: 0, unknown: false }, generated: { count: 0, unknown: false } }
  for (const current of optionsByBackup) for (const kind of Object.keys(options)) {
    if (current[kind].count > 0 && !current[kind].unknown) {
      options[kind].count += current[kind].count
      options[kind].unknown = false
    } else if (current[kind].unknown && options[kind].count === 0) options[kind].unknown = true
  }
  const scope = backupDeletionScopeForFiles(state.removeScope, options)
  const busy = backupManagerBusy(state)
  const confirm = () => {
    const current = store.getSnapshot()
    if (!Array.isArray(current.backupRemovalPending) || current.backupRemovalPending.length !== backups.length
      || current.backupRemovalPending.some((backup, index) => backup.path !== backups[index].path)
      || !Array.isArray(current.backups) || backups.some(backup => !current.backups.some(item => item.path === backup.path))) return
    const currentContents = backups.map(backup => current.backupContents?.[backup.path])
    if (currentContents.some(entry => !entry || entry.loading === true || entry.error != null || entry.data == null)) return
    void actions.removeSelectedBackups()
  }
  return createElement('section', { className: 'dshsb-backup-batch-remove', role: 'group', 'aria-label': t('dialog.backups.batchRemoveTitle', { count: backups.length }), 'aria-busy': busy || undefined },
    createElement('p', { className: 'dshsb-itemTitle' }, t('dialog.backups.batchRemoveTitle', { count: backups.length })),
    createElement(DeleteScopeOptions, { name: 'batch-backup-deletionScope', localePrefix: 'backupDeleteScope',
      value: scope, options, onChange: store.setRemoveScope, t, disabled: busy }),
    backups.map((backup, index) => {
      const entry = contents[index]
      const error = entry?.error
      const itemOptions = optionsByBackup[index]
      const showDetails = Object.values(itemOptions).some(option => option.count > 0 || option.unknown)
      if (!error && entry?.data?.available === true && !showDetails) return null
      return createElement('details', { key: backup.path, className: 'dshsb-backup-impact-details', open: error || entry?.data?.available === false || undefined },
        createElement('summary', null, backup.title || backup.path),
        error ? createElement('p', { className: 'dshsb-error', role: 'alert' }, t('backupFiles.loadFailed', { message: error }))
          : entry?.loading === true || entry?.data == null ? createElement('p', { className: 'dshsb-pending', role: 'status' }, t('backupFiles.loading'))
            : entry.data.available === false ? createElement('p', { className: 'dshsb-backup-files-note' }, t('backupFiles.unavailable'))
              : null,
        entry?.data?.available === true ? createElement(BackupContents, { contents: entry, backup, scope: backupDeletionScopeForFiles(state.removeScope, itemOptions), t, actions }) : null,
        error ? createElement(Button, { key: 'retry', size: 'sm', disabled: busy,
          onClick: () => { if (!busy) void actions.loadBackupContents(backup, { force: true }) }, children: t('backupFiles.retry') }) : null,
      )
    }),
    createElement('div', { className: 'dshsb-itemActions' },
      createElement(Button, { key: 'cancelBatchRemove', size: 'sm', disabled: busy,
        onClick: () => { if (!busy) store.setBackupRemovalPending(null) }, children: t('dialog.delete.cancel') }),
      createElement(Button, { key: 'confirmBatchRemove', size: 'sm', className: 'dshsb-danger', disabled: busy || !ready,
        onClick: confirm, children: t('dialog.backups.batchRemoveConfirm', { count: backups.length }) }),
    ),
  )
}

/** One backup row: metadata, verification, restore, and an explicit scoped remove confirmation. */
function BackupRow({ backup, pending, t, actions }) {
  const state = useStore()
  const busy = backupManagerBusy(state)
  const batchPending = Array.isArray(state.backupRemovalPending)
  const blocked = busy || batchPending
  const rowActionsBlocked = blocked || state.removePending !== null
  const selected = (state.backupSelection ?? []).includes(backup.path)
  const restoring = state.restoreBusy && state.restoringPath === backup.path
  const verification = state.backupVerifications?.[backup.path]
  const contents = state.backupContents?.[backup.path]
  const options = backupFileOptions(state, [backup.path])
  const scope = backupDeletionScopeForFiles(state.removeScope, options)
  const contentsReady = contents !== undefined && contents.loading !== true && contents.error == null && contents.data != null
  const hasContents = !contentsReady || Object.values(options).some(option => option.count > 0 || option.unknown)
  const confirmationId = `dshsb-backup-remove-${encodeURIComponent(backup.path)}`
  const restore = () => {
    const snapshot = store.getSnapshot()
    if (backupManagerBusy(snapshot) || Array.isArray(snapshot.backupRemovalPending) || snapshot.removePending !== null || backup.restorable === false) return
    if (Array.isArray(snapshot.backups) && !snapshot.backups.includes(backup)) return
    void actions.restoreOne(backup, { keepBackup: snapshot.restoreKeepBackup?.[backup.path] === true })
  }
  const confirm = () => {
    const snapshot = store.getSnapshot()
    const loaded = snapshot.backupContents?.[backup.path]
    if (backupManagerBusy(snapshot) || Array.isArray(snapshot.backupRemovalPending) || snapshot.removePending !== backup.path
      || loaded === undefined || loaded.loading === true || loaded.error != null || loaded.data == null) return
    if (Array.isArray(snapshot.backups) && !snapshot.backups.some(item => item.path === backup.path)) return
    void actions.removeOne(backup, backupDeletionScopeForFiles(snapshot.removeScope, backupFileOptions(snapshot, [backup.path])))
  }
  const version = Number.isSafeInteger(backup.version) && backup.version > 0 ? backup.version : null
  const payloadsKnown = ['generated', 'artifacts', 'attachments'].every(field => typeof backup.payloads?.[field] === 'boolean')
  const capabilities = payloadsKnown ? [
    ...(backup.payloads.generated ? ['generatedPayload'] : []),
    ...(backup.payloads.artifacts ? ['artifactPayload'] : []),
    ...(backup.payloads.attachments ? ['attachmentPayload'] : version === 3 ? ['attachmentReferences'] : version >= 4 ? ['attachmentMissing'] : []),
  ] : ['payloadUnknown']
  if (capabilities.length === 0) capabilities.push('noPayload')
  const inconsistent = Array.isArray(backup.inconsistent) ? backup.inconsistent.length : 0
  const notices = []
  if (backup.warning) notices.push(backup.warning)
  else if (backup.consistent === false || inconsistent > 0) notices.push(t('dialog.backups.inconsistent', { count: inconsistent }))
  if (backup.restorable === false) notices.push(t('dialog.backups.notRestorable'))
  const verificationChecks = Object.entries(verification?.data?.checks ?? {})
  const verificationErrors = Array.isArray(verification?.data?.errors) ? verification.data.errors : []
  return createElement(
    'li',
    { className: 'dshsb-item dshsb-backup-row', 'data-backup-path': backup.path, 'data-selected': selected ? 'true' : undefined, 'data-remove-pending': pending ? 'true' : undefined, 'aria-busy': restoring || (pending && state.removeBusy) ? true : undefined },
    createElement('label', { className: 'dshsb-backup-check' },
      createElement('input', { type: 'checkbox', name: 'backupSelection', value: backup.path, checked: selected,
        disabled: rowActionsBlocked,
        onChange: () => store.toggleBackup(backup.path),
      }),
      createElement('span', { className: 'dshsb-visually-hidden' }, t('dialog.backups.select', { title: backup.title })),
    ),
    createElement(
      'div',
      { className: 'dshsb-itemMain' },
      createElement('span', { className: 'dshsb-itemTitle' }, backup.title),
      createElement(
        'span',
        { className: 'dshsb-itemMeta' },
        `${formatWhen(backup.createdAt)} · ${formatBytes(backup.bytes)}`,
      ),
      createElement('details', { className: 'dshsb-backup-metadata' },
        createElement('summary', null, t('dialog.backups.metadata')) ,
        createElement('span', { className: 'dshsb-itemMeta' },
        version === null ? t('dialog.backups.versionUnknown') : t('dialog.backups.version', { version }),
        ),
        ...capabilities.map(capability => createElement('span', { key: capability, className: 'dshsb-itemMeta' }, t(`dialog.backups.${capability}`))),
      ),
      ...notices.map((notice, index) => createElement('p', { key: `backup-notice-${index}`, className: 'dshsb-itemWarn' }, notice)),
      createElement('label', { className: 'dshsb-restore-keep' },
        createElement('input', { type: 'checkbox', name: 'keepBackup', checked: state.restoreKeepBackup?.[backup.path] === true, disabled: rowActionsBlocked,
          onChange: event => {
            const current = store.getSnapshot()
            if (!backupManagerBusy(current) && !Array.isArray(current.backupRemovalPending)) store.set({ restoreKeepBackup: { ...current.restoreKeepBackup, [backup.path]: event.target.checked === true } })
          } }),
        t('dialog.backups.keepBackup'),
      ),
      verification?.data ? createElement('div', { className: 'dshsb-backup-verification' },
        createElement('p', { className: verification.data.status === 'invalid' ? 'dshsb-error' : 'dshsb-status', role: verification.data.status === 'invalid' ? 'alert' : 'status' },
          t('verification.summary', { status: t(`verification.${verification.data.status}`), time: formatWhen(verification.data.verifiedAt) })),
        verificationChecks.length + verificationErrors.length > 0 ? createElement('details', { className: 'dshsb-verification-details' },
          createElement('summary', null, t('verification.details', { count: verificationChecks.length + verificationErrors.length })),
          ...verificationChecks.map(([part, check]) => createElement('p', { key: part, className: 'dshsb-itemMeta' },
            t(`verification.part.${part}`), ' · ', t(`verification.${['healthy', 'invalid', 'unverified'].includes(check?.status) ? check.status : 'unverified'}`),
            check?.legacy === true ? ` · ${t('verification.legacy')}` : '',
            check?.reason ? ` · ${check.reason}` : '',
          )),
          ...verificationErrors.map((issue, index) => createElement('p', { key: `verify-error-${index}`, className: 'dshsb-error' }, String(issue?.reason ?? issue?.message ?? issue))),
        ) : null,
      ) : null,
      verification?.error ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('verification.error', { message: verification.error })) : null,
    ),
    createElement(
      'div',
      { className: 'dshsb-itemActions' },
      createElement(Button, {
        key: 'restore',
        size: 'sm',
        variant: 'primary',
        disabled: rowActionsBlocked || backup.restorable === false,
        title: backup.restorable === false ? backup.warning || t('dialog.backups.notRestorable') : undefined,
        onClick: restore,
        children: t(restoring ? 'dialog.backups.restoring' : 'dialog.backups.restore'),
      }),
      createElement(Button, {
        key: 'verify', size: 'sm', variant: 'outline', disabled: rowActionsBlocked,
        onClick: () => { const current = store.getSnapshot(); if (!current.removePending && !Array.isArray(current.backupRemovalPending)) void actions.verifyBackup(backup) },
        children: t(verification?.loading ? 'dialog.backups.verifying' : 'dialog.backups.verify'),
      }),
      createElement(Button, {
        key: 'remove',
        size: 'sm',
        variant: 'outline',
        className: 'dshsb-danger',
        disabled: rowActionsBlocked || pending,
        'aria-expanded': pending,
        'aria-controls': confirmationId,
        onClick: () => {
           const snapshot = store.getSnapshot()
           if (backupManagerBusy(snapshot) || Array.isArray(snapshot.backupRemovalPending) || (snapshot.removePending !== null && snapshot.removePending !== backup.path)) return
           store.setRemovePending(backup.path)
           void actions.loadBackupContents(backup, { force: true })
         },
        children: t('dialog.backups.remove'),
      }),
    ),
    pending ? createElement('div', { id: confirmationId, className: 'dshsb-backup-remove' },
      createElement('p', { className: 'dshsb-itemTitle' }, t('dialog.backups.removeTitle', { title: backup.title })),
      createElement('p', { className: 'dshsb-pending' }, t('dialog.backups.removeDescription')),
      createElement(DeleteScopeOptions, {
        name: `backup-deletionScope-${encodeURIComponent(backup.path)}`,
        localePrefix: 'backupDeleteScope', value: scope, options,
        onChange: store.setRemoveScope, t, disabled: blocked,
      }),
      hasContents ? createElement('details', { className: 'dshsb-backup-impact-details', open: !contentsReady ? true : undefined },
        createElement('summary', null, t('dialog.backups.removalDetails')),
        createElement('p', { className: 'dshsb-backup-files-note' }, t('deleteImpact.backupRemoval')),
        createElement(BackupContents, { contents, backup, scope, t, actions }),
      ) : null,
       busy ? createElement('p', { className: 'dshsb-pending', role: 'status' }, t('dialog.backups.removing')) : null,
      createElement('div', { className: 'dshsb-itemActions' },
        createElement(Button, {
          key: 'removeCancel', size: 'sm', disabled: blocked,
          onClick: () => store.setRemovePending(null), children: t('dialog.delete.cancel'),
        }),
        createElement(Button, {
          key: 'removeConfirm', size: 'sm', className: 'dshsb-danger', disabled: blocked || !contentsReady,
          onClick: confirm, children: t(`backupDeleteScope.action.${scope}`),
        }),
      ),
    ) : null,
  )
}

/** Explicit, read-only whole-library integrity scan. */
function BackupHealthPanel({ t }) {
  const state = useStore()
  const scan = state.backupHealthScan
  if (!scan) return null
  if (scan.error) return createElement('div', { className: 'dshsb-backup-health', role: 'alert' },
    createElement('p', { className: 'dshsb-error' }, t('verification.error', { message: scan.error })),
  )
  const summary = scan.summary
  const flagged = (scan.backups ?? []).filter(item => item.status !== 'healthy')
  const issues = scan.issues ?? []
  const detailCount = flagged.length + issues.length + summary.pending
  const shortPath = path => typeof path === 'string' && typeof scan.root === 'string' && path.startsWith(scan.root + '/')
    ? path.slice(scan.root.length + 1) : String(path ?? '')
  const stats = ['discovered', 'healthy', 'limited', 'invalid', 'unreadable']
  return createElement('section', { className: 'dshsb-backup-health', 'data-status': scan.status },
    createElement('h3', { className: 'dshsb-backup-health-title' }, t('dialog.backups.healthStatus.' + scan.status)),
    createElement('p', { className: 'dshsb-backup-health-meta' },
      t('dialog.backups.healthRoot.' + scan.rootStatus), ' · ', t('dialog.backups.healthChecked', { time: formatWhen(scan.scannedAt) })),
    createElement('dl', { className: 'dshsb-backup-health-stats' }, ...stats.map(key => createElement('div', { key, className: 'dshsb-backup-health-stat' },
      createElement('dt', null, t('dialog.backups.healthStat.' + key)),
      createElement('dd', null, summary[key])))),
    detailCount > 0 ? createElement('details', { className: 'dshsb-backup-health-details' },
      createElement('summary', null, t('dialog.backups.healthDetails', { count: detailCount })),
      createElement('p', { className: 'dshsb-itemMeta' }, t('dialog.backups.healthDetailsMeta', summary)),
      flagged.length > 0 ? createElement('ul', { className: 'dshsb-impact-files' }, ...flagged.slice(0, 50).map(item => createElement('li', { key: item.path },
        createElement('strong', null, t('dialog.backups.healthBackup', { path: shortPath(item.path), status: t('verification.' + item.status) })),
        ...(item.errors ?? []).slice(0, 5).map((issue, index) => createElement('p', { key: item.path + ':' + index, className: 'dshsb-error' }, String(issue?.reason ?? issue?.message ?? issue))),
      ))) : null,
      issues.length > 0 ? createElement('ul', { className: 'dshsb-impact-files' }, ...issues.slice(0, 50).map((issue, index) => createElement('li', { key: issue.path + ':' + issue.kind + ':' + index },
        createElement('strong', null, String(issue.kind ?? 'issue')), ' · ', createElement('code', null, shortPath(issue.path)),
        createElement('p', { className: issue.severity === 'invalid' ? 'dshsb-error' : 'dshsb-itemMeta' }, String(issue.reason ?? '')))),
      ) : null,
      flagged.length > 50 || issues.length > 50 ? createElement('p', { className: 'dshsb-itemMeta' }, t('dialog.backups.healthMore', { count: Math.max(0, flagged.length - 50) + Math.max(0, issues.length - 50) })) : null,
    ) : null,
  )
}

/** One backup manager for snapshots, session files, and operation assessments. */
function BackupsDialog({ open, t, actions }) {
  const state = useStore()
  const view = state.backupView
  const scan = state.backupHealthScan
  useEffect(() => {
    if (!open) return
    if (view === 'backups') void actions.refreshBackups()
    else if (view === 'operations') void actions.refreshOperations()
    else void actions.refreshCleanup()
  }, [open, view])
  const rows = (state.backups ?? []).map((backup) =>
    createElement(BackupRow, {
      key: backup.path,
      backup,
      t,
      actions,
      pending: state.removePending === backup.path,
    }),
  )
  let body
  if (rows.length === 0) {
    body = createElement(
      'p',
      { className: 'dshsb-empty' },
      state.backupsLoading ? t('dialog.backups.loading') : t('dialog.backups.empty'),
    )
  } else {
    body = createElement('ul', { className: 'dshsb-list' }, ...rows)
  }
  const feedback = state.backupStatus
  const details = Array.isArray(feedback?.details) ? feedback.details : feedback?.details == null ? [] : [feedback.details]
  const error = state.backupError
  const errorDetails = Array.isArray(error?.details) ? error.details : error?.details == null ? [] : [error.details]
  const busy = backupManagerBusy(state)
  return createElement(Modal, {
    open,
    onClose: () => store.closeDialog(),
    title: t('dialog.backups.title'),
    closeLabel: t('dialog.close'),
    className: 'dshsb-cleanup-dialog',
    contentClassName: 'dshsb-cleanup',
    children: createElement(Fragment, null,
      createElement('div', { className: 'dshsb-cleanup-views', role: 'group', 'aria-label': t('dialog.backups.viewLabel') },
        ...[['backups', 'dialog.backups.viewBackups'], ['files', 'cleanup.viewFiles'], ['operations', 'dialog.backups.viewOperations']].map(([option, label]) => createElement('button', {
          type: 'button', key: option, className: 'dshsb-cleanup-view', disabled: busy,
          'aria-pressed': view === option, 'aria-controls': `dshsb-backups-${option}`,
          onClick: () => store.setBackupView(option),
        }, t(label))),
      ),
      state.operationWarning ? createElement('p', { className: 'dshsb-status', role: 'status' }, t('operations.recordingWarning', state.operationWarning)) : null,
      createElement('section', { id: 'dshsb-backups-backups', className: 'dshsb-cleanup-panel', hidden: view !== 'backups', 'aria-label': t('dialog.backups.viewBackups') },
      createElement('div', { key: 'backup-status', role: 'status', 'aria-atomic': true },
        feedback ? createElement(Fragment, null,
          createElement('p', { className: 'dshsb-status' }, t(feedback.key, feedback.params ?? {})),
          ...details.map((detail, index) => createElement('p', {
            key: `backup-detail-${index}`,
            className: ['status.attachmentsFailed', 'status.artifactsFailed', 'status.backupCleanupWarning'].includes(detail?.key) ? 'dshsb-error' : 'dshsb-status',
          }, typeof detail === 'string' ? detail : t(detail.key, detail.params ?? {}))),
        ) : null,
      ),
      error ? createElement('div', { key: 'backup-error', role: 'alert' },
        createElement('p', { className: 'dshsb-error' }, t(error.key, error.params ?? {})),
        state.operationFailureId ? createElement('p', { className: 'dshsb-status' }, t('operations.failureId', { id: state.operationFailureId })) : null,
        ...errorDetails.map((detail, index) => createElement('p', {
          key: `backup-error-detail-${index}`, className: 'dshsb-error',
        }, typeof detail === 'string' ? detail : t(detail.key, detail.params ?? {}))),
      ) : null,
      createElement('div', { className: 'dshsb-backup-health-toolbar' },
        createElement('p', { className: 'dshsb-visually-hidden', role: 'status', 'aria-live': 'polite', 'aria-atomic': true },
          state.backupHealthLoading ? t('dialog.backups.healthScanning')
            : scan && !scan.error ? t('dialog.backups.healthAnnounced', {
              status: t('dialog.backups.healthStatus.' + scan.status), count: scan.summary?.discovered ?? 0,
            }) : ''),
        createElement(Button, { key: 'health-scan', size: 'sm', disabled: busy || state.backupsLoading,
          onClick: () => void actions.scanBackupLibrary(),
          children: t(state.backupHealthLoading ? 'dialog.backups.healthScanning' : 'dialog.backups.healthScan') }),
        createElement('p', { className: 'dshsb-backup-files-note' }, t('dialog.backups.healthNote')),
      ),
      createElement(BackupHealthPanel, { t }),
      createElement('p', { className: 'dshsb-pending' }, t('dialog.backups.payloadUnchecked')),
      view === 'backups' && (rows.length > 0 || state.backupBatchBusy || state.backupBatchResult) ? createElement(BackupSelectionToolbar, { t, actions }) : null,
      view === 'backups' ? createElement(BackupRemovalConfirmation, { t, actions }) : null,
      createElement('div', { 'aria-busy': busy || state.backupsLoading }, body),
      ),
      createElement('section', { id: 'dshsb-backups-files', className: 'dshsb-cleanup-panel', hidden: view !== 'files', 'aria-label': t('cleanup.viewFiles') },
        open && view === 'files' ? createElement(CleanupFileInventory, { revision: state.cleanupFileRevision, t, actions }) : null,
      ),
      createElement('section', { id: 'dshsb-backups-operations', className: 'dshsb-cleanup-panel', hidden: view !== 'operations', 'aria-label': t('dialog.backups.viewOperations') },
        open && view === 'operations' ? createElement(OperationHistory, { t, actions }) : null,
      ),
    ),
    footer: createElement(Button, { disabled: busy, onClick: () => store.closeDialog(), children: t('dialog.close') }),
  })
}

/** A path gesture offers the default application, file manager, or copying the path. */
function CleanupFilePath({ file, path, sessionId, desktop, t, actions }) {
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const reference = { sessionId, source: file.source, id: file.id, path }
  const choicesId = `dshsb-path-${[sessionId, file.source, file.id, path].map(encodeURIComponent).join('-')}`
  const choose = async action => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if (action === 'copy') {
        if (!globalThis.navigator?.clipboard?.writeText) throw new Error(t('cleanup.copyFailed'))
        await globalThis.navigator.clipboard.writeText(path)
        setNotice('cleanup.copied')
      } else {
        const payload = await actions.cleanupFileAction(reference, action)
        if (payload?.opened !== true) throw new Error('The Host did not acknowledge the file action')
        setNotice(action === 'reveal' ? 'cleanup.revealed' : 'cleanup.opened')
      }
    } catch (issue) { setError(messageOf(issue)) }
    finally { setBusy(false) }
  }
  const button = (key, label, action) => createElement('button', {
    key, type: 'button', className: 'dshsb-file-button', disabled: busy,
    onClick: () => void choose(action),
  }, label)
  return createElement('div', { className: 'dshsb-path-choice' },
    createElement('button', {
      type: 'button', className: 'dshsb-path-trigger', disabled: busy,
      'aria-expanded': expanded, 'aria-controls': choicesId,
      onClick: () => setExpanded(value => !value),
    }, createElement('code', null, path), createElement('span', { className: 'dshsb-path-label' }, t('cleanup.openChoices'))),
    expanded ? createElement('div', { id: choicesId, className: 'dshsb-path-options', 'aria-busy': busy },
      createElement('div', { className: 'dshsb-path-actions' },
        desktop?.available && file.available ? createElement(Fragment, null,
          button('reveal', t(desktop.fileManager === 'finder' ? 'cleanup.openFinder' : 'cleanup.openReveal'), 'reveal'),
          button('default', t('cleanup.openDefault'), 'open'),
        ) : null,
        button('copy', t('cleanup.openCopy'), 'copy'),
      ),
      busy ? createElement('p', { role: 'status', className: 'dshsb-files-note' }, t('cleanup.openBusy')) : null,
      notice ? createElement('p', { role: 'status', className: 'dshsb-files-note' }, t(notice)) : null,
      error ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('cleanup.openError', { message: error })) : null,
    ) : null,
  )
}

function CleanupSessionFiles({ group, revision = 0, detailRevision = 0, desktop, t, actions }) {
  const selection = useStore()
  const [expanded, setExpanded] = useState(false)
  const [payload, setPayload] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [visible, setVisible] = useState(50)
  const fingerprint = cleanupGroupFingerprint(group)
  useEffect(() => {
    if (!expanded) return
    let active = true
    const cached = store.getSnapshot().cleanupFileDetails[group.sessionId]
    if (cached) setPayload(cached.payload)
    if (fingerprint !== null && cached?.fingerprint === fingerprint && cached?.revision === detailRevision) {
      if (Array.isArray(cached.payload?.files)) store.setCleanupFiles(group.sessionId, cached.payload.files)
      setLoading(false)
      setError(null)
      return () => { active = false }
    }
    setLoading(true)
    setError(null)
    void actions.loadCleanupFiles(group.sessionId).then(value => {
      if (!Array.isArray(value?.files)) throw new Error('Invalid file inventory response')
      if (active) {
        setPayload(value)
        setVisible(50)
        store.setCleanupFileDetails(group.sessionId, value, value.fingerprint, detailRevision)
        store.setCleanupFiles(group.sessionId, value.files)
      }
    }).catch(issue => { if (active) setError(messageOf(issue)) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [expanded, group.sessionId, fingerprint, revision, detailRevision])
  const statuses = ['registered', 'pending', 'referenced', 'deferred', 'restart-required', 'unverified', 'missing', 'unsafe', 'backed-up', 'backup-only', 'changed', 'external']
  const files = Array.isArray(payload?.files) ? payload.files : []
  const fileKeys = files.filter(cleanupFileSelectable).map(file => cleanupFileKey(file, group.sessionId))
  const allSelected = fileKeys.length > 0 && fileKeys.every(key => selection.cleanupSelection.includes(key))
  const contentId = `dshsb-session-files-${group.sessionId}`
  return createElement('section', { className: 'dshsb-file-session' },
    createElement('input', {
      type: 'checkbox',
      className: 'dshsb-file-select-session',
      'aria-label': `${t('cleanup.selectSession')}：${group.title || group.sessionId}`,
      checked: allSelected,
      disabled: fileKeys.length === 0 || selection.cleanupRemovalBusy,
      onClick: event => event.stopPropagation(),
      onChange: () => store.toggleCleanupSession(group.sessionId, files),
    }),
    createElement('button', {
      type: 'button', className: 'dshsb-session-toggle', 'aria-expanded': expanded, 'aria-controls': contentId,
      onClick: () => setExpanded(value => !value),
    },
      createElement('span', null,
        createElement('strong', null, group.title || `${t('cleanup.filesNoTitle')} · ${group.sessionId.slice(-8)}`),
        createElement('span', { className: 'dshsb-file-session-meta' }, t('cleanup.filesSummary', { count: group.count, bytes: formatBytes(group.bytes) })),
      ),
      createElement('span', { 'aria-hidden': true }, expanded ? '−' : '+'),
    ),
    expanded ? createElement('div', { id: contentId, className: 'dshsb-session-content' },
      createElement('p', { className: 'dshsb-file-state' }, t('cleanup.sessionId', { id: group.sessionId })),
      loading ? createElement('p', { role: 'status', className: 'dshsb-files-note' }, t('cleanup.filesChecking')) : null,
      error ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('cleanup.filesError', { message: error })) : null,
      ...(payload?.errors ?? []).map((issue, index) => createElement('p', { key: index, role: 'alert', className: 'dshsb-error' }, t('cleanup.filesError', { message: `${issue.source}: ${issue.reason}` }))),
      !loading && !error && payload?.files.length === 0 && (payload.errors ?? []).length === 0 ? createElement('p', { className: 'dshsb-files-note' }, t('cleanup.filesGone')) : null,
      createElement('ul', { className: 'dshsb-file-records' },
        ...(payload?.files ?? []).slice(0, visible).map(file => createElement('li', { key: `${file.source}:${file.id}`, className: 'dshsb-file-record' },
           createElement('h4', null, createElement('label', { className: 'dshsb-file-selection' },
             createElement('input', {
               type: 'checkbox',
               'aria-label': `${t('cleanup.selectFile')}：${file.name || file.id}`,
               checked: cleanupFileSelectable(file) && selection.cleanupSelection.includes(cleanupFileKey(file, group.sessionId)),
               disabled: !cleanupFileSelectable(file) || selection.cleanupRemovalBusy,
               title: !cleanupFileSelectable(file) ? t('cleanup.deliveredHint') : undefined,
               onChange: () => store.toggleCleanupFile(file, group.sessionId),
             }),
             createElement('span', null, file.name || t('cleanup.fileUnnamed', { hash: (file.sha256 ?? file.id).slice(0, 12) })),
           )),
          createElement('p', { className: 'dshsb-file-state' }, `${t(`cleanup.fileKind.${file.kind}`)} · ${formatBytes(file.bytes)} · ${t(`cleanup.fileStatus.${statuses.includes(file.status) ? file.status : 'unknown'}`)}`),
          !cleanupFileSelectable(file) ? createElement('p', { className: 'dshsb-file-state' }, t('cleanup.deliveredHint')) : null,
          file.reason ? createElement('details', { className: 'dshsb-file-diagnostics' },
            createElement('summary', null, t('cleanup.fileDiagnostics')),
            createElement('p', { className: ['unsafe', 'unverified'].includes(file.status) ? 'dshsb-error' : 'dshsb-files-note' }, file.reason),
          ) : null,
          createElement('p', { className: 'dshsb-file-state' }, t('cleanup.filePaths')),
          ...(file.paths ?? []).map(path => createElement(CleanupFilePath, { key: path, file, path, sessionId: group.sessionId, desktop, t, actions })),
        )),
      ),
      (payload?.files.length ?? 0) > visible ? createElement('button', {
        type: 'button', className: 'dshsb-file-button', onClick: () => setVisible(value => value + 50),
      }, t('cleanup.filesMore', { count: payload.files.length - visible })) : null,
    ) : null,
  )
}

function CleanupFileInventory({ revision, t, actions }) {
  const state = useStore()
  const [payload, setPayload] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    void actions.loadCleanupInventory().then(value => {
      if (!Array.isArray(value?.groups)) throw new Error('Invalid session file inventory response')
      if (active) {
        store.reconcileCleanupFiles(value.groups, value.errors)
        setPayload(value)
      }
    }).catch(issue => { if (active) setError(messageOf(issue)) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [revision, refresh])
  const settings = state.cleanupSettings ?? {}
  const issues = [...new Map([
    ...(payload?.errors ?? []),
    ...(settings.pendingErrors ?? []).map(issue => ({ ...issue, source: 'artifacts' })),
    ...(settings.attachmentPendingErrors ?? []).map(issue => ({ ...issue, source: 'attachments' })),
  ].map(issue => ({ ...issue, source: issue.source === 'deliveries' ? 'delivered' : issue.source }))
    .map(issue => [`${issue.source}:${issue.sessionId}`, issue])).values()]
  const total = (payload?.groups ?? []).reduce((sum, group) => sum + (
    group.removable ?? (group.artifacts ?? 0) + (group.attachments ?? 0)
  ), 0)
  const removalBlocked = issues.some(issue => issue.source !== 'delivered')
  return createElement('section', { className: 'dshsb-files' },
    createElement('div', { className: 'dshsb-files-header' },
      createElement('h3', null, t('cleanup.filesTitle')),
      createElement('button', { type: 'button', className: 'dshsb-file-button', disabled: loading || state.cleanupRemovalBusy, onClick: () => setRefresh(value => value + 1) }, t('cleanup.filesRefresh')),
     ),
     createElement('div', { className: 'dshsb-files-header' },
       createElement('span', { className: 'dshsb-files-note' }, t('cleanup.selectedCount', { count: state.cleanupSelection.length })),
       createElement('div', { className: 'dshsb-path-actions' },
          createElement('button', { type: 'button', className: 'dshsb-file-button', disabled: state.cleanupRemovalBusy || state.cleanupSelection.length === 0, onClick: () => store.clearCleanupSelection() }, t('cleanup.clearSelection')),
         createElement('button', {
           type: 'button', className: 'dshsb-file-button',
           disabled: state.cleanupRemovalBusy || state.cleanupSelection.length === 0,
           onClick: () => void actions.previewCleanupRemoval('selected'),
         }, t('cleanup.removeSelected')),
         createElement('button', {
           type: 'button', className: 'dshsb-file-button dshsb-danger',
           disabled: state.cleanupRemovalBusy || loading || !!error || total === 0 || removalBlocked,
           onClick: () => void actions.previewCleanupRemoval('all'),
         }, t('cleanup.removeAll')),
       ),
    ),
    createElement('p', { className: 'dshsb-files-note' }, t('cleanup.filesScopeShort')),
    createElement('details', { className: 'dshsb-cleanup-rules' },
      createElement('summary', null, t('cleanup.rules')),
      createElement('p', null, t('cleanup.filesScope')),
    ),
    loading ? createElement('p', { role: 'status', className: 'dshsb-files-note' }, t('cleanup.filesLoading')) : null,
    error ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('cleanup.filesError', { message: error })) : null,
    ...[['pending', 'cleanup.pending'], ['attachmentPending', 'cleanup.attachmentPending']].map(([field, key]) => {
      const pending = (settings[field] ?? []).filter(item => item.count > 0)
      return pending.length ? createElement('p', { key, className: 'dshsb-files-note' }, t(key, { count: pending.length })) : null
    }),
    ...[['artifacts', 'cleanup.pendingErrors'], ['attachments', 'cleanup.attachmentPendingErrors'], ['delivered', 'cleanup.deliveredErrors']].map(([source, key]) => {
      const failures = issues.filter(issue => issue.source === source)
      return failures.length ? createElement('section', { key, role: 'alert', className: 'dshsb-error' },
        createElement('p', null, t(key, { count: failures.length })),
        ...failures.map((issue, index) => createElement('p', { key: index }, t('cleanup.pendingError', { sessionId: issue.sessionId, reason: issue.reason }))),
      ) : null
    }),
    state.cleanupStatus && state.cleanupStatus.key !== 'cleanup.saved' ? createElement('section', { role: 'status' },
      createElement('p', null, t(state.cleanupStatus.key, state.cleanupStatus.params ?? {})),
      ...(state.cleanupStatus.details ?? []).map((detail, index) => createElement('p', { key: index, role: detail.key === 'status.attachmentsFailed' ? 'alert' : 'status', className: detail.key === 'status.attachmentsFailed' ? 'dshsb-error' : undefined }, t(detail.key, detail.params ?? {}))),
    ) : null,
    state.cleanupError && !state.cleanupSettingsError ? createElement('p', { role: 'alert', className: 'dshsb-error' }, state.cleanupError) : null,
    payload ? createElement('p', { className: 'dshsb-files-note' }, t(payload.desktop?.available ? 'cleanup.openHost' : 'cleanup.openUnavailable', { name: payload.desktop?.name ?? '' })) : null,
     state.cleanupRemovalError ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('cleanup.removeError', { message: state.cleanupRemovalError })) : null,
     state.cleanupRemovalResult ? createElement('section', { className: 'dshsb-file-state', 'aria-label': t('cleanup.removeResult') },
       createElement('strong', null, t('cleanup.removeResult')),
       state.cleanupRemovalResult.removed > 0 ? createElement('p', null, t('cleanup.removeResultRemoved', { count: state.cleanupRemovalResult.removed, bytes: formatBytes(state.cleanupRemovalResult.bytes) })) : null,
       state.cleanupRemovalResult.retained > 0 ? createElement('p', null, t('cleanup.removeResultRetained', { count: state.cleanupRemovalResult.retained })) : null,
       Array.isArray(state.cleanupRemovalResult.failed) && state.cleanupRemovalResult.failed.length > 0 ? createElement(Fragment, null,
         createElement('p', { className: 'dshsb-error' }, t('cleanup.removeResultFailed', { count: state.cleanupRemovalResult.failed.length })),
         ...state.cleanupRemovalResult.failed.map((failure, index) => createElement('p', { key: `remove-failure-${index}`, className: 'dshsb-error' }, t('cleanup.removeResultFailure', { id: failure.id ?? failure.sessionId ?? 'unknown', reason: failure.reason ?? failure.code ?? 'Unknown error' }))),
         createElement('p', null, t('cleanup.removeResultRetry')),
       ) : state.cleanupRemovalResult.removed === 0 ? createElement('p', null, t('cleanup.removeResultEmpty')) : null,
     ) : null,

    !error && payload?.groups.length === 0 && issues.length === 0 ? createElement('p', { className: 'dshsb-files-note' }, t('cleanup.filesEmpty')) : null,
    ...(payload?.groups ?? []).map(group => createElement(CleanupSessionFiles, { key: group.sessionId, revision: payload, detailRevision: revision, group, desktop: payload.desktop, t, actions })),
  )
}

/** Host-backed cleanup policies retain their own dialog and independent permissions. */
function CleanupDialog({ open, t, actions }) {
  const state = useStore()
  useEffect(() => { if (open) void actions.refreshCleanup() }, [open])
  const busy = backupManagerBusy(state)
  return createElement(Modal, {
    open,
    title: t('cleanup.viewSettings'),
    closeLabel: t('dialog.close'),
    onClose: () => store.closeDialog(),
    className: 'dshsb-cleanup-dialog',
    contentClassName: 'dshsb-cleanup',
    children: createElement(CleanupSettings, { t, actions }),
    footer: createElement(Button, { disabled: busy, onClick: () => store.closeDialog(), children: t('dialog.close') }),
  })
}

function CleanupSettings({ t, actions }) {
  const state = useStore()
  const settings = state.cleanupSettings
  return createElement(Fragment, null,
      state.cleanupLoading ? createElement('p', { role: 'status' }, t('cleanup.loading')) : null,
      settings === null ? null : createElement(Fragment, null,
        createElement('label', { className: 'dshsb-cleanup-setting' },
          createElement('input', {
            type: 'checkbox',
            name: 'cleanupOnDelete',
            checked: settings.cleanupOnDelete === true,
            disabled: !settings.editable || state.cleanupSaving || state.cleanupLoading,
            onChange: event => void actions.saveCleanup(event.target.checked),
          }),
          createElement('span', null, t('cleanup.enabled'), createElement('small', null, t('cleanup.artifactHint'))),
        ),
        createElement('label', { className: 'dshsb-cleanup-setting' },
          createElement('input', {
            type: 'checkbox',
            name: 'cleanupAttachmentsOnDelete',
            checked: settings.cleanupAttachmentsOnDelete === true,
            disabled: !settings.editable || state.cleanupSaving || state.cleanupLoading,
            onChange: event => void actions.saveAttachmentCleanup(event.target.checked),
          }),
          createElement('span', null, t('cleanup.attachmentsEnabled'), createElement('small', null, t('cleanup.attachmentHint'))),
        ),
        createElement('p', { className: 'dshsb-files-note' }, t('cleanup.default')),
        createElement('details', { className: 'dshsb-cleanup-rules' },
          createElement('summary', null, t('cleanup.rules')),
          createElement('p', null, t('cleanup.description')),
          createElement('p', null, t('cleanup.attachmentsDescription')),
        ),
        !settings.editable ? createElement('p', null, t('cleanup.readOnly')) : null,
      ),
      state.cleanupSaving ? createElement('p', { role: 'status' }, t('cleanup.saving')) : null,
      state.cleanupStatus?.key === 'cleanup.saved' ? createElement('p', { role: 'status' }, t('cleanup.saved')) : null,
      state.cleanupSettingsError ? createElement('p', { role: 'alert', className: 'dshsb-error' }, state.cleanupSettingsError) : null,
  )
}

function CleanupRemovalDialog({ open, t, actions }) {
  const state = useStore()
  const plan = state.cleanupRemovalPlan
  const [acknowledged, setAcknowledged] = useState(false)
  const [visible, setVisible] = useState(50)
  useEffect(() => { setAcknowledged(false); setVisible(50) }, [plan?.token, open])
  if (!open || !plan) return null
  const busy = state.cleanupRemovalBusy
  const files = Array.isArray(plan.files) ? plan.files : []
  return createElement(Modal, {
    open: true,
    className: 'dshsb-cleanup-dialog',
    contentClassName: 'dshsb-cleanup',
    onClose: () => { if (!busy) actions.cancelCleanupRemoval() },
    title: t('cleanup.removePreviewTitle'),
    description: t('cleanup.removePreviewDescription'),
    closeLabel: t('cleanup.removeCancel'),
    children: createElement(Fragment, null,
      createElement('p', null, t(plan.scope === 'all' ? 'cleanup.removePreviewScopeAll' : 'cleanup.removePreviewScopeSelected')),
      createElement('p', null, t('cleanup.removePreviewFiles', { count: plan.count, bytes: formatBytes(plan.bytes) })),
      createElement('h3', null, t('cleanup.removePreviewNames')),
      createElement('ul', { className: 'dshsb-file-records' }, ...files.slice(0, visible).map(file => createElement('li', { key: cleanupFileKey(file), className: 'dshsb-file-record' },
        createElement('h4', null, file.name || t('cleanup.fileUnnamed', { hash: (file.sha256 ?? file.id).slice(0, 12) })),
        createElement('p', { className: 'dshsb-file-state' }, t('cleanup.sessionId', { id: file.sessionId })),
        ...(file.paths ?? []).map(path => createElement('p', { key: path, className: 'dshsb-file-state' }, path)),
      ))),
      files.length > visible ? createElement('button', { type: 'button', className: 'dshsb-file-button', disabled: busy, onClick: () => setVisible(count => count + 50) }, t('cleanup.filesMore', { count: files.length - visible })) : null,
      createElement('p', { className: 'dshsb-error' }, t('cleanup.removeWarning')),
      createElement('label', { className: 'dshsb-cleanup-setting' },
        createElement('input', { type: 'checkbox', checked: acknowledged, disabled: busy, onChange: event => setAcknowledged(event.target.checked) }),
        createElement('span', null, t('cleanup.removeAcknowledge')),
      ),
      busy ? createElement('p', { role: 'status' }, t('cleanup.removeBusy')) : null,
    ),
    footer: createElement(Fragment, null,
      createElement(Button, { disabled: busy, onClick: () => { if (!busy) actions.cancelCleanupRemoval() }, children: t('cleanup.removeCancel') }),
      createElement(Button, { variant: 'outline', className: 'dshsb-danger', disabled: busy || !acknowledged, onClick: () => { if (acknowledged && !busy) void actions.confirmCleanupRemoval(true) }, children: t('cleanup.removeConfirm') }),
    ),
  })
}

function ErrorDialog({ open, t }) {
  const state = useStore()
  const details = Array.isArray(state.error?.details)
    ? state.error.details
    : state.error?.details == null ? [] : [state.error.details]
  return createElement(Modal, {
    open,
    onClose: () => store.dismissError(),
    title: t('error.title'),
    closeLabel: t('dialog.close'),
    children: createElement(Fragment, null,
      createElement('p', null, state.error === null ? '' : t(state.error.key, state.error.params ?? {})),
      state.error && state.operationFailureId ? createElement('p', { className: 'dshsb-status' }, t('operations.failureId', { id: state.operationFailureId })) : null,
      ...details.map((detail, index) => createElement('p', {
        key: `error-detail-${index}`,
        className: 'dshsb-error',
      }, typeof detail === 'string' ? detail : t(detail.key, detail.params ?? {})),
      ),
    ),
    footer: createElement(
      Button,
      { variant: 'primary', onClick: () => store.dismissError(), children: t('error.dismiss') },
    ),
  })
}

/** `shell.overlay`: the dialogs, so they survive a collapsed sidebar. */
function BackupOverlay({ t, actions }) {
  const state = useStore()
  return createElement(
    Fragment,
    null,
    createElement(DeleteOneDialog, { t, actions, open: state.dialog === 'deleteOne' }),
    createElement(ConfirmDeleteDialog, { t, actions, open: state.dialog === 'confirmDelete' }),
    createElement(BackupsDialog, { t, actions, open: state.dialog === 'backups' }),
    createElement(CleanupDialog, { t, actions, open: state.dialog === 'cleanup' }),
    createElement(CleanupRemovalDialog, { t, actions, open: cleanupFileViewActive(state) }),
    createElement(ErrorDialog, { t, open: state.error !== null }),
  )
}

/** `sidebar.workspaces.session.menu.item`: the permanent-delete row. Same id as
 * the kernel's built-in row, so on kernels that still ship it (local alpha.3)
 * this entry shadows theirs at a lower priority and exactly one row renders;
 * on upstream rc.2 (no built-in delete row) it is simply the delete row. */
function DeleteMenuRow({ sessionId, displayTitle, t, useMenuOpenState }) {
  // The slot injects this hook exactly as it does the kernel's own row (both
  // alpha.3 and rc.2 declare it), so it is called unconditionally.
  const [, setMenuOpen] = useMenuOpenState()
  return createElement(MenuItemButton, {
    danger: true,
    separatorBefore: true,
    icon: createElement(IconTrashOutlineRegular, { size: 14 }),
    onSelect: () => {
      try {
        setMenuOpen(false)
      } catch {
        // menu already closed
      }
      store.openDeleteOne(sessionId, displayTitle ?? sessionId)
    },
    children: t('menu.deleteOne'),
  })
}

/** The single-session danger confirm: idle variant up front; a Host
 * `workspace/session-active` refusal upgrades this same dialog in place to
 * its stop-first variant (kernel `DeleteSession.tsx` behaviour, replayed). */
function DeleteOneDialog({ open, t, actions }) {
  const state = useStore()
  const request = state.deleteReq
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState(null)
  const [operationId, setOperationId] = useState(null)
  useEffect(() => {
    setError(null)
    setOperationId(null)
  }, [request?.sessionId, open])
  if (request === null || request === undefined) return null
  const busy = Array.isArray(request.activity) && request.activity.length > 0
  const close = () => {
    if (deleting) return
    store.closeDeleteOne()
  }
  const options = deletionFileOptions(state, [request.sessionId])
  const scope = deletionScopeForFiles(request.deletionScope, options)
  const confirm = () => {
    const snapshot = store.getSnapshot()
    if (deleting || snapshot.deleteReq !== request) return
    const scope = deletionScopeForFiles(snapshot.deleteReq.deletionScope, deletionFileOptions(snapshot, [request.sessionId]))
    if (deletionPreviewSummary(snapshot, [request.sessionId], scope).blocked) {
      void actions.loadDeletionPreview([request.sessionId], { force: true })
      return
    }
    setOperationId(null)
    setDeleting(true)
    setError(null)
    actions
      .deleteOne(request.sessionId, {
        deletionScope: scope,
        ...(scope !== 'session' ? { previewToken: snapshot.deletionPreviews[request.sessionId].data.token } : {}),
        ...(busy ? { stopActivity: true } : {}),
      })
      .then((result) => {
        setDeleting(false)
        if (store.getSnapshot().deleteReq === request) store.closeDeleteOne()
        const count = (result.cleanup?.removed ?? 0) + (result.attachments?.removed ?? 0)
        const key = (result.cleanup?.failed?.length ?? 0) > 0 || (result.attachments?.failed?.length ?? 0) > 0
          ? 'status.deletedCleanupPending' : count > 0 ? 'status.deletedOneCleaned' : 'status.deletedOne'
        const warnings = [
          ...(Array.isArray(result.warnings) ? result.warnings : []),
        ].map((warning) => String(warning ?? '').trim()).filter(Boolean)
        const details = [
          ...(warnings.length > 0 ? [{ key: 'status.deleteWarning', params: { message: warnings.join('; ') } }] : []),
          ...artifactCleanupDetails([result.cleanup]),
          ...attachmentCleanupDetails([result.attachments]),
          ...(result.cleanupSkipped?.code === 'preview-stale' ? [{ key: 'status.deleteCleanupChanged', params: { sessionId: request.sessionId, message: result.cleanupSkipped.reason ?? '' } }] : []),
        ]
        store.setStatus({
          key,
          params: { title: request.displayTitle, count },
          ...(details.length > 0 ? { details } : {}),
        })
        refreshList()
        leaveIfCurrent(request.sessionId)
      })
      .catch((reason) => {
        setDeleting(false)
        if (store.getSnapshot().deleteReq !== request) return
        const cause = reason?.cause ?? reason
        setOperationId(typeof reason?.operationId === 'string' ? reason.operationId : null)
        if (cause?.code === 'session-backup/preview-stale') {
          const current = store.getSnapshot().deletionPreviews ?? {}
          store.set({ deletionPreviews: { ...current, [request.sessionId]: { loading: false, data: null, error: t('deleteImpact.changed'), errorKey: 'deleteImpact.changed' } } })
          setError({ sessionId: request.sessionId, message: t('deleteImpact.changed'), operationId: reason?.operationId })
          return
        }
        const activity = busyActivityOf(cause)
        if (activity !== null) {
          // Upgrade this dialog to the stop-first variant; the user confirms again.
          store.setDeleteActivity(activity)
          return
        }
        // `session-active` with an EMPTY activity list is the lease refusal
        // (no provider reported work, so stop-first would gain nothing): the
        // raw kernel sentence reads as if something were running — say what is
        // actually happening instead.
        setError({
          sessionId: request.sessionId,
          message: cause?.code === 'workspace/session-active' ? t('deleteOne.leaseBusy') : messageOf(reason),
          operationId: reason?.operationId,
        })
      })
  }
  const visibleError = error?.sessionId === request.sessionId ? error.message : null
  return createElement(Modal, {
    open: open === true,
    onClose: close,
    title: t(busy ? 'deleteOne.stopTitle' : 'deleteOne.title'),
    description: t('deleteOne.desc', { title: request.displayTitle }),
    closeLabel: t('dialog.close'),
    footer: createElement(
      Fragment,
      null,
      createElement(Button, { key: 'cancel', variant: 'outline', disabled: deleting, onClick: close, 'data-modal-autofocus': true, children: t('dialog.delete.cancel') }),
      createElement(Button, {
        key: 'confirm',
        variant: 'outline',
        className: 'dshsb-danger',
        disabled: deleting || deletionPreviewSummary(state, [request.sessionId], scope).blocked,
        onClick: confirm,
        children: deletionActionLabel(state, [request.sessionId], scope, t, busy),
      }),
    ),
    children: createElement(
      Fragment,
      null,
      createElement(DeleteScopeOptions, {
        name: 'single-deletionScope',
        value: scope, options,
        onChange: store.setDeleteScope,
        t,
        disabled: deleting,
      }),
      createElement(DeletionImpact, { sessionIds: [request.sessionId], scope, t, actions, open }),
      busy
        ? createElement(
            'ul',
            { className: 'dshsb-activity', 'aria-label': t('deleteOne.activity') },
            ...request.activity.map((entry, index) =>
              createElement('li', { key: `${entry.kind}-${String(index)}` }, activityLineOf(entry)),
            ),
          )
        : null,
      deleting ? createElement('div', { className: 'dshsb-pending', role: 'status' }, t('deleteOne.pending')) : null,
      visibleError !== null ? createElement('div', { className: 'dshsb-error', role: 'alert' }, visibleError) : null,
      operationId ? createElement('p', { className: 'dshsb-status' }, t('operations.failureId', { id: operationId })) : null,
    ),
  })
}

/** One activity family rendered as a line: `kind` plus named items. */
function activityLineOf(entry) {
  const items = Array.isArray(entry.items) ? entry.items : []
  const names = items.map((item) => item.label ?? item.id).join('、')
  if (items.length > 0) return `${entry.kind}: ${names}`
  return String(entry.kind)
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Mount the backup + delete UI.
 * @param ctx - browser context carrying slots and locale.
 */
function apply(ctx) {
  hostCtx = ctx
  const actions = createActions(ctx)
  injectStyles()
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-backup: locale')
  ctx.slots.inject('sidebar.session.row.leading', () =>
    ctx.slots.register({ name: 'sidebar.session.row.leading', id: 'session-backup', order: 20, locale: NS }, RowSelectCheckbox),
  )
  // Exactly one permanent-delete row on every version, without racing the
  // kernel's registration (list slots throw on a duplicate id at the same
  // priority, so registration order must not matter):
  //   1. `id: 'delete', priority: -1` renders null — a shadow that keeps the
  //      kernel's built-in row (local alpha.3) from rendering, whatever order
  //      the two registrations land in. On rc.2 (no built-in row) it is inert.
  //   2. Our own row at the canonical slot (order 460, directly after
  //      归档 / Archive), so the menu reads identically on both kernels.
  ctx.slots.inject('sidebar.workspaces.session.menu.item', () => {
    ctx.slots.register(
      { name: 'sidebar.workspaces.session.menu.item', id: 'delete', order: 460, priority: -1, locale: NS },
      () => null,
    )
    ctx.slots.register(
      { name: 'sidebar.workspaces.session.menu.item', id: 'session-delete', order: 460, locale: NS },
      DeleteMenuRow,
    )
  })
  ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
    ctx.slots.register(
      {
        name: 'sidebar.workspaces.session.menu.item',
        id: 'session-backup',
        order: 500,
        locale: NS,
        inject: () => ({ actions }),
      },
      SessionMenuItems,
    ),
  )
  ctx.slots.inject('sidebar.footer.action', () =>
    ctx.slots.register(
      { name: 'sidebar.footer.action', id: 'session-backup', locale: NS, inject: () => ({ actions }) },
      FooterActions,
    ),
  )
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      { name: 'shell.overlay', id: 'session-backup', locale: NS, inject: () => ({ actions }) },
      BackupOverlay,
    ),
  )
}

/**
 * Only `slots` and `locale` are required. The delete flow runs over this
 * plugin's own HTTP routes — never the kernel's `session/deleteSession` — so
 * no `remote` dependency and no interceptor: the batch delete cannot hit the
 * missing-method TypeError that upstream rc.2 would otherwise raise.
 */
const inject = ['slots', 'locale']

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
