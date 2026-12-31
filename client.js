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
const { createElement, Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = require("react")
const { createPortal } = require("react-dom")
const { Button, IconArchiveOutlineRegular, IconCheckOutlineRegular, IconTrashOutlineRegular, MenuItemButton, Modal } = require("@deepseek-ai/dsh-client-ui-primitives")

/** Locale namespace; every dictionary key below lives in it. */
const NS = 'dsh-session-backup'
/** Document-relative form of the Host routes, as session-log-export does it. */
const ROUTE = '/api/session.backup'.slice(1)
const DELETION_SCOPES = Object.freeze(['session', 'generated', 'attachments', 'all'])

function normalizedDeletionScope(value) {
  return DELETION_SCOPES.includes(value) ? value : 'session'
}

function backupManagerBusy(state) {
  return state.sessionDeleteBusy || state.sessionBackupBusy || state.removeBusy || state.restoreBusy || state.cleanupRemovalBusy || Boolean(state.operationBusy) || Boolean(state.verificationBusy) || Boolean(state.backupBatchBusy) || state.trashBusy === true || state.backupHealthLoading === true
}

/** A backup path can be replaced in place before its session is deleted. */
function sameBackupVersion(left, right) {
  return left != null && right != null
    && ['path', 'sessionId', 'createdAt', 'bytes', 'files', 'version', 'consistent', 'restorable', 'warning'].every(key => left[key] === right[key])
    && ['generated', 'artifacts', 'attachments'].every(key => left.payloads?.[key] === right.payloads?.[key])
}

function absoluteBackupPath(value) {
  return typeof value === 'string' && value.startsWith('/') && !value.includes('\0')
    && value.slice(1).split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

/** Result and legacy error details must agree before any move is acknowledged. */
function backupRemovalReceipt(backup, result, errorDetails, operationId) {
  const details = errorDetails && ['path', 'trashed', 'trashPath', 'backupRetained'].some(key => Object.hasOwn(errorDetails, key)) ? errorDetails : null
  const receipts = [result, details].filter(value => value != null)
  const invalid = { valid: false, backupTrashed: false, backupRetained: false, removed: undefined }
  if ((errorDetails?.operationId !== undefined && errorDetails.operationId !== operationId)
    || receipts.some(value => typeof value !== 'object' || Array.isArray(value) || value.path !== backup.path
    || (value.operationId !== undefined && value.operationId !== operationId))) return invalid
  const retained = receipts.find(value => value.backupRetained === true)
  const removed = receipts.length > 0 ? Object.assign({}, ...receipts) : undefined
  if (retained) return { valid: true, backupTrashed: false, backupRetained: true,
    removed: { ...removed, ...retained, trashed: undefined, trashPath: undefined } }
  if (receipts.some(value => (value.trashed !== undefined && value.trashed !== true)
    || (value.trashPath !== undefined && value.trashed !== true)
    || (value.trashed === true && (!absoluteBackupPath(value.path) || !absoluteBackupPath(value.trashPath))))) return invalid
  const moved = receipts.filter(value => value.trashed === true)
  if (new Set(moved.map(value => value.trashPath)).size > 1) return invalid
  return { valid: true, backupTrashed: moved.length > 0, backupRetained: false, removed }
}

function recordingWarningOf(...values) {
  const warning = values.find(value => value?.recordingWarning)?.recordingWarning
  return warning == null ? null : String(warning?.message ?? warning)
}

function operationWarningsOf(state) {
  return state.operationWarnings?.length > 0 ? state.operationWarnings : state.operationWarning ? [state.operationWarning] : []
}

function cleanupFileViewActive(state) {
  return state.dialog === 'backups' && state.backupView === 'backups' && state.backupFilesExpanded === true
}

const zh = {
  'library.search': '搜索会话名称或编号',
  'library.total': '共 {count} 份备份',
  'library.matches': '找到 {count} 份备份',
  'library.selectMatches': '全选结果',
  'library.noMatch': '没有匹配的备份',
  'library.guide': '备份说明',
  'operations.search': '搜索已加载的会话、操作或编号',
  'operations.attention': '需关注',
  'operations.loaded': '已加载 {count} 条',
  'operations.noMatch': '已加载的记录中没有匹配项',
  'operations.session': '会话 {id}',
  'operations.stage.created': '已发起',
  'operations.stage.completed': '已完成',
  'operations.unknown': '未确认',
  'operations.details': '操作详情',
  'operations.status.interrupted': '已中断',
  'library.trash': '垃圾篓',
  'footer.select': '多选',
  'footer.exit': '退出多选',
  'footer.backups': '备份',
  'cleanup.manageFiles': '关联文件管理',
  'cleanup.manageFilesHint': '查看全部会话当前关联的文件，可打开、勾选和清理。',
  'cleanup.rules': '范围与保护规则',
  'cleanup.filesScopeShort': '已备份且安全的生成源文件可清理，备份副本保留可恢复。记录大小不代表可释放空间。',
  'cleanup.sessionId': '会话标识：{id}',
  'cleanup.filesTitle': '按会话查看文件',
  'cleanup.fileDiagnostics': '查看原因',
  'cleanup.filesMore': '显示更多（剩余 {count} 项）',
  'cleanup.filesScope': '列出已登记临时产物、待回收上传副本，以及会话或备份交付记录中的实体文件。已备份且通过安全检查的生成源文件可勾选删除；未备份、已变更或不安全的生成源文件保持只读。删除源文件后备份内副本仍保留，恢复会话时还原；手动删除备份时，这些副本随整个文件夹移入 macOS 系统废纸篓。不扫描工作区或历史孤儿，缺少交付记录时无法枚举所有命令行生成文件。大小为记录大小，不是可释放空间；共享上传可能出现在多个会话中。展开会话后才检查文件和当前引用。',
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
  'cleanup.fileStatus.referenced': '仍被会话或缺少独立副本的备份引用，保留',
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
  'cleanup.revealed': '已定位。',
  'cleanup.copied': '已复制完整路径。',
  'cleanup.copyFailed': '复制失败，请选中路径手动复制。',
  'cleanup.openError': '操作失败：{message}',
  'cleanup.filesError': '清单读取失败：{message}',
  'cleanup.pendingError': '{sessionId}：{reason}',
  'cleanup.selectFile': '选择此文件',
  'cleanup.selectSession': '选择此会话全部已加载的可清理文件',
  'cleanup.selectedCount': '已选择 {count} 个文件',
  'cleanup.removeSelected': '删除已选文件',
  'cleanup.clearSelection': '取消选择',
  'cleanup.removeAll': '删除全部可清理文件',
  'cleanup.removePreviewTitle': '确认删除文件',
  'cleanup.removePreviewDescription': '主机已冻结这次删除预览；确认后尝试清理所列源文件及选中上传副本的关联备份预览，保留或失败另列。删除源文件后备份内副本仍保留，恢复会话时还原；手动删除备份时，这些副本随整个文件夹移入 macOS 系统废纸篓。',
  'cleanup.removePreviewScopeSelected': '范围：已选文件',
  'cleanup.removePreviewScopeAll': '范围：全部可清理源文件（包括未展开的会话，不含只读文件和备份内副本）',
  'cleanup.removePreviewFiles': '本次涉及 {count} 个文件（{bytes}）。',
  'cleanup.removePreviewNames': '文件名称',
  'cleanup.removeWarning': '所列源文件将从当前位置删除。仍被引用、受保护、已变化或检查失败的文件会保留，并在结果中明确列出。上传原件不受影响。',
  'cleanup.removeAcknowledge': '我已核对本次清单，并确认删除所列源文件。',
  'cleanup.removeCancel': '取消',
  'cleanup.removeConfirm': '确认删除',
  'cleanup.removeBusy': '正在删除，请勿关闭此窗口…',
  'cleanup.removeError': '删除预览或确认失败：{message}',
  'cleanup.removeResult': '删除结果',
  'cleanup.removeResultRemoved': '已删除 {count} 个文件（{bytes}）。',
  'cleanup.removeResultRetained': '保留或未确认删除 {count} 项，详见文件状态与原因。',
  'cleanup.removeResultMissing': '{count} 项源文件已不存在，不计入保留或回收。',
  'cleanup.removeResultFailed': '发生 {count} 项删除或登记更新失败，请查看原因。',
  'cleanup.removeResultFailure': '{id}：{reason}',
  'cleanup.removeResultRetry': '请修复原因后在关联文件管理中重新预览。',
  'cleanup.removeResultEmpty': '没有文件被删除；保留和失败项见上方说明。',
  'status.attachmentsCleaned': '已回收 {count} 个上传文件副本（{bytes}）。',
  'status.attachmentsMissing': '{count} 个上传副本已不存在，不计入保留或回收。',
  'status.attachmentsRetained': '有 {count} 个上传副本未回收；其他会话引用、旧备份依赖或使用保护仍生效，上传原件不受影响。这是正常保留，不是清理失败。',
  'status.previewsCleaned': '另已清理 {count} 个备份预览副本（{bytes}）。',
  'status.previewsRetained': '保留 {count} 个备份预览副本，需核对后处理。',
  'status.previewsUnknown': '部分备份预览的残留数量未确认，请查看检查结果。',
  'status.previewsFailed': '{count} 项备份预览清理未完成：{message}。',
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
  'dialog.delete.title': "将所选会话移入垃圾篓？",
  'dialog.delete.description': "7 天内可整批恢复。正在运行的会话需先单独停止。",
  'deleteScope.session': '仅删除会话',
  'deleteScope.generated': '删除会话及生成内容',
  'deleteScope.attachments': '删除会话、上传附件',
  'deleteScope.all': '删除会话、上传附件及生成内容',
  'dialog.delete.confirm': "移入垃圾篓（{count}）",
  'dialog.delete.cancel': '取消',
  'dialog.backups.title': '会话备份',
  'dialog.backups.sharedConfirmation': '以下共享文件将被保留，其余符合条件的原文件及这份备份将移入废纸篓。是否确认继续？',
  'dialog.backups.viewBackups': '备份记录',
  'dialog.backups.viewLabel': '切换备份记录、操作记录或垃圾篓',
  'dialog.backups.viewOperations': '操作记录',
  'dialog.backups.verify': '验证备份',
  'dialog.backups.verifying': '正在验证…',
  'dialog.backups.select': '选择「{title}」',
  'dialog.backups.selectAll': '全选',
  'dialog.backups.selected': '已选择 {count} 份备份',
  'dialog.backups.clearSelection': '取消选择',
  'dialog.backups.removeSelected': '删除所选',
  'dialog.backups.batchRemoveTitle': '将所选 {count} 份备份移入废纸篓？',
  'dialog.backups.batchRemoveConfirm': '将 {count} 份备份移入废纸篓',
  'dialog.backups.batchProgress.prepare': '读取清单 {done}/{total}…',
  'dialog.backups.batchProgress.remove': '正在检查所选清理并处理 {total} 份备份…',
  'dialog.backups.selectionChanged': '备份列表已变化，请重新选择。',
  'dialog.backups.batchResult.remove': '备份处理结束：成功 {succeeded} 份，未完成 {failed} 份',
  'dialog.backups.batchResult.unconfirmed': '{unknown} 份结果未确认，请核对操作记录。',
  'dialog.backups.batchResult.prepare': '清单读取完成：可确认 {succeeded} 份，读取失败 {failed} 份',
  'dialog.backups.batchResult.details': '查看逐项结果（{count}）',
  'dialog.backups.batchResult.removed': '已删除',
  'dialog.backups.batchResult.unknown': '结果未确认，请核对操作记录',
  'dialog.backups.batchResult.failed': '失败：{message}',
  'dialog.backups.batchResult.followUpFailed': '后续步骤失败：{message}',
  'dialog.backups.removalDetails': '查看关联文件',
  'dialog.backups.healthScan': '扫描备份库',
  'dialog.backups.healthScanning': '正在扫描并校验备份…',
  'dialog.backups.healthAnnounced': '扫描完成：{status}，检查 {count} 份备份',
  'dialog.backups.healthNote': '只读校验已备份的内容，不会修改或删除文件；备份库较大时可能需要一些时间。',
  'dialog.backups.healthStatus.empty': '备份库为空',
  'dialog.backups.healthStatus.healthy': '已备份内容全部校验通过',
  'dialog.backups.healthStatus.limited': '部分内容未备份或无法核验',
  'dialog.backups.healthStatus.invalid': '发现损坏或不安全条目',
  'dialog.backups.healthStatus.unavailable': '备份库不可读取',
  'dialog.backups.healthRoot.present': '备份目录可读取',
  'dialog.backups.healthRoot.absent': '备份目录尚不存在',
  'dialog.backups.healthRoot.unavailable': '备份目录无法读取，请查看扫描明细中的原因。',
  'dialog.backups.healthStat.discovered': '备份',
  'dialog.backups.healthStat.healthy': '已备份内容通过',
  'dialog.backups.healthStat.limited': '部分受限',
  'dialog.backups.healthStat.invalid': '异常',
  'dialog.backups.healthStat.unreadable': '不可读',
  'dialog.backups.healthDetails': '查看扫描明细（{count}）',
  'dialog.backups.healthDetailsMeta': '暂存项 {pending} · 问题 {issues}',
  'dialog.backups.healthChecked': '扫描时间：{time}',
  'dialog.backups.healthBackup': '{path} · {status}',
  'dialog.backups.healthIssue': '{path} · {kind}：{reason}',
  'dialog.backups.healthMore': '另有 {count} 条异常未展开。',
  'verification.healthy': '已备份内容校验通过',
  'verification.invalid': '验证未通过',
  'verification.limited': '部分内容未备份或无法核验',
  'verification.absent': '未包含',
  'verification.unverified': '未验证',
  'verification.check.healthy': '校验通过',
  'verification.check.limited': '有内容未备份',
  'verification.count': '{count} 项',
  'verification.skipped': '{count} 项未备份',
  'verification.legacy': '旧版备份未提供此清单',
  'verification.summary': '{status} · {time}',
  'verification.details': '查看校验明细（{count}）',
  'verification.error': '验证失败：{message}',
  'verification.part.logs': '会话日志',
  'verification.part.generated': '生成文件',
  'verification.part.artifacts': '登记对象',
  'verification.part.attachments': '上传附件副本',
  'operations.loading': '正在读取操作记录…',
  'operations.moreLoading': '正在加载更多记录…',
  'operations.moreError': '加载更多记录失败：{message}',
  'operations.moreRetry': '重试加载更多记录',
  'operations.empty': '还没有可读取的操作记录。',
  'operations.refresh': '刷新',
  'operations.more': '加载更多记录',
  'operations.error': '操作记录读取失败：{message}',
  'operations.recordError': '有操作记录无法读取：{message}',
  'operations.kind.create': '备份会话',
  'operations.kind.delete': '删除会话',
  'operations.kind.restore': '恢复备份',
  'operations.kind.remove': '删除备份',
  'operations.status.running': '待确认',
  'operations.status.completed': '已完成',
  'operations.status.failed': '失败',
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
  'operations.backupPath': '原备份路径：',
  'operations.trashPath': '当时确认的废纸篓路径：',
  'operations.trashReceiptHint': '这是操作完成时确认的移动回执，未核验该路径当前是否存在或仍可恢复。',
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
  'operations.stage.remove-source-cleanup-starting': '正在检查关联文件',
  'operations.stage.remove-generated-cleanup-complete': '生成文件检查完成',
  'operations.stage.remove-source-cleanup-complete': '关联文件检查完成',
  'operations.stage.restore-validated': '备份内容已核验',
  'operations.stage.restore-files-starting': '开始恢复文件',
  'operations.stage.restore-log-created': '已建立恢复目录',
  'operations.stage.restore-log-complete': '会话日志已恢复',
  'operations.stage.restore-attached': '工作区登记已处理',
  'operations.stage.remove-backup-starting': '开始移除备份',
  'operations.stage.remove-backup-complete': '备份已移除',
  'operations.authorization': '本次授权：{details}',
  'operations.stopActivity': '停止会话活动',
  'dialog.backups.empty': '还没有手动备份。在会话菜单中选择「立即备份」，已删除的会话请到垃圾篓查看。',
  'dialog.backups.loading': '正在读取备份…',
  'dialog.backups.restore': '恢复',
  'dialog.backups.remove': '删除备份',
  'dialog.backups.removeConfirm': '移入废纸篓',
  'dialog.backups.removeTitle': '将备份「{title}」移入废纸篓？',
  'dialog.backups.removeDescription': '未勾选文件清理时，直接将整个备份文件夹及其中全部归档内容移入运行 DSH 的 macOS 主机系统废纸篓。勾选后先检查并完成所选清理；任何文件受保护保留、检查失败或删除失败时，备份仍留在原位置。清空废纸篓后可能无法恢复。其他系统暂不支持此操作。',
  'dialog.backups.removing': '正在检查所选清理并处理备份…',
  'dialog.backups.restoring': '正在恢复…',
  'backupFiles.title': '备份文件清单',
  'backupFiles.details': '文件明细',
  'backupFiles.open': '打开',
  'backupFiles.opening': '打开中…',
  'backupFiles.opened': '已打开',
  'backupFiles.openLabel': '打开备份中的“{name}”',
  'backupFiles.openTitle': '用主机默认应用直接打开此备份文件',
  'backupFiles.directOpenHint': '直接打开备份文件，不生成预览副本；编辑保存会修改这份备份。',
  'backupFiles.revealTitle': '在文件管理器中定位此备份副本',
  'backupFiles.revealing': '定位中…',
  'backupFiles.sourcePath': '原路径：',
  'backupFiles.backupPath': '备份副本路径：',
  'backupFiles.location': '备份目录：',
  'backupFiles.included': '已收录',
  'backupFiles.excluded': '未收录',
  'backupFiles.sessionOnly': '此备份仅含会话日志，没有归档生成文件、登记对象或上传副本；这不代表会话没有关联文件，会话当前关联的文件见“关联文件管理”。',
  'backupFiles.countFiles': '含 {count} 个归档文件',
  'backupFiles.countFilesDirs': '含 {files} 个归档文件、{directories} 个文件夹',
  'backupFiles.countDirs': '含 {count} 个文件夹',
  'backupFiles.countWithSkipped': '{base}，另有 {count} 项未收录',
  'backupFiles.countNoFilesSkipped': '无归档文件（{count} 项未收录）',
  'backupFiles.countSessionOnly': '仅会话记录',
  'backupFiles.countUnknown': '无法判断（缺少文件清单）',
  'backupFiles.countPartial': '无法完整判断（部分类别无清单）',
  'backupFiles.countPartialKnown': '已知含 {count} 项归档内容（部分类别无清单）',
  'backupFiles.listHint': '点击归档数量或「仅会话记录」可查看备份目录和文件明细。数量只统计已归档的文件。仅有会话记录不代表会话没有关联文件，可在「关联文件管理」中查看。清单缺失或不完整时会注明原因。',
  'backupFiles.browseLoadFailed': '无法读取文件清单：{message}',
  'backupFiles.browseUnavailable': '此备份缺少文件清单（旧备份或清单缺失），无法判断里面有哪些文件，因此不显示文件数量。',
  'backupFiles.loading': '读取文件清单…',
  'backupFiles.loadFailed': '无法读取清单：{message}。请重试后再确认。',
  'backupFiles.retry': '重试',
  'backupFiles.unavailable': '旧备份无文件清单，无法判断关联文件；仍会将整个备份文件夹移入系统废纸篓。',
  'backupFiles.partial': '缺少部分类别清单；相关项目显示为“无法判断”。',
  'backupFiles.group.generated': '生成文件',
  'backupFiles.group.attachments': '上传文件',
  'backupFiles.group.other': '其他文件',
  'backupFiles.uploadHint': '仅 DSH 保存的副本，不含本机原件。',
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
  'backupDeleteScope.count': '（{count} 项）',
  'backupDeleteScope.removalNotice': '所选原位置文件清理可能永久删除文件，不进入此备份的废纸篓文件夹。先检查并完成所选清理，才将整个备份文件夹连同全部归档副本移入系统废纸篓；受保护保留、检查失败或删除失败时保留备份。',
  'backupDeleteScope.base': '未勾选时直接将完整备份移入系统废纸篓；勾选后须先完成所选清理，才能移入。',
  'backupDeleteScope.attachmentsOption': '同时尝试清理上传附件副本',
  'backupDeleteScope.attachmentsOptionDesc': '先尝试永久清理原存储位置的上传副本；会话引用、旧备份依赖或使用保护生效时保留副本及备份，本机上传原件不动。此备份的旧预览另行清理。',
  'backupDeleteScope.generatedOption': '同时尝试清理生成文件',
  'backupDeleteScope.generatedOptionDesc': '先尝试永久清理原位置的生成文件与登记对象；原会话仍存在、共享、已变化或安全状态未确认时，文件和备份均保留。',
  'backupDeleteScope.selection.session': '本次只将整个备份移入废纸篓，原位置文件保留。',
  'backupDeleteScope.selection.generated': '先完成原位置生成内容的永久清理，再将完整备份移入废纸篓；清理未完成时保留备份。',
  'backupDeleteScope.selection.attachments': '先完成上传附件副本的永久清理，再将完整备份移入废纸篓；清理未完成时保留备份。',
  'backupDeleteScope.selection.all': '先完成原位置生成内容和上传附件副本的永久清理，再将完整备份移入废纸篓；清理未完成时保留备份。',
  'backupDeleteScope.action.session': '移入废纸篓',
  'backupDeleteScope.action.generated': '清理生成文件后移入废纸篓',
  'backupDeleteScope.action.attachments': '清理附件副本后移入废纸篓',
  'backupDeleteScope.action.all': '清理所选文件后移入废纸篓',
  'backupDeleteScope.session': '仅备份',
  'backupDeleteScope.sessionDesc': '只将整个备份移入废纸篓，原位置文件保留。',
  'backupDeleteScope.generated': '备份及生成内容',
  'backupDeleteScope.generatedDesc': '先清理生成文件和登记对象；被引用、已变更或不安全的文件及备份均保留。',
  'backupDeleteScope.attachments': '备份及上传附件',
  'backupDeleteScope.attachmentsDesc': '先清理上传副本；不删原件，被引用副本及备份均保留。',
  'backupDeleteScope.all': '备份、上传附件及生成内容',
  'backupDeleteScope.allDesc': '先清理生成内容和上传副本；被引用、已变更或不安全的文件及备份均保留，不删原件。',
  'dialog.backups.notRestorable': '缺少清单，无法恢复',
  'dialog.backups.inconsistent': '有 {count} 个文件在复制时仍在写入',
  'dialog.close': '关闭',
  'error.title': '操作失败',
  'error.dismiss': '知道了',
  'status.backupCreated': '已备份 {count} 个会话',
  'status.backupWarning': '备份已完成，需注意：{message}',
  'status.backingUpSessions': '正在备份 · {done}/{total}',
  'status.backupOneReused': '内容与已有备份一致，未重复备份',
  'status.backupUpdated': '已更新现有备份，未新增副本',
  'status.backupManyReused': '{count} 个会话均无变化，已沿用原备份',
  'status.backupBreakdown': '备份完成 · 新建 {created} · 更新 {updated} · 沿用 {reused}',
  'status.backupStopped': '备份中断 · 已确认 {done}/{total} · {message}',
  'status.backupBeforeDelete': '删除前已创建备份',
  'status.batchDeleteBackups': '删除前已确认的备份中，新建 {created} 个，更新 {updated} 个，复用 {reused} 个。',
  'status.stopWarning': '停止任务时发生错误，已复查并确认会话空闲。',
  'status.deleted': '已删除 {count} 个会话',
  'status.deletedWithSkipped': '已删除 {deleted} 个会话，{active} 个正在运行的已跳过',
  'status.activeSkipped': '{count} 个会话正在运行，未删除',
  'status.batchDeleteProgress': '已删除 {deleted} 个会话；{active} 个运行中的会话已跳过。',
  'status.deletingSessions': '正在自动备份并删除会话：已完成 {done}/{total} 个…',
  'status.deleteWarning': '已删除的会话有以下提示：{message}',
  'status.restoreRefreshFailed': '会话已恢复，但备份列表刷新失败：{message}',
  'status.restoreBackupRemoveFailed': '会话已恢复，但备份未能自动删除。',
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
  'status.backupTrashed': '已将该备份移入系统废纸篓',
  'status.backupTrashPath': '废纸篓中的备份目录：{path}',
  'status.backupRetainedReason': '阻止原因：{message}',
  'status.artifactsCleaned': '已回收 {count} 项生成内容（{bytes}）。',
  'status.artifactsMissing': '{count} 项生成内容已不存在，不计入保留或回收。',
  'status.artifactsRetained': '保留 {count} 项生成内容；会话或备份引用、清理未授权或安全条件不满足时不会回收。',
  'status.artifactsShared': '{count} 项生成内容因会话或备份仍引用而保留，未删除。文件及引用会话编号：{message}。',
  'status.artifactsInput': '{count} 项生成内容仍被用作用户输入，已保留，未删除。文件及引用会话编号：{message}。',
  'status.artifactsFailed': '{count} 项生成内容检查或回收失败，清理结果未确认。原因：{message}。',
  'status.backupCleanupSkipped.persistence': '仍检测到原会话记录，未执行额外文件或缓存清理。',
  'status.backupCleanupSkipped.memory': '仍检测到内存中的会话对象，未执行额外文件或缓存清理。',
  'status.backupCleanupSkipped.directory': '仍检测到原会话日志目录，未执行额外文件或缓存清理。',
  'status.backupCleanupSkipped.backup': '仍有其他备份，未执行额外文件或缓存清理。',
  'status.backupCleanupWarning': '后续清理检查或操作失败：{message}',
  'status.backupRemoveRefreshFailed': '备份已移出备份库，但备份列表刷新失败：{message}',
  'error.backupRemoveUnconfirmed': '备份处理结果未确认：{message}。请先在操作记录中核对状态，再决定是否重试。',
  'error.backupRetained': '会话备份仍保留在原位置，未移入废纸篓：{message}。请处理原因并重新确认后再试。',
  'error.requestFailed': '请求失败：{message}',
  'error.restoreExists': '无法恢复：该会话已经在列表里了（可能已恢复过，或删除没有完成）。需要的话请先彻底删除它，再恢复这份备份。',
  'error.restoreDeleting': '该会话正在删除，请等待删除完成后再恢复备份。',
  'error.deleteFailed': '删除失败：{message}',
  'error.backupBlockedDelete': '备份失败，已取消删除：{message}',
  'menu.deleteOne': "移入会话垃圾篓…",
  'deleteOne.title': "移入会话垃圾篓？",
  'deleteOne.stopTitle': "停止工作并移入垃圾篓？",
  'deleteOne.desc': "7 天内可整条恢复，到期后自动清除。",
  'deleteOne.activity': '删除前将停止的工作',
  'deleteOne.action': "移入垃圾篓",
  'deleteOne.stopAction': "停止并移入垃圾篓",
  'deleteOne.pending': "正在停止工作并移入垃圾篓…",
  'deleteOne.leaseBusy': '会话日志仍被占用：可能有正在收尾的运行，或被其它进程持有。已持续等待仍未释放，请稍等几秒后重试。',
  'status.deletedOne': '已删除「{title}」',
  'trash.pick': "随会话移走 {name}",
  'trash.lossDesc': "会话和已备份的内容保留 7 天。下方列出的缺失文件无法恢复。",
  'trash.lossTitle': "有 {count} 个缺失文件无法重建历史版本",
  'trash.uploadLoss': "有 {count} 个上传附件的副本已缺失",
  'trash.mixedLoss': "有 {count} 个附件或生成文件无法备份",
  'trash.lostUpload': "上传附件 · {size} · 找不到上传副本，无法从快照恢复",
  'trash.uploadLossHint': "快照将保存会话记录、{uploads} 个可用上传附件及可核验的生成文件。",
  'trash.uploadFolderFinder': "在 Finder 中打开附件目录",
  'trash.uploadFolder': "打开附件目录",
  'trash.openedUploadFolder': "已打开附件目录",
  'trash.noUploads': "没有可移走的上传副本",
  'trash.partialUpload': "上传对象缺失，但仍有文件副本。请先核对附件，所有内容暂留原处。",
  'trash.oldUploads': "当前服务无法处理缺失的上传附件。请重启 Harness 并刷新页面，再查看文件对照。",
  'trash.mixedIssues': "有 {count} 项附件或生成文件需要核对",
  'trash.lossHint': "快照将保存会话记录、{uploads} 个上传附件及可核实的生成文件。其中包含 {count} 份已核实的历史版本。",
  'trash.lossFinal': "继续后，快照不含下列文件的副本。恢复会话时也无法找回这些文件。",
  'trash.lossAccept': "我已知晓以上 {count} 个缺失文件无法从快照恢复",
  'trash.lostEdit': "原文件已缺失，无法核验完整编辑记录",
  'trash.lostCopy': "原文件已缺失，没有可核实的完整副本",
  'trash.continueMove': "继续移入垃圾篓",
  'trash.noOriginals': "原路径下没有可移走的生成文件",
  'trash.notArchived': "有 {count} 个文件在删除前已缺失，快照中没有可恢复的副本。",
  'trash.historyCopies': "查看可备份的历史版本 · {count}",
  'trash.absentCount': '另有 {count} 个文件已缺失，仅保存核实过的历史版本，不写回原路径。',
  'trash.unsafeReveal': '路径未通过安全检查，无法定位',
  'trash.movedCount': '已移走 {count} 项生成文件',
  'trash.picked': "生成文件已选 {count} / {total} 项",
  'trash.selectAll': "全选生成文件",
  'trash.selectNone': "取消全选",
  'trash.acceptSnapshot': "确认快照版本，保留未选文件",
  'trash.snapshotReady': "已确认快照版本，未选文件保留原位。",
  'trash.confirmStep': "再次确认移入垃圾篓",
  'trash.confirmTitle': "将移走以下 {count} 个已修改的文件",
  'trash.confirmHint': "这些文件包含会话写入后的修改。确认后，当前版本将从原路径移入会话垃圾篓，可在 7 天内随会话恢复。",
  'trash.withUploads': "同时移走上传副本",
  'trash.back': "返回修改",
  'trash.confirmMove': "确认移入垃圾篓",
  'trash.title': "会话垃圾篓",
  'trash.scope': "移入范围",
  'trash.records': "会话记录",
  'trash.required': "必选",
  'trash.batch': "已选 {count} 个会话",
  'trash.attachmentHint': "仅移入上传副本，本机原件保留",
  'trash.generatedHint': "勾选全部，或在文件对照中逐项选择",
  'trash.keep': "{category}留在原处。",
  'trash.moveAll': "两类文件均随会话移入垃圾篓。",
  'trash.referencedBy': '引用会话 · {id}',
  'trash.parent': '父会话 · {id}',
  'trash.uploadImage': '上传图片 · {id}',
  'trash.catalog': '无法核验会话 {id} 的引用记录，文件和会话均未移动。请检查该会话的日志后重试。',
  'trash.referenceBusy': '检查期间有会话更新，本次未移动任何内容。请稍后重试。',
  'trash.filesystemTimeout': '文件检查或快照写入超时，未移动会话或原文件。请确认 DSH 主机可以访问相关目录后重试。',
  'trash.filesystemBusy': '仍有文件操作在处理。请稍等，检查会话垃圾篓后再重试。',
  'trash.filesystemInterrupted': '文件移动中断，结果需要核对。请先查看会话垃圾篓，确认状态后再重试。',
  'trash.more': '显示更多',
  'trash.compare': "查看文件对照",
  'trash.collapse': "收起文件对照",
  'trash.moving': "移入垃圾篓",
  'trash.keeping': "留在原处",
  'trash.noFiles': "无关联文件",
  'trash.directory': "文件夹",
  'trash.loadingFiles': "正在读取会话关联的文件…",
  'trash.filesError': "无法读取文件对照。{message}",
  'trash.incomplete': '有 {count} 项生成文件未通过核验',
  'trash.incompleteHint': '删除前需要完整快照。请核对文件后重新检查，所有内容暂留原处。',
  'trash.recheck': '重新检查',
  'trash.modified': '{count} 个生成文件已修改',
  'trash.modifiedHint': "快照会保存当前版本。移走已修改的文件需要再次确认，未选文件留在原处。",
  'trash.keepCurrent': '备份当前版本并保留全部生成文件',
  'trash.retained': '已选择保留全部生成文件',
  'trash.retainedHint': '确认移入后将备份当前版本。恢复会话不会覆盖工作区文件。',
  'trash.showChanges': '查看修改的文件',
  'trash.sizeChange': '会话写入 {before} → 当前 {after}',
  'trash.blocked': '尚未移动任何内容。',
  'trash.historyTitle': '可从会话记录备份 {count} 个文件',
  'trash.historyHint': '原路径上的文件已不存在。快照将保存会话里核实过的历史版本，恢复会话时不会将它们写回磁盘。',
  'trash.mixedHint': "快照保存当前版本和已核实的历史版本。缺失文件不会写回，移走已修改文件需再次确认。",
  'trash.keepHistory': '使用会话历史版本备份',
  'trash.keepMixed': '确认快照版本并保留生成文件',
  'trash.historySelected': '已选择将历史版本存入快照',
  'trash.historySelectedHint': '确认移入后才会建立快照。恢复会话时，缺失的文件仍保持缺失。',
  'trash.showReview': '查看快照中的文件版本',
  'trash.historyFile': '来自会话记录 · {size}',
  'trash.openParentFinder': '在 Finder 中打开所在文件夹',
  'trash.openParentFolder': '打开所在文件夹',
  'trash.openedParent': '已打开所在文件夹。',
  'trash.issue.content': '内容与会话记录不一致',
  'trash.editReview': '已确认由会话创建，编辑记录无法完整核验。将备份当前版本（{size}）。',
  'trash.extraReview': '另有 {count} 个文件需核对当前版本，可逐个选择是否移走。',
  'trash.issue.identity': '无法确认仍是原文件或目录',
  'trash.issue.missing': '原路径下找不到文件',
  'trash.issue.outside': '路径超出允许范围',
  'trash.issue.input': '可能是用户提供的原件',
  'trash.issue.unverified': '无法确认文件来源',
  'trash.noVerified': '此栏暂无已核验文件',
  'trash.hostOutdated': '当前服务不支持这项文件操作。请重新加载 DSH 的会话备份插件，或重启 DSH Web 后重试。',
  'trash.sessionGone': '找不到所选会话。请刷新会话列表后重新选择。',
  'trash.changed': "会话范围、引用关系或所选文件有变化，本次未执行。请重新核对后再确认。",
  'trash.soon': "24 小时内到期",
  'trash.remaining': "剩余 {count} 天",
  'trash.stopHint': "停止的工作和移除的计划任务无法恢复。",
  'trash.adjust': "调整删除范围",
  'trash.groupLoading': "正在核对关联会话…",
  'trash.groupError': "无法核对关联会话。{message}",
  'trash.groupTitle': "包含 {count} 个关联子会话",
  'trash.groupHint': "将一起备份、移入垃圾篓和恢复。",
  'trash.subagent': "子智能体",
  'trash.side': "侧会话",
  'trash.groupTotal': "共 {count} 个会话",
  'trash.groupParent': "所属会话",
  'trash.conflictTitle': "有其他会话保留了文件引用",
  'trash.sharedWarning': "继续后，仍在原处的所选共享文件也会移入垃圾篓。以下会话会保留，但可能无法再打开这些文件。",
  'trash.moveAnyway': "仍然移入垃圾篓",
  'trash.conflictHint': "可取消勾选对应类别，或到相关会话解除引用后重试。",
  'trash.attachments': "上传附件",
  'trash.generated': "生成文件",
  'trash.session': "仅会话记录",
  'trash.all': "上传附件和生成文件",
  'trash.scopeHint': "附件和生成文件均留在原处。",
  'trash.shared': "本次回收范围外的会话仍引用所选文件，整批删除已取消。",
  'trash.sharedLine': "{category} · {path} · 引用会话 {sessionId}",
  'trash.moreConflicts': "另有 {count} 项冲突。",
  'trash.deleting': "正在核对并回收会话与选中的文件…",
  'trash.deleted': "已将 {count} 个会话移入垃圾篓。",
  'trash.hint': "保留 7 天，到期自动清除。恢复和永久清除均作用于整条记录。",
  'trash.empty': "会话垃圾篓为空。",
  'trash.loading': "正在读取会话垃圾篓…",
  'trash.refresh': "刷新",
  'trash.damage': "无法读取 {count} 条垃圾篓记录，数据已保留。",
  'trash.deletedAt': "删除时间 {time}",
  'trash.expiresAt': "到期时间 {time}",
  'trash.expired': "已到期，等待清理。",
  'trash.restore': "恢复整条",
  'trash.resumeRestore': "继续恢复",
  'trash.purge': "永久清除…",
  'trash.confirmPurge': "永久清除整条",
  'trash.selectEntry': "选择 {title}（{time}）",
  'trash.regularTab': '回收记录 · {count}',
  'trash.interruptedTab': '异常残留 · {count}',
  'trash.interruptedHint': '备份中断，未生成完整快照。以下日志单独保留，不能直接还原，不按 7 天自动清除。',
  'trash.interruptedRemaining': '另有 {count} 条异常残留未纳入清除。',
  'trash.interruptedGroup': '{count} 份相同日志 · 共 {size}',
  'trash.logPath': '查看完整路径',
  'trash.interruptedLog': '日志副本 · {size}',
  'trash.interruptedUnavailable': '无法安全确认留存内容，已保护。请核对明细后刷新。',
  'trash.interruptedPurge': '清理所选残留…',
  'trash.interruptedWarning': '将永久清除 {sessions} 个会话的 {count} 份日志副本。这可能是最后可用的日志，清除后无法找回。不会删除原会话或原处文件。没有其他会话副本时，将检查并清理无用的会话缓存。',
  'trash.interruptedPurged': '已清除 {count} 份残留日志，涉及 {sessions} 个会话。',
  'trash.interruptedChanged': '残留内容已变化或无法核验，请刷新后重新确认。',
  'trash.selectable': "可选 {count} 条记录",
  'trash.selected': "已选 {count} 条记录 · {sessions} 个会话",
  'trash.purgeSelected': "永久清除所选…",
  'trash.batchWarning': "将永久清除以下 {count} 条记录中的 {sessions} 个会话、已回收的文件和快照。留在原处的文件不受影响。此操作无法撤销。",
  'trash.confirmSelected': "确认永久清除（{count} 条）",
  'trash.purgeProgress': "正在永久清除 · 已处理 {done} / {count} 条",
  'trash.batchPurged': "已永久清除 {count} 条记录，共 {sessions} 个会话。",
  'trash.batchPartial': "已确认清除 {count} 条，另有 {failed} 条未确认清除。请核对下方记录。",
  'trash.purgeWarning': "将永久清除 {count} 个会话、已回收的文件和本次快照。留在原处的文件不受影响。此操作无法撤销。",
  'trash.restored': "已恢复 {count} 个会话。",
  'trash.purged': "垃圾篓记录已永久清除。",
  'trash.unavailable': "操作中断，暂时无法恢复。",
  'trash.scopeSummary': "会话记录、{category}",
}

const en = {
  'library.search': 'Search by session name or ID',
  'library.total': '{count} backups',
  'library.matches': '{count} matches',
  'library.selectMatches': 'Select results',
  'library.noMatch': 'No matching backups',
  'library.guide': 'Backup guide',
  'operations.search': 'Search loaded records',
  'operations.attention': 'Needs attention',
  'operations.loaded': '{count} loaded',
  'operations.noMatch': 'No matches in loaded records',
  'operations.session': 'Session {id}',
  'operations.stage.created': 'Started',
  'operations.stage.completed': 'Completed',
  'operations.unknown': 'Unconfirmed',
  'operations.details': 'Operation details',
  'operations.status.interrupted': 'Interrupted',
  'library.trash': 'Trash',
  'footer.select': 'Select',
  'footer.exit': 'Exit select',
  'footer.backups': 'Backups',
  'cleanup.manageFiles': 'Associated files',
  'cleanup.manageFilesHint': 'View files currently associated with all sessions, with actions to open, select, and clean up.',
  'cleanup.rules': 'Scope and protection rules',
  'cleanup.filesScopeShort': 'Safe, backed-up generated source files can be cleaned up; backup copies remain restorable. Recorded size is not reclaimable space.',
  'cleanup.sessionId': 'Session ID: {id}',
  'cleanup.filesTitle': 'Files by session',
  'cleanup.fileDiagnostics': 'View reason',
  'cleanup.filesMore': 'Show more ({count} remaining)',
  'cleanup.filesScope': 'Lists registered temporary artifacts, queued upload copies, and delivered files from session or backup deliverables/presented records. Backed-up generated source files that pass safety checks can be selected for deletion; unbacked, changed, or unsafe generated sources remain read-only. Deleting a source file keeps its backup copy for session restoration; manually deleting that backup moves these copies to the macOS system Trash with the entire folder. The workspace and historical orphans are not scanned; without delivery records, all shell-generated files cannot be enumerated. Sizes are recorded sizes, not reclaimable space; shared uploads may appear in multiple sessions. Files and current references are checked only when a session is expanded.',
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
  'cleanup.fileStatus.referenced': 'Referenced by a session or a backup without independent contents; retained',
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
  'cleanup.revealed': 'Located.',
  'cleanup.copied': 'Full path copied.',
  'cleanup.copyFailed': 'Copy failed. Select the path to copy it manually.',
  'cleanup.openError': 'Action failed: {message}',
  'cleanup.filesError': 'Inventory could not be read: {message}',
  'cleanup.pendingError': '{sessionId}: {reason}',
  'cleanup.selectFile': 'Select this file',
  'cleanup.selectSession': 'Select all loaded cleanable files in this session',
  'cleanup.selectedCount': '{count} files selected',
  'cleanup.removeSelected': 'Delete selected files',
  'cleanup.clearSelection': 'Clear selection',
  'cleanup.removeAll': 'Delete all cleanable files',
  'cleanup.removePreviewTitle': 'Confirm file deletion',
  'cleanup.removePreviewDescription': 'The Host froze this deletion preview. Confirm to attempt cleanup of the listed sources and backup previews associated with selected upload copies. Retention and failures are reported separately. Deleting a source file keeps its backup copy for session restoration; manually deleting that backup moves these copies to the macOS system Trash with the entire folder.',
  'cleanup.removePreviewScopeSelected': 'Scope: selected files',
  'cleanup.removePreviewScopeAll': 'Scope: all cleanable source files, including unexpanded sessions and excluding read-only files and backup copies',
  'cleanup.removePreviewFiles': '{count} files in this preview ({bytes}).',
  'cleanup.removePreviewNames': 'File names',
  'cleanup.removeWarning': 'The listed source files will be removed from their current locations. Referenced, protected, changed, or failed-check files remain and are listed in the result. Upload originals are unaffected.',
  'cleanup.removeAcknowledge': 'I have checked this list and confirm deletion of the listed source files.',
  'cleanup.removeCancel': 'Cancel',
  'cleanup.removeConfirm': 'Delete',
  'cleanup.removeBusy': 'Deleting; keep this window open…',
  'cleanup.removeError': 'Preview or confirmation failed: {message}',
  'cleanup.removeResult': 'Deletion result',
  'cleanup.removeResultRemoved': 'Removed {count} files ({bytes}).',
  'cleanup.removeResultRetained': '{count} items retained or not confirmed removed; see their status and reasons.',
  'cleanup.removeResultMissing': '{count} source files are already missing; not counted as retained or reclaimed.',
  'cleanup.removeResultFailed': '{count} removal or ledger updates failed; check the reasons below.',
  'cleanup.removeResultFailure': '{id}: {reason}',
  'cleanup.removeResultRetry': 'Fix the cause and preview again in Associated files.',
  'cleanup.removeResultEmpty': 'No files were removed; retained and failed items are listed above.',
  'status.attachmentsCleaned': 'Reclaimed {count} uploaded file copies ({bytes}).',
  'status.attachmentsMissing': '{count} uploaded copies are already missing; not counted as retained or reclaimed.',
  'status.attachmentsRetained': 'Kept {count} upload copies because session references, legacy-backup dependencies, or use protection still apply. Originals are unaffected. This is normal retention, not a cleanup failure.',
  'status.previewsCleaned': 'Also removed {count} backup preview copies ({bytes}).',
  'status.previewsRetained': 'Kept {count} backup preview copies for review.',
  'status.previewsUnknown': 'The number of some remaining backup previews is unconfirmed; review the check results.',
  'status.previewsFailed': 'Backup preview cleanup is incomplete for {count} items: {message}.',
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
  'dialog.delete.title': "Move selected sessions to trash?",
  'dialog.delete.description': "Restore the entire batch within 7 days. Stop running sessions separately first.",
  'deleteScope.session': 'Session only',
  'deleteScope.generated': 'Session and generated content',
  'deleteScope.attachments': 'Session and uploaded attachments',
  'deleteScope.all': 'Session, uploaded attachments, and generated content',
  'dialog.delete.confirm': "Move to trash ({count})",
  'dialog.delete.cancel': 'Cancel',
  'dialog.backups.title': 'Session backups',
  'dialog.backups.sharedConfirmation': 'Shared files listed below will be kept. Other eligible original files and this backup will be moved to Trash. Continue?',
  'dialog.backups.viewBackups': 'Backups',
  'dialog.backups.viewLabel': 'Backup history, operations or trash',
  'dialog.backups.viewOperations': 'Operations',
  'dialog.backups.verify': 'Verify backup',
  'dialog.backups.verifying': 'Verifying…',
  'dialog.backups.select': 'Select “{title}”',
  'dialog.backups.selectAll': 'Select all',
  'dialog.backups.selected': '{count} backups selected',
  'dialog.backups.clearSelection': 'Clear selection',
  'dialog.backups.removeSelected': 'Delete selected',
  'dialog.backups.batchRemoveTitle': 'Move {count} selected backups to Trash?',
  'dialog.backups.batchRemoveConfirm': 'Move {count} backups to Trash',
  'dialog.backups.batchProgress.prepare': 'Reading lists {done}/{total}…',
  'dialog.backups.batchProgress.remove': 'Checking selected cleanup and processing {total} backups…',
  'dialog.backups.selectionChanged': 'The backup list changed. Select backups again.',
  'dialog.backups.batchResult.remove': 'Backup processing finished: {succeeded} succeeded, {failed} incomplete',
  'dialog.backups.batchResult.unconfirmed': '{unknown} results unconfirmed. Check operation history.',
  'dialog.backups.batchResult.prepare': 'List read complete: {succeeded} ready, {failed} unreadable',
  'dialog.backups.batchResult.details': 'View individual results ({count})',
  'dialog.backups.batchResult.removed': 'Deleted',
  'dialog.backups.batchResult.unknown': 'Result unconfirmed. Check operation history',
  'dialog.backups.batchResult.failed': 'Failed: {message}',
  'dialog.backups.batchResult.followUpFailed': 'Follow-up step failed: {message}',
  'dialog.backups.removalDetails': 'View associated files',
  'dialog.backups.healthScan': 'Scan library',
  'dialog.backups.healthScanning': 'Scanning and verifying backups…',
  'dialog.backups.healthAnnounced': 'Scan complete: {status}, {count} backups checked',
  'dialog.backups.healthNote': 'Read-only verification of backed-up contents; large libraries may take time.',
  'dialog.backups.healthStatus.empty': 'Backup library is empty',
  'dialog.backups.healthStatus.healthy': 'All backed-up contents passed verification',
  'dialog.backups.healthStatus.limited': 'Some contents were not backed up or could not be verified',
  'dialog.backups.healthStatus.invalid': 'Damaged or unsafe entries found',
  'dialog.backups.healthStatus.unavailable': 'Backup library is unavailable',
  'dialog.backups.healthRoot.present': 'Backup directory is readable',
  'dialog.backups.healthRoot.absent': 'Backup directory does not exist yet',
  'dialog.backups.healthRoot.unavailable': 'Backup directory could not be read. Check the scan details for the cause.',
  'dialog.backups.healthStat.discovered': 'Backups',
  'dialog.backups.healthStat.healthy': 'Backed-up contents passed',
  'dialog.backups.healthStat.limited': 'Limited',
  'dialog.backups.healthStat.invalid': 'Invalid',
  'dialog.backups.healthStat.unreadable': 'Unreadable',
  'dialog.backups.healthDetails': 'View scan details ({count})',
  'dialog.backups.healthDetailsMeta': '{pending} staged entries · {issues} findings',
  'dialog.backups.healthChecked': 'Scanned at {time}',
  'dialog.backups.healthBackup': '{path} · {status}',
  'dialog.backups.healthIssue': '{path} · {kind}: {reason}',
  'dialog.backups.healthMore': '{count} additional findings are not expanded.',
  'verification.healthy': 'Backed-up contents passed verification',
  'verification.invalid': 'Verification failed',
  'verification.limited': 'Some contents were not backed up or could not be verified',
  'verification.absent': 'Not included',
  'verification.unverified': 'Not verified',
  'verification.check.healthy': 'Verified',
  'verification.check.limited': 'Some contents were not backed up',
  'verification.count': '{count} items',
  'verification.skipped': '{count} items not backed up',
  'verification.legacy': 'This legacy backup does not include this manifest',
  'verification.summary': '{status} · {time}',
  'verification.details': 'View verification details ({count})',
  'verification.error': 'Verification failed: {message}',
  'verification.part.logs': 'Session logs',
  'verification.part.generated': 'Generated files',
  'verification.part.artifacts': 'Registered objects',
  'verification.part.attachments': 'Uploaded attachment copies',
  'operations.loading': 'Loading operation history…',
  'operations.moreLoading': 'Loading more records…',
  'operations.moreError': 'Could not load more records: {message}',
  'operations.moreRetry': 'Retry loading more records',
  'operations.empty': 'No readable operation records yet.',
  'operations.refresh': 'Refresh',
  'operations.more': 'Load more records',
  'operations.error': 'Could not load operation history: {message}',
  'operations.recordError': 'An operation record could not be read: {message}',
  'operations.kind.create': 'Back up session',
  'operations.kind.delete': 'Delete session',
  'operations.kind.restore': 'Restore backup',
  'operations.kind.remove': 'Delete backup',
  'operations.status.running': 'Unconfirmed',
  'operations.status.completed': 'Completed',
  'operations.status.failed': 'Failed',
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
  'operations.backupPath': 'Original backup path:',
  'operations.trashPath': 'Trash path confirmed at the time:',
  'operations.trashReceiptHint': 'This receipt confirms the move when the operation completed. Current existence and recoverability at this path have not been checked.',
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
  'operations.stage.remove-source-cleanup-starting': 'Checking associated files',
  'operations.stage.remove-generated-cleanup-complete': 'Generated-file checks finished',
  'operations.stage.remove-source-cleanup-complete': 'Associated-file checks finished',
  'operations.stage.restore-validated': 'Backup contents checked',
  'operations.stage.restore-files-starting': 'Starting file restoration',
  'operations.stage.restore-log-created': 'Restore directory created',
  'operations.stage.restore-log-complete': 'Session log restored',
  'operations.stage.restore-attached': 'Workspace registration handled',
  'operations.stage.remove-backup-starting': 'Starting backup removal',
  'operations.stage.remove-backup-complete': 'Backup removed',
  'operations.authorization': 'Authorized scope: {details}',
  'operations.stopActivity': 'stop session activity',
  'dialog.backups.empty': 'No manual backups yet. Use the session menu to create a backup. Deleted sessions are in Trash.',
  'dialog.backups.loading': 'Loading backups…',
  'dialog.backups.restore': 'Restore',
  'dialog.backups.remove': 'Delete backup',
  'dialog.backups.removeConfirm': 'Move to Trash',
  'dialog.backups.removeTitle': 'Move backup “{title}” to Trash?',
  'dialog.backups.removeDescription': 'Without file cleanup selected, moves each entire backup folder and all archived contents directly to the system Trash on the macOS host running DSH. With cleanup selected, checks and completes it first; protected files, failed checks, or failed deletions keep the backup at its original location. Emptying Trash may make recovery impossible. Other systems are not supported yet.',
  'dialog.backups.removing': 'Checking selected cleanup and processing backup…',
  'dialog.backups.restoring': 'Restoring…',
  'backupFiles.title': 'Backup file list',
  'backupFiles.details': 'File details',
  'backupFiles.open': 'Open',
  'backupFiles.opening': 'Opening…',
  'backupFiles.opened': 'Opened',
  'backupFiles.openLabel': 'Open “{name}” from this backup',
  'backupFiles.openTitle': 'Open this archived file directly with the host’s default application',
  'backupFiles.directOpenHint': 'Opens the archived file directly without a preview copy. Saving edits changes this backup.',
  'backupFiles.revealTitle': 'Show this archived backup copy in the file manager',
  'backupFiles.revealing': 'Locating…',
  'backupFiles.sourcePath': 'Original path:',
  'backupFiles.backupPath': 'Backup copy path:',
  'backupFiles.location': 'Backup directory:',
  'backupFiles.included': 'Included',
  'backupFiles.excluded': 'Not included',
  'backupFiles.sessionOnly': 'This backup contains only session logs; no generated files, registered objects, or upload copies were archived in it. That does not mean the session has no associated files — see Associated files.',
  'backupFiles.countFiles': 'Archived files: {count}',
  'backupFiles.countFilesDirs': 'Archived files: {files}, folders: {directories}',
  'backupFiles.countDirs': 'Archived folders: {count}',
  'backupFiles.countWithSkipped': '{base}; {count} skipped',
  'backupFiles.countNoFilesSkipped': 'No archived files ({count} skipped)',
  'backupFiles.countSessionOnly': 'Session records only',
  'backupFiles.countUnknown': 'Unknown (file list missing)',
  'backupFiles.countPartial': 'Cannot fully determine (some file lists missing)',
  'backupFiles.countPartialKnown': 'Known archived items: {count} (some lists missing)',
  'backupFiles.listHint': 'Select the archive count or “Session records only” to see the backup directory and file details. Counts cover archived files only. “Session records only” means this backup contains no archived file copies — it does not mean the session has no associated files (see Associated files). Older backups with a missing or incomplete list say why they cannot be determined.',
  'backupFiles.browseLoadFailed': 'Could not read the file list: {message}',
  'backupFiles.browseUnavailable': 'This backup has no readable file list (an older backup or a missing list), so its files cannot be determined and no file count is shown.',
  'backupFiles.loading': 'Loading file list…',
  'backupFiles.loadFailed': 'Could not read the list: {message}. Retry before confirming.',
  'backupFiles.retry': 'Retry',
  'backupFiles.unavailable': 'This older backup has no file list, so associated files are unknown. The entire backup folder will still move to the system Trash.',
  'backupFiles.partial': 'Some category lists are missing; affected items are marked “unknown”.',
  'backupFiles.group.generated': 'Generated files',
  'backupFiles.group.attachments': 'Uploaded files',
  'backupFiles.group.other': 'Other files',
  'backupFiles.uploadHint': 'DSH-managed copies only; local originals are excluded.',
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
  'backupDeleteScope.count': ' ({count} items)',
  'backupDeleteScope.removalNotice': 'Selected original-location files may be permanently deleted; they do not enter this backup’s Trash folder. Check and complete the selected cleanup first, then move the entire backup folder to the system Trash with every archived copy inside. Protected files, failed checks, or failed deletions keep the backup.',
  'backupDeleteScope.base': 'With no cleanup selected, move the complete backup directly to the system Trash. Selected cleanup must finish before the move.',
  'backupDeleteScope.attachmentsOption': 'Also attempt cleanup of uploaded attachment copies',
  'backupDeleteScope.attachmentsOptionDesc': 'First attempt permanent cleanup of upload copies at their original storage locations. Session references, legacy-backup dependencies, and active use keep both copies and the backup; local upload originals stay. Legacy previews are cleaned separately.',
  'backupDeleteScope.generatedOption': 'Also attempt cleanup of generated files',
  'backupDeleteScope.generatedOptionDesc': 'First attempt permanent cleanup of original-location generated files and registered objects. Keep files and the backup when the session is live, references remain, contents changed, or safety is unverified.',
  'backupDeleteScope.selection.session': 'Move only the entire backup to Trash; keep original-location files.',
  'backupDeleteScope.selection.generated': 'Complete permanent cleanup of original-location generated contents first, then move the complete backup to Trash. Incomplete cleanup keeps the backup.',
  'backupDeleteScope.selection.attachments': 'Complete permanent cleanup of uploaded attachment copies first, then move the complete backup to Trash. Incomplete cleanup keeps the backup.',
  'backupDeleteScope.selection.all': 'Complete permanent cleanup of original-location generated contents and uploaded copies first, then move the complete backup to Trash. Incomplete cleanup keeps the backup.',
  'backupDeleteScope.action.session': 'Move to Trash',
  'backupDeleteScope.action.generated': 'Clean generated files, then move to Trash',
  'backupDeleteScope.action.attachments': 'Clean uploaded copies, then move to Trash',
  'backupDeleteScope.action.all': 'Clean selected files, then move to Trash',
  'backupDeleteScope.session': 'Backup only',
  'backupDeleteScope.sessionDesc': 'Moves only the entire backup to Trash; original-location files stay.',
  'backupDeleteScope.generated': 'Backup and generated content',
  'backupDeleteScope.generatedDesc': 'Clean generated files and registered objects first; referenced, changed, or unsafe items and the backup remain.',
  'backupDeleteScope.attachments': 'Backup and uploaded attachments',
  'backupDeleteScope.attachmentsDesc': 'Clean upload copies first; originals stay untouched, and referenced copies and the backup remain.',
  'backupDeleteScope.all': 'Backup, uploads, and generated content',
  'backupDeleteScope.allDesc': 'Clean generated content and upload copies first; referenced, changed, or unsafe items and the backup remain. Originals stay untouched.',
  'dialog.backups.notRestorable': 'Manifest missing; cannot restore',
  'dialog.backups.inconsistent': '{count} files were still being written during the copy',
  'dialog.close': 'Close',
  'error.title': 'Operation failed',
  'error.dismiss': 'Dismiss',
  'status.backupCreated': 'Backed up {count} sessions',
  'status.backupWarning': 'Backup completed with warnings: {message}',
  'status.backingUpSessions': 'Backing up · {done}/{total}',
  'status.backupOneReused': 'Already backed up identically; nothing new was written',
  'status.backupUpdated': 'Updated the existing backup without adding another copy',
  'status.backupManyReused': 'Reused {count} unchanged backups',
  'status.backupBreakdown': 'Backups complete · {created} new · {updated} updated · {reused} reused',
  'status.backupStopped': 'Backup interrupted · {done}/{total} confirmed · {message}',
  'status.backupBeforeDelete': 'Created a backup before deletion',
  'status.batchDeleteBackups': 'Confirmed backups before deletion: {created} created, {updated} updated, {reused} reused.',
  'status.stopWarning': 'The stop service reported an error. A follow-up check confirmed the session was idle.',
  'status.deleted': 'Deleted {count} sessions',
  'status.deletedWithSkipped': 'Deleted {deleted} sessions; skipped {active} still running',
  'status.activeSkipped': '{count} sessions are running and were not deleted',
  'status.batchDeleteProgress': 'Deleted {deleted} sessions; skipped {active} running sessions.',
  'status.deletingSessions': 'Backing up and deleting sessions: {done}/{total} completed…',
  'status.deleteWarning': 'Warnings for deleted sessions: {message}',
  'status.restoreRefreshFailed': 'The session was restored, but refreshing the backup list failed: {message}',
  'status.restoreBackupRemoveFailed': 'The session was restored, but its backup could not be removed automatically.',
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
  'status.backupTrashed': 'Backup moved to the system Trash',
  'status.backupTrashPath': 'Backup directory in Trash: {path}',
  'status.backupRetainedReason': 'Blocking reason: {message}',
  'status.artifactsCleaned': 'Reclaimed {count} generated items ({bytes}).',
  'status.artifactsMissing': '{count} generated items are already missing; not counted as retained or reclaimed.',
  'status.artifactsRetained': 'Retained {count} generated items because of session or backup references, unselected cleanup, or unmet safety conditions.',
  'status.artifactsShared': 'Retained {count} generated items still referenced by a session or backup; these items were not deleted. Files and referencing session IDs: {message}.',
  'status.artifactsInput': 'Retained {count} generated items still referenced as user inputs; these items were not deleted. Files and referencing session IDs: {message}.',
  'status.artifactsFailed': 'Verification or reclamation failed for {count} generated items; cleanup is unconfirmed. Reason: {message}.',
  'status.backupCleanupSkipped.persistence': 'The original session record is still present; additional file or cache cleanup was skipped.',
  'status.backupCleanupSkipped.memory': 'A session object is still loaded in memory; additional file or cache cleanup was skipped.',
  'status.backupCleanupSkipped.directory': 'The original session log directory is still present; additional file or cache cleanup was skipped.',
  'status.backupCleanupSkipped.backup': 'Another backup is still present; additional file or cache cleanup was skipped.',
  'status.backupCleanupWarning': 'A follow-up cleanup check or operation failed: {message}',
  'status.backupRemoveRefreshFailed': 'The backup left the library, but refreshing the backup list failed: {message}',
  'error.backupRemoveUnconfirmed': 'The backup outcome is unconfirmed: {message}. Check its status in Operation history before deciding whether to retry.',
  'error.backupRetained': 'The session backup remains at its original location and was not moved to Trash: {message}. Resolve the reason and confirm again before retrying.',
  'error.requestFailed': 'Request failed: {message}',
  'error.restoreExists': 'Cannot restore: that session already exists in the list (it may already be restored, or the delete never completed). Delete it first if you want to restore this backup.',
  'error.restoreDeleting': 'This session is being deleted. Wait for deletion to finish, then retry restoring the backup.',
  'error.deleteFailed': 'Delete failed: {message}',
  'error.backupBlockedDelete': 'Backup failed; the delete was cancelled: {message}',
  'menu.deleteOne': "Move to session trash…",
  'deleteOne.title': "Move to session trash?",
  'deleteOne.stopTitle': "Stop work and move to trash?",
  'deleteOne.desc': "Restore the entire entry within 7 days. It is cleared automatically after expiry.",
  'deleteOne.activity': 'Work that will be stopped before deletion',
  'deleteOne.action': "Move to trash",
  'deleteOne.stopAction': "Stop and move to trash",
  'deleteOne.pending': "Stopping work and moving to trash…",
  'deleteOne.leaseBusy': "The session's log is still held — work may be finishing, or another process owns it. It did not release in time; wait a few seconds and retry.",
  'status.deletedOne': 'Deleted “{title}”',
  'trash.pick': "Move {name} with the session",
  'trash.lossDesc': "The session and saved copies are kept for 7 days. Missing files listed below cannot be restored.",
  'trash.lossTitle': "No recoverable version for {count} missing files",
  'trash.uploadLoss': "Missing uploaded copies · {count}",
  'trash.mixedLoss': "Uploads or generated files that cannot be saved · {count}",
  'trash.lostUpload': "Upload · {size} · The uploaded copy is missing and cannot be restored from this snapshot.",
  'trash.uploadLossHint': "The snapshot will save the session, {uploads} available uploads and verified generated files.",
  'trash.uploadFolderFinder': "Open uploads folder in Finder",
  'trash.uploadFolder': "Open uploads folder",
  'trash.openedUploadFolder': "Opened uploads folder",
  'trash.noUploads': "No uploaded copies are available to move",
  'trash.partialUpload': "An upload is missing but a named copy remains. Check the upload before continuing. Nothing has moved.",
  'trash.oldUploads': "This host cannot review missing uploads. Restart Harness, refresh the page and compare files again.",
  'trash.mixedIssues': "Uploads or generated files to check · {count}",
  'trash.lossHint': "The snapshot will include session records, {uploads} uploads and verified outputs, including {count} versions from session history.",
  'trash.lossFinal': "The snapshot will omit the following files. Restoring the session cannot recover them.",
  'trash.lossAccept': "I understand the snapshot cannot restore these {count} missing files",
  'trash.lostEdit': "The file is missing and its edit history could not be verified",
  'trash.lostCopy': "The file is missing and no complete copy could be verified",
  'trash.continueMove': "Continue to trash",
  'trash.noOriginals': "No generated files remain at the original locations",
  'trash.notArchived': "No recoverable copies exist for {count} files missing before deletion.",
  'trash.historyCopies': "View verified historical copies · {count}",
  'trash.absentCount': 'Another {count} files are missing. Only verified historical copies are saved. Restore leaves those paths absent.',
  'trash.unsafeReveal': 'This location could not be verified safely',
  'trash.movedCount': 'Generated items moved · {count}',
  'trash.picked': "Generated items selected · {count} of {total}",
  'trash.selectAll': "Select all generated items",
  'trash.selectNone': "Deselect all",
  'trash.acceptSnapshot': "Accept snapshot versions and keep unselected files",
  'trash.snapshotReady': "Snapshot versions confirmed. Unselected files stay in place.",
  'trash.confirmStep': "Confirm moving modified files",
  'trash.confirmTitle': "Move these {count} modified files?",
  'trash.confirmHint': "These files include later edits. Their current versions will leave the original paths and can be restored with the session for 7 days.",
  'trash.withUploads': "Move uploaded copies too",
  'trash.back': "Back to selection",
  'trash.confirmMove': "Confirm move to trash",
  'trash.title': "Session trash",
  'trash.scope': "Items to move",
  'trash.records': "Session records",
  'trash.required': "Required",
  'trash.batch': "{count} selected sessions",
  'trash.attachmentHint': "Only DSH copies move. Local originals stay in place.",
  'trash.generatedHint': "Select all or choose individual items in Compare files.",
  'trash.keep': "Kept in place: {category}.",
  'trash.moveAll': "Both file categories move with the session records.",
  'trash.referencedBy': 'Referenced by session · {id}',
  'trash.parent': 'Parent session · {id}',
  'trash.uploadImage': 'Uploaded image · {id}',
  'trash.catalog': 'Could not verify references in session {id}. Nothing was moved. Check its log and try again.',
  'trash.referenceBusy': 'Sessions changed during verification. Nothing was moved. Try again shortly.',
  'trash.filesystemTimeout': 'File verification or snapshot writing timed out. The session and original files were not moved. Check that the DSH Host can access the folders, then retry.',
  'trash.filesystemBusy': 'A file operation is still running. Wait a moment and check Session Trash before retrying.',
  'trash.filesystemInterrupted': 'The file move was interrupted. Check Session Trash to confirm the outcome before retrying.',
  'trash.more': 'Show more',
  'trash.compare': "Compare files",
  'trash.collapse': "Hide comparison",
  'trash.moving': "Move to trash",
  'trash.keeping': "Keep in place",
  'trash.noFiles': "No associated files",
  'trash.directory': "Folder",
  'trash.loadingFiles': "Loading associated files…",
  'trash.filesError': "Could not load the comparison. {message}",
  'trash.incomplete': 'Unverified generated items · {count}',
  'trash.incompleteHint': 'Deletion requires a complete snapshot. Everything stays in place until you resolve these issues and check again.',
  'trash.recheck': 'Check again',
  'trash.issue.content': 'Contents differ from the session record',
  'trash.editReview': 'Created by this session. The edit history is incomplete. The current version ({size}) will be saved.',
  'trash.extraReview': 'Review {count} current files and choose which to move.',
  'trash.modified': '{count} generated files have changed',
  'trash.modifiedHint': "The snapshot saves current versions. Moving modified files requires a second confirmation. Unselected files stay in place.",
  'trash.keepCurrent': 'Back up current versions and keep all outputs',
  'trash.retained': 'All generated files will stay in place',
  'trash.retainedHint': 'Confirm to save the current versions. Restoring the session will leave workspace files untouched.',
  'trash.showChanges': 'View changed files',
  'trash.sizeChange': 'Recorded {before} → current {after}',
  'trash.blocked': 'Nothing has been moved.',
  'trash.historyTitle': 'The session log contains versions of {count} files',
  'trash.historyHint': 'The files are absent. The snapshot can include verified versions from the session log. Restoring the session leaves the paths absent.',
  'trash.mixedHint': "The snapshot saves current and verified historical versions. Missing files stay absent. Moving modified files requires a second confirmation.",
  'trash.keepHistory': 'Use recorded versions for the snapshot',
  'trash.keepMixed': 'Confirm snapshot versions and keep outputs in place',
  'trash.historySelected': 'Recorded versions selected for the snapshot',
  'trash.historySelectedHint': 'Confirm to create the snapshot. The missing files will remain absent when the session is restored.',
  'trash.showReview': 'Review the file versions in the snapshot',
  'trash.historyFile': 'From the session record · {size}',
  'trash.openParentFinder': 'Open containing folder in Finder',
  'trash.openParentFolder': 'Open containing folder',
  'trash.openedParent': 'Containing folder opened.',
  'trash.issue.identity': 'File or directory identity could not be confirmed',
  'trash.issue.missing': 'Missing at the original path',
  'trash.issue.outside': 'Outside the permitted location',
  'trash.issue.input': 'May be an original user input',
  'trash.issue.unverified': 'Source could not be verified',
  'trash.noVerified': 'No verified files in this column',
  'trash.hostOutdated': 'This Host does not support the requested file action. Reload the session backup plugin or restart DSH Web, then retry.',
  'trash.sessionGone': 'A selected session could not be found. Refresh the session list and select it again.',
  'trash.changed': "The session group, selected files or their references changed. Nothing was moved. Review the selection again.",
  'trash.soon': "Expires within 24 hours",
  'trash.remaining': "{count} days left",
  'trash.stopHint': "Stopped work and removed scheduled tasks cannot be restored.",
  'trash.adjust': "Adjust selection",
  'trash.groupLoading': "Checking linked sessions…",
  'trash.groupError': "Could not verify linked sessions. {message}",
  'trash.groupTitle': "Includes {count} linked sessions",
  'trash.groupHint': "These sessions will be backed up, moved to Trash and restored together.",
  'trash.subagent': "Subagent",
  'trash.side': "Side conversation",
  'trash.groupTotal': "{count} sessions in total",
  'trash.groupParent': "Parent session",
  'trash.conflictTitle': "Files referenced by other sessions",
  'trash.sharedWarning': "Selected shared files still present will also move to Trash. The sessions below will remain but may lose access to these files.",
  'trash.moveAnyway': "Move to Trash anyway",
  'trash.conflictHint': "Uncheck the affected categories or remove the references in the listed sessions and try again.",
  'trash.attachments': "Uploaded attachments",
  'trash.generated': "Generated files",
  'trash.session': "Session records only",
  'trash.all': "upload attachments and generated files",
  'trash.scopeHint': "Attachments and generated files stay in place.",
  'trash.shared': "Sessions outside this group reference the selected files. The entire deletion was cancelled.",
  'trash.sharedLine': "{category} · {path} · referenced by session {sessionId}",
  'trash.moreConflicts': "{count} more conflicts.",
  'trash.deleting': "Checking and moving sessions and selected files to the trash…",
  'trash.deleted': "Moved {count} sessions to the trash.",
  'trash.hint': "Entries expire after 7 days. Restore and permanent removal apply to the entire entry.",
  'trash.empty': "The session trash is empty.",
  'trash.loading': "Loading session trash…",
  'trash.refresh': "Refresh",
  'trash.damage': "Could not read {count} trash entries. Their data was kept.",
  'trash.deletedAt': "Deleted {time}",
  'trash.expiresAt': "Expires {time}",
  'trash.expired': "Expired and awaiting cleanup.",
  'trash.restore': "Restore entry",
  'trash.resumeRestore': "Resume restore",
  'trash.purge': "Permanently remove…",
  'trash.confirmPurge': "Permanently remove entry",
  'trash.selectEntry': "Select {title} ({time})",
  'trash.regularTab': 'Trash entries · {count}',
  'trash.interruptedTab': 'Interrupted · {count}',
  'trash.interruptedHint': 'Backup stopped before completion. These logs cannot be restored as full snapshots and do not expire after 7 days.',
  'trash.interruptedRemaining': '{count} interrupted entries were excluded from removal.',
  'trash.interruptedGroup': '{count} identical logs · {size} total',
  'trash.logPath': 'Show full path',
  'trash.interruptedLog': 'Log copy · {size}',
  'trash.interruptedUnavailable': 'Contents could not be verified and are protected. Review the details and refresh.',
  'trash.interruptedPurge': 'Remove selected log copies…',
  'trash.interruptedWarning': 'Permanently remove {count} log copies for {sessions} sessions? These may be the last available copies. Original sessions and files stay in place. Unused projection caches will be checked for cleanup when no copies remain.',
  'trash.interruptedPurged': 'Removed {count} log copies for {sessions} sessions.',
  'trash.interruptedChanged': 'The interrupted snapshot changed or could not be verified. Refresh and review it again.',
  'trash.selectable': "Available to select · {count}",
  'trash.selected': "Selected entries · {count} / Sessions · {sessions}",
  'trash.purgeSelected': "Remove selected permanently…",
  'trash.batchWarning': "Permanently remove the {count} entries below, including {sessions} sessions, their recycled files and snapshots? Files left in place are unaffected. This cannot be undone.",
  'trash.confirmSelected': "Remove permanently ({count})",
  'trash.purgeProgress': "Removing permanently · {done} of {count} processed",
  'trash.batchPurged': "Permanently removed {count} entries containing {sessions} sessions.",
  'trash.batchPartial': "Confirmed removals · {count}. Could not confirm removal of {failed} entries. Review the details below.",
  'trash.purgeWarning': "Permanently remove {count} sessions, the files moved with them and this snapshot? Files left in place are unaffected. This cannot be undone.",
  'trash.restored': "Restored {count} sessions.",
  'trash.purged': "The trash entry was permanently removed.",
  'trash.unavailable': "The operation was interrupted and restore is currently unavailable.",
  'trash.scopeSummary': "Session records and {category}",
}

const CSS = `
.dshsb-footer { display: flex; flex-direction: column; gap: 4px; width: 100%; min-width: 0; }
.dshsb-bar { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.dshsb-count, .dshsb-status { font-size: 11px; line-height: 16px; opacity: .7; margin: 0; overflow-wrap: anywhere; }
.dshsb-status:empty { display: none; }
.dshsb-notice { position: fixed; inset-inline-end: max(16px, env(safe-area-inset-right)); inset-block-end: max(16px, env(safe-area-inset-bottom)); width: max-content; max-width: min(410px, calc(100vw - 32px)); max-height: min(40vh, 320px); overflow: auto; display: flex; align-items: flex-start; gap: 12px; box-sizing: border-box; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); box-shadow: 0 5px 22px rgb(0 0 0 / 16%); font-size: 13px; }
.dshsb-notice > div { min-width: 0; overflow-wrap: anywhere; }
.dshsb-notice p { margin: 0; }
.dshsb-notice p + p { margin-top: 4px; }
.dshsb-notice button { flex: none; }
/* Keep the checkbox ahead of status icons and independent of the host label markup. */
.dshsb-row { order: -1; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; width: 22px; height: 26px; }
.dshsb-row > input.dshsb-rowCheckbox { appearance: auto; box-sizing: border-box; width: 16px; height: 16px; margin: 0; padding: 0; cursor: pointer; accent-color: var(--dsw-alias-button-primary-fill, #2461cb); }
.dshsb-row > input:disabled { cursor: default; }
.dshsb-row > input:focus-visible { outline: 2px solid var(--dsw-alias-link, #2461cb); outline-offset: 2px; }
.dshsb-trash-dialog[role="dialog"] { width: min(492px, calc(100vw - 28px)); max-width: 100%; max-height: 100%; box-sizing: border-box; overflow: hidden; gap: 12px; padding-bottom: 16px; }
.dshsb-trash-dialog.dshsb-wide[role="dialog"] { width: min(690px, calc(100vw - 28px)); }
.dshsb-trash-dialog > :last-child { flex-shrink: 0; flex-wrap: wrap; }
body[data-ds-dark-theme] { --dshsb-generated: #c2a6ff; --dshsb-soon: #ffc77f; }
.dshsb-trash-content > :last-child { margin-top: 8px; }
.dshsb-trash-content > p, .dshsb-trash-content > :last-child > p:first-child { margin-top: 0; }
.dshsb-trash-content > p { color: var(--dsw-alias-label-secondary); font-size: 13px; }
.dshsb-trash-content { min-width: 0; min-height: 0; flex: 1 1 auto; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; }
.dshsb-trash-content .dshsb-delete-scope { margin: 8px 0 0; font-size: 14px; line-height: 1.5; }
.dshsb-trash-box { margin: 0; border: 1px solid var(--dsw-alias-border-l1); border-radius: 13px; overflow: hidden; }
.dshsb-trash-box .dshsb-delete-scope-option { padding: 13px 14px; align-items: center; gap: 12px; overflow-wrap: anywhere; }
.dshsb-trash-box .dshsb-delete-scope-option + .dshsb-delete-scope-option { border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-trash-box label:hover { background: var(--dsw-alias-bg-layer-1); }
.dshsb-trash-box label:has(:checked) { background: color-mix(in srgb, var(--dsw-alias-link) 8%, transparent); }
.dshsb-trash-box .dshsb-delete-scope-option > span:nth-child(2) { flex: 1; }
.dshsb-trash-box .dshsb-delete-scope-option > input { margin: 0; accent-color: var(--dsw-alias-link); }
.dshsb-trash-box .dshsb-trash-record { cursor: default; }
.dshsb-trash-icon { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 10px; flex: none; color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, currentColor 9%, transparent); }
.dshsb-trash-icon[data-kind="attachments"] { color: var(--dsw-alias-link); }
.dshsb-trash-icon[data-kind="generated"] { color: var(--dshsb-generated, #7042c4); }
.dshsb-trash-badge { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; font-weight: 500; padding: 3px 8px; border-radius: 7px; color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, currentColor 8%, transparent); }
.dshsb-trash-badge[data-soon="true"] { color: var(--dshsb-soon, #945000); }
.dshsb-trash-bar { display: flex; flex-wrap: wrap; gap: 4px 12px; justify-content: space-between; align-items: center; color: var(--dsw-alias-label-secondary); font-size: 12px; margin: 4px 0; }
.dshsb-trash-bar .dshsb-files-toggle { width: auto; gap: 6px; font-size: 13px; }
.dshsb-trash-retry { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 4px 0; padding: 12px; border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); font-size: 13px; }
.dshsb-trash-retry > span { flex: 1 1 200px; overflow-wrap: anywhere; }
.dshsb-trash-retry small { display: block; margin-top: 3px; font-size: 12px; }
.dshsb-trash-ack { display: flex; align-items: center; gap: 8px; cursor: pointer; font-weight: 500; padding: 6px 0; }
.dshsb-trash-ack input { flex: none; width: 17px; height: 17px; margin: 0; accent-color: var(--dsw-alias-link); }
.dshsb-trash-issues { flex: 1 1 100%; min-width: 0; overflow-wrap: anywhere; }
.dshsb-trash-issue { padding: 6px 0; border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-trash-issue .dshsb-trash-path { margin: 0; }
.dshsb-trash-issue .dshsb-trash-path-actions { margin: 0; }
.dshsb-trash-issue label { display: inline-flex; align-items: center; min-width: 0; gap: 8px; }
.dshsb-trash-issue .dshsb-trash-path-actions > span { order: 1; margin-inline-start: auto; font-size: 12px; }
.dshsb-trash-issue .dshsb-trash-reason { flex-basis: 100%; order: 2; margin: 0; }
.dshsb-trash-issue input, .dshsb-trash-file input { flex: none; width: 16px; height: 16px; accent-color: var(--dsw-alias-link); margin: 0; cursor: pointer; }
.dshsb-trash-file { display: flex; gap: 8px; align-items: baseline; }
.dshsb-trash-file details { flex: 1; min-width: 0; }
.dshsb-trash-bar > strong { margin-inline-end: auto; }
.dshsb-trash-issues code { font-size: 11px; }
.dshsb-trash-retry[data-kept=true] { background: color-mix(in srgb, var(--dsw-alias-link) 7%, transparent); }
.dshsb-trash-retry .dshsb-trash-keep { width: auto; padding: 7px 12px; min-height: 34px; border-radius: 8px; color: var(--dsw-alias-link); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); font-size: 13px; font-weight: 500; }
.dshsb-trash-retry .dshsb-trash-keep:hover { border-color: currentColor; }
.dshsb-trash-columns { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 12px; padding: 0 0 8px; }
.dshsb-trash-side { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); border-radius: 12px; padding: 14px; overflow-wrap: anywhere; }
.dshsb-trash-side:first-child { background: color-mix(in srgb, var(--dsw-alias-link) 7%, transparent); }
.dshsb-trash-side h4 { font-size: 14px; margin: 0; font-weight: 600; }
.dshsb-trash-side:first-child h4, .dshsb-trash-bar .dshsb-files-toggle { color: color-mix(in srgb, var(--dsw-alias-link) 80%, var(--dsw-alias-label-primary)); }
.dshsb-trash-side p { font-size: 12px; margin: 10px 0 4px; color: var(--dsw-alias-label-secondary); }
.dshsb-trash-side details { font-size: 13px; }
.dshsb-trash-side summary { cursor: pointer; padding: 7px 0; }
.dshsb-trash-side summary > span { float: inline-end; margin-inline-start: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshsb-trash-side code { font-size: 11px; margin-bottom: 6px; padding: 6px 8px; border-radius: 6px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent); }
.dshsb-trash-path { min-width: 0; margin: 4px 0 10px; }
.dshsb-trash-path-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; }
.dshsb-trash-path-actions .dshsb-file-button { min-height: 32px; padding: 4px 8px; }
.dshsb-trash-path .dshsb-files-note, .dshsb-trash-path .dshsb-error { margin: 4px 0 0; }
@media (pointer: coarse) { .dshsb-trash-path-actions .dshsb-file-button { min-height: 44px; } }
.dshsb-trash-link { background: none; border: 0; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; min-height: 40px; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; padding: 0; margin-inline-end: auto; }
.dshsb-trash-link:hover { color: var(--dsw-alias-link); }
.dshsb-trash-entry.dshsb-item { padding: 14px; border-radius: 12px; gap: 12px; overflow-wrap: anywhere; }
.dshsb-trash-entry .dshsb-itemMain { gap: 5px; }
.dshsb-trash-tabs { display: flex; gap: 4px; flex-wrap: wrap; margin: 0 0 8px; }
.dshsb-trash-tabs button { border: 0; background: transparent; border-radius: 8px; color: var(--dsw-alias-label-secondary); font: inherit; padding: 6px 12px; cursor: pointer; }
.dshsb-trash-tabs button[aria-pressed="true"] { color: var(--dsw-alias-link); background: color-mix(in srgb, currentColor 10%, transparent); }
.dshsb-interrupted-group { list-style: none; padding: 10px 0 2px; display: flex; flex-wrap: wrap; align-items: center; gap: 5px 10px; overflow-wrap: anywhere; }
.dshsb-trash-entry .dshsb-trash-path { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
.dshsb-trash-entry .dshsb-trash-path-actions { margin: 0; }
.dshsb-trash-entry .dshsb-trash-path summary { cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshsb-trash-entry .dshsb-impact-path { max-height: 5em; overflow: auto; }
.dshsb-trash-entry .dshsb-backup-check { align-self: flex-start; min-height: 32px; }
.dshsb-trash-tools { position: sticky; top: 41px; z-index: 1; background: var(--dsw-alias-bg-layer-2); border-bottom: 1px solid var(--dsw-alias-border-l1); margin-bottom: 8px; }
.dshsb-trash-tools .dshsb-itemActions { max-width: 100%; margin-inline-start: auto; }
.dshsb-trash-tools [role="alert"] { flex: 1 1 100%; font-size: 13px; line-height: 1.5; margin: 4px 0; }
.dshsb-trash-tools .dshsb-danger { color: var(--dsw-alias-state-error-primary); }
@media (max-height: 500px) { .dshsb-trash-tools { position: static; } }
.dshsb-trash-entry .dshsb-itemMain > * { margin: 0; }
.dshsb-trash-entry ul { color: var(--dsw-alias-label-primary); margin: 0; padding: 0; list-style: none; font-size: 14px; font-weight: 600; }
.dshsb-trash-entry .dshsb-itemActions { gap: 10px; align-items: center; }
.dshsb-trash-entry .dshsb-itemActions .dshsb-danger:not([data-confirming="true"]) { order: -1; margin-inline-end: auto; }
.dshsb-trash-group { width: 100%; box-sizing: border-box; border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-link) 6%, transparent); padding: 10px 12px; font-size: 13px; overflow-wrap: anywhere; }
.dshsb-trash-group summary { cursor: pointer; line-height: 1.6; }
.dshsb-trash-group summary span { color: var(--dsw-alias-label-secondary); margin-left: 8px; }
.dshsb-trash-group > div { padding-top: 8px; margin-top: 8px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-trash-group > div strong { margin: 0 6px; }
.dshsb-trash-group > div small { display: block; color: var(--dsw-alias-label-secondary); }
.dshsb-trash-retry > .dshsb-trash-conflict { width: 100%; min-width: 0; box-sizing: border-box; margin: 0; }
.dshsb-trash-conflict { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 12px; margin: 10px 0; overflow-wrap: anywhere; }
.dshsb-trash-conflict > div { display: flex; gap: 8px; align-items: baseline; border-top: 1px solid var(--dsw-alias-border-l1); margin-top: 8px; }
.dshsb-trash-conflict > div > :last-child { min-width: 0; }
.dshsb-trash-conflict > .dshsb-trash-badge { margin-right: 6px; }
.dshsb-trash-conflict code { margin: 8px 0; font-size: 12px; }
.dshsb-trash-conflict summary { cursor: pointer; margin: 8px 0; font-size: 14px; }
.dshsb-trash-conflict .dshsb-itemMeta { display: block; margin-top: 6px; }
@media (max-width: 540px) { .dshsb-trash-columns { grid-template-columns: minmax(0,1fr); } .dshsb-trash-box .dshsb-delete-scope-option { padding: 11px 10px; gap: 8px; } .dshsb-trash-bar { margin-top: 10px; } }
@media (pointer: coarse) { .dshsb-trash-side summary, .dshsb-trash-link { min-height: 44px; box-sizing: border-box; } }
.dshsb-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.dshsb-operation-pagination { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
.dshsb-operation-pagination > p { flex: 1 1 100%; margin: 0; overflow-wrap: anywhere; }
.dshsb-backups { max-height: 56vh; overflow: auto; }
.dshsb-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px; border: 1px solid rgba(127,127,127,.28); border-radius: 8px; }
.dshsb-backup-row { flex-wrap: wrap; }
.dshsb-backup-row > .dshsb-itemMain { flex: 1 1 220px; }
.dshsb-backup-row > .dshsb-itemActions { margin-inline-start: auto; align-items: center; }
.dshsb-backup-check { display: grid; place-items: center; flex: none; width: 32px; min-height: 44px; cursor: pointer; }
.dshsb-backup-check input, .dshsb-backup-select-all input { width: 18px; height: 18px; margin: 0; accent-color: var(--dsw-alias-accent-primary); }
.dshsb-backup-check input:focus-visible, .dshsb-backup-select-all input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 3px; }
.dshsb-backup-row[data-selected="true"] { background: color-mix(in srgb, var(--dsw-alias-link) 7%, transparent); }
.dshsb-backup-selection { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; padding: 4px 0; }
.dshsb-backup-select-all { display: inline-flex; align-items: center; gap: 8px; padding-inline-start: 7px; min-height: 36px; cursor: pointer; font-size: 12px; }
.dshsb-backup-selected-count { flex: 1 1 auto; margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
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
.dshsb-files-toggle { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; min-height: 44px; padding: 8px 0; border: 0; border-radius: 4px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; text-align: start; cursor: pointer; overflow-wrap: anywhere; }
.dshsb-files-toggle > span[aria-hidden="true"] { flex: none; }
.dshsb-files-toggle-label { flex: none; }
.dshsb-files-toggle-side { display: inline-flex; align-items: center; justify-content: flex-end; gap: 8px; flex: 0 1 auto; min-width: 0; }
.dshsb-files-summary { min-width: 0; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; text-align: end; }
.dshsb-files-toggle:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshsb-files-toggle:disabled { cursor: default; opacity: .5; }
.dshsb-associated-files { margin-top: 16px; border-top: 1px solid var(--dsw-alias-border-l1); min-width: 0; }
.dshsb-backup-inline-files .dshsb-backup-files { margin: 0 0 4px; padding-top: 0; border-top: 0; }
.dshsb-backup-files { margin: 12px 0; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-backup-files-title { margin: 0 0 6px; font-size: 12px; font-weight: 600; }
.dshsb-backup-file-list { display: flex; flex-direction: column; gap: 4px; max-height: 240px; overflow: auto; margin: 6px 0; padding: 0; list-style: none; }
.dshsb-backup-file-list:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshsb-backup-file { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; }
.dshsb-backup-file[data-cleanup="attempt"] { border-inline-start: 3px solid var(--dsw-alias-brand-primary); }
.dshsb-backup-file-name { flex: 1 1 180px; min-width: 0; overflow-wrap: anywhere; font-size: 12px; }
.dshsb-backup-file-status { flex: none; max-width: 45%; font-size: 11px; color: var(--dsw-alias-label-secondary); text-align: end; overflow-wrap: anywhere; }
.dshsb-backup-file-status[data-cleanup="attempt"] { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.dshsb-backup-file-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 4px; max-width: 100%; margin-inline-start: auto; }
.dshsb-backup-file-actions > .dshsb-backup-files-note { margin: 0; }
.dshsb-backup-file-actions > .dshsb-error { flex: 1 1 100%; margin: 0; overflow-wrap: anywhere; }
.dshsb-backup-file-paths { flex: 1 1 100%; min-width: 0; }
.dshsb-backup-file-path, .dshsb-backup-location { margin: 3px 0; font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dshsb-backup-file-path code, .dshsb-backup-location code { user-select: text; }
.dshsb-backup-files-note { margin: 6px 0; font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.dshsb-backup-files-category { margin: 8px 0 4px; font-size: 12px; font-weight: 600; }
.dshsb-itemMain { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dshsb-itemTitle { font-size: 12px; overflow-wrap: anywhere; }
.dshsb-itemMeta, .dshsb-itemWarn { font-size: 11px; opacity: .7; }
.dshsb-itemWarn { color: var(--dsw-alias-state-error-primary); opacity: 1; }
.dshsb-verification-details { margin-top: 4px; }
.dshsb-verification-details > summary { min-height: 44px; padding: 8px 0; box-sizing: border-box; cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dshsb-verification-details > summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshsb-verification-details { border-top: 1px solid var(--dsw-alias-border-l1); }
.dshsb-verification-details > p { overflow-wrap: anywhere; }
.dshsb-visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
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
.dshsb-impact-files { margin: 0; padding-left: 20px; }
.dshsb-impact-files > li { margin: 0 0 12px; }
.dshsb-impact-path { display: block; white-space: normal; overflow-wrap: anywhere; user-select: text; }
.dshsb-cleanup-setting { display: flex; align-items: flex-start; gap: 10px; padding: 16px 0; cursor: pointer; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dshsb-cleanup-setting input { flex: none; width: 18px; height: 18px; margin-top: 2px; accent-color: var(--dsw-alias-accent-primary); }
.dshsb-cleanup-setting > span { min-width: 0; line-height: 1.5; }
.dshsb-cleanup-setting small { display: block; margin-top: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshsb-cleanup-errors { margin: 4px 0 0; padding-left: 18px; overflow-wrap: anywhere; }
.dshsb-cleanup-dialog[role="dialog"] { gap: 10px; padding-bottom: 14px; width: min(780px, calc(100vw - 32px)); max-width: 100%; box-sizing: border-box; max-height: calc(100vh - 48px); max-height: calc(100dvh - 48px); overflow: hidden; }
.dshsb-cleanup-dialog > :last-child { flex-shrink: 0; }
.dshsb-cleanup { flex: 1 1 auto; min-width: 0; min-height: 0; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; scrollbar-gutter: stable; }
.dshsb-cleanup-views { position: sticky; top: 0; z-index: 2; display: flex; gap: 22px; background: var(--dsw-alias-bg-layer-2); margin-bottom: 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dshsb-cleanup-view { min-width: min-content; padding: 8px 2px 10px; font: inherit; font-size: 14px; line-height: 20px; font-weight: 500; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dshsb-cleanup-view[aria-pressed="true"] { border-color: var(--dsw-alias-link); color: var(--dsw-alias-label-primary); font-weight: 600; }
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
.dshsb-file-group + .dshsb-file-group { margin-top: 20px; }
.dshsb-file-group-title { margin: 12px 0 8px; font-size: 13px; font-weight: 600; }
.dshsb-file-records { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 16px; }
.dshsb-file-record { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 16px; min-width: 0; }
.dshsb-file-record h5 { margin: 0; font-size: 14px; font-weight: 500; overflow-wrap: anywhere; }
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
.dshsb-cleanup { scroll-padding-top: 54px; }
.dshsb-cleanup-dialog:has(.dshsb-cleanup-views) { height: min(760px, calc(100dvh - 48px)); }
.dshsb-cleanup:has(.dshsb-cleanup-views) > :last-child { flex: 1 0 auto; }
.dshsb-record-tools { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.dshsb-search { min-width: 0; flex: 1 1 180px; padding: 8px 12px; font: inherit; font-size: 13px; color: inherit; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent); }
.dshsb-filter, .dshsb-record-tools .dshsb-files-toggle { display: inline-flex; width: auto; gap: 6px; align-items: center; border: 0; background: transparent; font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary); border-radius: 8px; min-height: 34px; padding: 6px 10px; cursor: pointer; }
.dshsb-filter[aria-pressed=true], .dshsb-record-tools .dshsb-files-toggle[aria-expanded=true] { background: color-mix(in srgb, var(--dsw-alias-link) 10%, transparent); color: var(--dsw-alias-link); }
.dshsb-record-tools button:hover:not(:disabled), .dshsb-cleanup-view:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dshsb-search:focus-visible, .dshsb-filter:focus-visible { outline: 2px solid var(--dsw-alias-link); outline-offset: 1px; }
.dshsb-cleanup-panel .dshsb-empty { padding: 24px 8px; text-align: center; }
.dshsb-records { gap: 0; }
.dshsb-records > .dshsb-item { border: 0; border-radius: 0; border-top: 1px solid var(--dsw-alias-border-l1); padding: 11px 0; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dshsb-records .dshsb-itemTitle { font-size: 14px; font-weight: 550; line-height: 1.5; }
.dshsb-records .dshsb-itemTitle[data-folded=true], .dshsb-operation-details:not([open]) .dshsb-itemTitle { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.dshsb-records .dshsb-itemMeta { font-size: 12px; line-height: 1.6; opacity: 1; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dshsb-records .dshsb-itemWarn { font-size: 12px; margin: 2px 0; }
.dshsb-record-meta { display: flex; align-items: center; gap: 0 12px; flex-wrap: wrap; }
.dshsb-record-meta .dshsb-files-toggle { width: auto; max-width: 100%; min-height: 24px; padding: 0; gap: 0; }
.dshsb-record-meta .dshsb-files-toggle-side { color: var(--dsw-alias-link); gap: 6px; }
.dshsb-record-meta .dshsb-files-summary { text-align: start; color: color-mix(in srgb, var(--dsw-alias-link) 78%, var(--dsw-alias-label-primary)); }
.dshsb-record-meta .dshsb-files-toggle:hover .dshsb-files-summary { text-decoration: underline; }
.dshsb-record-meta .dshsb-files-toggle-side > [aria-hidden], .dshsb-operation-details summary::after { content: ''; display: inline-block; width: 7px; height: 7px; font-size: 0; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: translateY(-2px) rotate(45deg); flex: none; margin-inline-end: 3px; }
.dshsb-record-meta [aria-expanded=true] .dshsb-files-toggle-side > [aria-hidden], .dshsb-operation-details[open] summary::after { transform: translateY(2px) rotate(225deg); }
.dshsb-backup-row > .dshsb-itemActions .dshsb-danger:not(:hover):not(:disabled) { color: var(--dsw-alias-label-secondary); }
.dshsb-backup-row > .dshsb-itemActions .dshsb-danger:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary); }
.dshsb-backup-inline-files { flex: 1 1 100%; min-width: 0; background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent); border: none; border-radius: 10px; padding: 10px 14px; }
.dshsb-backup-inline-files .dshsb-backup-location { font-size: 12px; user-select: text; }
.dshsb-operation-details summary { min-height: 44px; cursor: pointer; display: flex; align-items: center; gap: 14px; list-style: none; }
.dshsb-operation-details summary::-webkit-details-marker { display: none; }
.dshsb-operation-details summary > .dshsb-itemMain { flex: 1; }
.dshsb-operation-details summary::after { color: var(--dsw-alias-label-secondary); margin-inline-end: 8px; }
.dshsb-operation-details[open] summary { margin-bottom: 8px; }
.dshsb-operation-details > .dshsb-itemMeta { display: block; }
.dshsb-operation-details > code { font-size: 12px; }
.dshsb-outcome { font-size: 12px; font-weight: 500; color: var(--dshsb-soon, #945000); background: color-mix(in srgb, currentColor 9%, transparent); padding: 3px 9px; border-radius: 8px; }
.dshsb-outcome[data-status=completed] { color: var(--dshsb-done, #14734c); }
body[data-ds-dark-theme] { --dshsb-done: #78d6af; }
.dshsb-outcome[data-status=interrupted], .dshsb-outcome[data-status=failed] { color: var(--dsw-alias-state-error-primary); }
.dshsb-operations .dshsb-records { margin-top: 12px; }
@media (max-width: 560px) {
  .dshsb-cleanup > :last-child:has(.dshsb-cleanup-views) { padding-inline: 14px; }
  .dshsb-cleanup-views { gap: 4px; justify-content: space-between; }
  .dshsb-cleanup-view { font-size: 13px; }
  .dshsb-search { flex-basis: 100%; }
  .dshsb-record-tools { gap: 4px; justify-content: space-between; }
  .dshsb-backup-row > .dshsb-itemMain { flex-basis: calc(100% - 42px); }
  .dshsb-trash-entry > .dshsb-itemMain { flex-basis: calc(100% - 44px); }
  .dshsb-backup-row > .dshsb-itemActions { flex: 1 1 100%; padding-inline-start: 40px; }
  .dshsb-backup-row > .dshsb-itemActions .dshsb-danger { margin-inline-start: auto; }
  .dshsb-backup-row .dshsb-itemActions > *, .dshsb-backup-selection .dshsb-itemActions > * { min-height: 38px; }
  .dshsb-operation-details summary { gap: 8px; }
  .dshsb-record-tools button { max-width: 100%; height: auto; white-space: normal; }
  .dshsb-backup-row .dshsb-itemActions { max-width: 100%; }
  .dshsb-backup-row .dshsb-itemActions > * { white-space: normal; height: auto; max-width: 100%; }
}
@media (max-width: 360px) {
  .dshsb-cleanup-view { font-size: 12px; }
  .dshsb-backup-row > .dshsb-itemActions { padding-inline-start: 0; gap: 0; }
}
@media (pointer: coarse) { .dshsb-records button, .dshsb-record-tools button, .dshsb-record-meta .dshsb-files-toggle { min-height: 44px; } }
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

function sessionFileGroup(source) {
  return source === 'attachments' ? 'attachments'
    : ['generated', 'artifacts', 'delivered'].includes(source) ? 'generated' : 'other'
}

function cleanupGroupFingerprint(group) {
  return typeof group?.fingerprint === 'string' && group.fingerprint !== '' ? group.fingerprint : null
}

function visibleBackups(state) {
  const query = (state.backupQuery ?? '').trim().toLowerCase()
  const backups = state.backups ?? []
  return query ? backups.filter(backup => [backup.title, backup.sessionId].some(value => String(value ?? '').toLowerCase().includes(query))) : backups
}

function createStore() {
  let state = {
    selecting: false,
    ids: [],
    dialog: null,
    deleteReq: null,
    trashRetry: null,
    sessionDeleteBusy: false,
    sessionBackupBusy: false,
    removePending: null,
    removeScope: 'session',
    removeBusy: false,
    status: null,
    error: null,
    backups: null,
    backupView: 'backups',
    backupQuery: '',
    backupFilesExpanded: false,
    backupsLoading: false,
    backupContents: {},
    backupSelection: [],
    backupRemovalPending: null,
    backupBatchBusy: null,
    backupBatchResult: null,
    backupStatus: null,
    backupError: null,
    backupVerifications: {},
    verificationBusy: null,
    backupHealthScan: null,
    backupHealthLoading: false,
    backupHealthRevision: 0,
    operations: null,
    operationsNextCursor: null,
    operationsLoading: false,
    operationsError: null,
    operationsAppendError: null,
    operationsReadErrors: [],
    operationAssessments: {},
    operationErrors: {},
    operationBusy: null,
    operationFailureId: null,
    operationWarning: null,
    operationWarnings: [],
    restoreBusy: false,
    restoringPath: null,
    cleanupFileRevision: 0,
    cleanupDialogRevision: 0,
    cleanupLoadedFiles: {},
    cleanupFileDetails: {},
    cleanupSelection: [],
    cleanupRemovalPlan: null,
    cleanupRemovalBusy: false,
    cleanupRemovalOwner: null,
    cleanupRemovalError: null,
    cleanupRemovalResult: null,
  }
  const listeners = new Set()
  const set = (patch) => {
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }
  const toggleId = (id) => {
    if (backupManagerBusy(state)) return
    set({ ids: state.ids.includes(id) ? state.ids.filter((value) => value !== id) : [...state.ids, id] })
  }
  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => state,
    set,
    enterSelecting: () => { if (!backupManagerBusy(state)) set({ selecting: true }) },
    exitSelecting: () => {
      if (backupManagerBusy(state)) return
      set({ selecting: false, ids: [], dialog: null })
    },
    toggleId,
    toggleFromMenu: (id) => { if (!backupManagerBusy(state)) set({ selecting: true, ids: state.ids.includes(id) ? state.ids.filter((value) => value !== id) : [...state.ids, id] }) },
    clearSelection: () => { if (!backupManagerBusy(state)) set({ ids: [] }) },
    setBackupQuery: (backupQuery) => {
      if (backupManagerBusy(state) || state.removePending !== null || state.backupRemovalPending !== null) return
      // Changing a filter never leaves hidden targets in a destructive selection.
      const matches = new Set(visibleBackups({ ...state, backupQuery }).map(backup => backup.path))
      set({ backupQuery, backupSelection: state.backupSelection.filter(path => matches.has(path)) })
    },
    toggleBackup: (path) => {
      if (backupManagerBusy(state) || state.backupRemovalPending !== null || !visibleBackups(state).some(backup => backup.path === path)) return
      set({ backupSelection: state.backupSelection.includes(path) ? state.backupSelection.filter(value => value !== path) : [...state.backupSelection, path] })
    },
    toggleAllBackups: () => {
      if (backupManagerBusy(state) || state.backupRemovalPending !== null) return
      const paths = visibleBackups(state).map(backup => backup.path)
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
    removeIds: (ids) => set({ ids: state.ids.filter((id) => !ids.includes(id)) }),
    openDialog: (dialog) => {
      if (backupManagerBusy(state)) return
      set({
        dialog,
        ...(dialog === 'backups' ? { backupView: 'backups', backupQuery: '', backupFilesExpanded: false, backupStatus: null, backupError: null, backupSelection: [], backupBatchResult: null, operationFailureId: null, operationWarning: null, operationWarnings: [],
          backupHealthScan: null, backupHealthRevision: state.backupHealthRevision + 1 } : {}),
        removePending: null,
        backupRemovalPending: null,
        removeScope: 'session',
        cleanupDialogRevision: state.cleanupDialogRevision + 1,
        cleanupRemovalPlan: null,
      })
    },
    setBackupView: (view) => {
      if (state.dialog !== 'backups' || backupManagerBusy(state) || !['backups', 'operations', 'trash'].includes(view) || state.backupView === view) return
      set({ backupView: view, removePending: null, backupRemovalPending: null, removeScope: 'session',
        cleanupDialogRevision: state.cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalError: null })
    },
    setBackupFilesExpanded: (expanded) => {
      if (state.dialog !== 'backups' || state.backupView !== 'backups' || backupManagerBusy(state) || typeof expanded !== 'boolean' || state.backupFilesExpanded === expanded) return
      set({ backupFilesExpanded: expanded, cleanupDialogRevision: state.cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalError: null,
        ...(expanded ? { removePending: null, backupRemovalPending: null, removeScope: 'session' } : {}) })
    },
    closeDialog: () => {
      if (backupManagerBusy(state)) return
      set({ dialog: null, removePending: null, backupRemovalPending: null, removeScope: 'session', cleanupDialogRevision: state.cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalBusy: false, cleanupRemovalOwner: null })
    },
    /** Open a single-session confirm without any file-cleanup authorization. */
    openDeleteOne: (sessionId, displayTitle) => {
      if (backupManagerBusy(state)) return
      set({ dialog: 'deleteOne', deleteReq: { sessionId, displayTitle, activity: [] } })
    },
    /** Upgrade the open dialog to its stop-first variant (Host busy refusal). */
    setDeleteActivity: (activity) => set({ deleteReq: state.deleteReq === null ? null : { ...state.deleteReq, activity } }),
    closeDeleteOne: () => { if (!backupManagerBusy(state)) set({ dialog: null, deleteReq: null }) },
    setRemovePending: (path) => {
      if (backupManagerBusy(state)) return
      set({ removePending: path, backupRemovalPending: null, removeScope: 'session',
        ...(path !== null ? { backupFilesExpanded: false, cleanupDialogRevision: state.cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalError: null } : {}) })
    },
    setBackupRemovalPending: (backups) => {
      if (backupManagerBusy(state)) return
      set({ backupRemovalPending: Array.isArray(backups) ? [...backups] : null, removePending: null, removeScope: 'session',
        ...(Array.isArray(backups) ? { backupFilesExpanded: false, cleanupDialogRevision: state.cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalError: null } : {}) })
    },
    setRemoveScope: (deletionScope) => {
      if (backupManagerBusy(state) || (state.removePending === null && state.backupRemovalPending === null) || !DELETION_SCOPES.includes(deletionScope)) return
      set({ removeScope: deletionScope })
    },
    setStatus: (status) => set({ status }),
    dismissStatus: (status, warnings) => {
      if (state.status !== status || state.operationWarnings !== warnings) return
      set({ status: null, operationWarning: null, operationWarnings: [] })
    },
    fail: (error) => set({ error, status: error }),
    dismissError: () => set({ error: null, trashRetry: null, ...(state.status === state.error && { status: null }) }),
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
    retainedDetails: [...summary.retainedDetails, ...(Array.isArray(result?.retainedDetails) ? result.retainedDetails : [])],
  }), { removed: 0, bytes: 0, retained: 0, missing: 0, deferred: 0, restartRequired: 0, failed: [], retainedDetails: [] })
}

function artifactCleanupDetails(results) {
  const present = results.filter(result => result != null)
  if (present.length === 0) return []
  const summary = cleanupSummary(present)
  const protectedItems = summary.retainedDetails.filter(item => ['shared-reference', 'user-input-reference'].includes(item?.code)
    && typeof item.path === 'string' && typeof item.sessionId === 'string')
  const otherRetained = Math.max(0, summary.retained - protectedItems.length)
  return [
    ...(summary.removed > 0 ? [{ key: 'status.artifactsCleaned', params: { count: summary.removed, bytes: formatBytes(summary.bytes) } }] : []),
    ...(otherRetained > 0 ? [{ key: 'status.artifactsRetained', params: { count: otherRetained } }] : []),
    ...[['shared-reference', 'status.artifactsShared'], ['user-input-reference', 'status.artifactsInput']].flatMap(([code, key]) => {
      const items = protectedItems.filter(item => item.code === code)
      return items.length === 0 ? [] : [{ key, params: { count: items.length,
        message: [...new Set(items.map(item => `${item.path} (${item.sessionId})`))].join('; '),
      } }]
    }),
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
    ...previewCleanupDetails(present.map(result => result.previews)),
  ]
}

/** Preview files are physical copies, counted separately from uploaded objects. */
function previewCleanupDetails(results) {
  const present = results.filter(result => result != null)
  const summary = cleanupSummary(present)
  return [
    ...(summary.removed > 0 ? [{ key: 'status.previewsCleaned', params: { count: summary.removed, bytes: formatBytes(summary.bytes) } }] : []),
    ...(summary.retained > 0 ? [{ key: 'status.previewsRetained', params: { count: summary.retained } }] : []),
    ...(present.some(result => result.retained === null) ? [{ key: 'status.previewsUnknown', params: {} }] : []),
    ...(summary.failed.length > 0 ? [{ key: 'status.previewsFailed', params: {
      count: summary.failed.length,
      message: [...new Set(summary.failed.map(issue => [issue?.path, issue?.reason ?? issue?.code ?? issue?.id ?? 'Unknown error'].filter(Boolean).join(': ')))].join('; '),
    } }] : []),
  ]
}

// ---------------------------------------------------------------------------
// Batch actions
// ---------------------------------------------------------------------------

/** Summarize only backup outcomes confirmed by the delete response. */
function deletionFeedback() {
  const counts = { created: 0, updated: 0, reused: 0 }
  const warnings = []
  let stopWarning = false
  const add = (result) => {
    const { backup, warnings: messages } = result ?? {}
    if (typeof backup?.updated === 'boolean' && typeof backup.reused === 'boolean' && !(backup.updated && backup.reused)) {
      counts[backup.updated ? 'updated' : backup.reused ? 'reused' : 'created']++
    }
    for (const warning of Array.isArray(messages) ? messages : []) {
      const message = String(warning ?? '').trim()
      if (message === 'A stop provider failed, but the session was confirmed idle.') stopWarning = true
      else if (message) warnings.push(message)
    }
  }
  const details = (batch) => {
    const rows = []
    if (counts.created || counts.updated || counts.reused) {
      if (batch) rows.push({ key: 'status.batchDeleteBackups', params: { ...counts } })
      else rows.push({ key: counts.created ? 'status.backupBeforeDelete' : counts.updated ? 'status.backupUpdated' : 'status.backupOneReused' })
    }
    if (stopWarning) rows.push({ key: 'status.stopWarning' })
    if (warnings.length) rows.push({ key: 'status.deleteWarning', params: { message: warnings.join('; ') } })
    return rows
  }
  return { add, details }
}

/** Build the actions the injected components receive as props. */
function createActions() {
  const newOperationId = () => {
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
    return operationId
  }
  const mutate = async (action, body, onOperationId) => {
    const operationId = newOperationId()
    if (typeof onOperationId === 'function') onOperationId(operationId)
    const changesFiles = ['create', 'delete', 'restore', 'remove'].includes(action)
    store.set({ operationFailureId: null,
      ...(changesFiles ? { backupVerifications: {}, backupHealthScan: null, backupHealthRevision: store.getSnapshot().backupHealthRevision + 1,
        cleanupDialogRevision: store.getSnapshot().cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalError: null } : {}) })
    try {
      const payload = await call(action, { ...body, operationId })
      const warning = recordingWarningOf(payload, payload?.backup, payload?.restored, payload?.removed, payload?.deleted)
      if (warning) {
        const warnings = [...operationWarningsOf(store.getSnapshot()), { id: operationId, message: warning }]
        store.set({ operationWarning: warnings[0], operationWarnings: warnings })
      }
      return payload
    } catch (error) {
      // Keep Host error identity, codes, and activity details for the busy upgrade.
      try { error.operationId = operationId } catch {}
      store.set({ operationFailureId: operationId })
      throw error
    } finally {
      // Failed requests can also have partially changed files on the Host.
      if (changesFiles) store.set({ cleanupFileRevision: store.getSnapshot().cleanupFileRevision + 1 })
    }
  }
  /** The Host stops work, refreshes the existing backup, then deletes the log. */
  const deleteSessionRequest = async (sessionId, options = {}) => {
    const payload = await mutate('delete', {
      sessionId,
      ...(options?.stopActivity === true ? { stopActivity: true } : {}),
    })
    return payload?.deleted ?? { deleted: true }
  }
  const deletionProgress = (done, total) => store.set({ status: { key: 'status.deletingSessions', params: { done, total } } })
  const finishSessionDeletion = () => store.set({ sessionDeleteBusy: false,
    ...(store.getSnapshot().status?.key === 'status.deletingSessions' ? { status: null } : {}) })
  const deleteOne = async (sessionId, options = {}) => {
    if (backupManagerBusy(store.getSnapshot())) return null
    store.set({ sessionDeleteBusy: true, operationWarning: null, operationWarnings: [] })
    deletionProgress(0, 1)
    try { return await deleteSessionRequest(sessionId, options) }
    finally { finishSessionDeletion() }
  }

  const loadTrashGroup = sessionIds => call('trash-group', { sessionIds })
  const loadTrashFiles = sessionIds => call('trash-files', { sessionIds })
  const revealTrashFile = (sessionIds, path, target) => call('trash-file-reveal', { sessionIds, path, target })
  const moveSessionsToTrash = async (sessionIds, { attachments = false, generated = false, stopActivity = false, versions, keepChangedVersion, generatedIds, reviewVersion, missingReview, confirmation, group } = {}) => {
    if (sessionIds.length === 0 || backupManagerBusy(store.getSnapshot())) return null
    const deletionScope = attachments ? generated ? 'all' : 'attachments' : generated ? 'generated' : 'session'
    store.set({ sessionDeleteBusy: true, operationFailureId: null, operationWarning: null, operationWarnings: [] })
    deletionProgress(0, sessionIds.length)
    try {
      const preview = confirmation ?? await call('trash-delete-preview', { sessionIds, deletionScope,
        ...(group?.version && { groupVersion: group.version }),
        ...(group?.supportsSharedReview === true && deletionScope !== 'session' && { reviewShared: true }),
        ...(generatedIds && generated ? { generatedIds, reviewVersion } : {}),
        ...(missingReview && { acknowledgedMissingVersion: missingReview.version }),
        ...(keepChangedVersion && !generated ? { keepChangedVersion } : {}),
        ...(versions && deletionScope !== 'session' ? { versions } : {}), ...(stopActivity === true ? { stopActivity: true } : {}) })
      if (typeof preview?.token !== 'string' || !preview.token) throw new Error('The Host did not provide a session trash confirmation')
      const members = group?.sessionIds ?? [...sessionIds].sort()
      if (preview.groupVersion !== group?.version || ((group?.version || preview.sessionIds)
        && JSON.stringify(preview.sessionIds) !== JSON.stringify(members))) {
        throw Object.assign(new Error('Session group changed'), { code: 'session-backup/trash-list-changed' })
      }
      // An older Host ignores unknown fields and would move the entire category.
      if (generatedIds && (JSON.stringify(preview.generatedIds) !== JSON.stringify(generatedIds)
          || !Array.isArray(preview.confirmChanges))) throw Object.assign(new Error('Host cannot confirm the selected files'), { routeMissing: true })
      if (missingReview || preview.confirmMissing) {
        const expected = missingReview?.files.filter(row => row.history === 'unavailable')
        if (!expected?.length || preview.missingVersion !== missingReview.version || !Array.isArray(preview.confirmChanges)
            || !Array.isArray(preview.confirmMissing) || preview.confirmMissing.length !== expected.length
            || expected.some(({ sessionId, path, reason, category, name, bytes }, i) => {
              const row = preview.confirmMissing[i]
              return !row || row.path !== path || row.sessionId !== sessionId || row.reason !== reason
                || row.category !== category || (category === 'attachments' && (row.name !== name || row.bytes !== bytes))
            })) throw Object.assign(new Error('Missing file review changed'), { code: 'session-backup/trash-list-changed' })
      }
      const shared = preview.confirmShared
      if (shared !== undefined && (!shared || !/^[a-f0-9]{64}$/.test(shared.version) || !Array.isArray(preview.confirmChanges)
        || !Array.isArray(shared.conflicts) || !shared.conflicts.length || shared.conflicts.length !== shared.conflictCount
        || shared.conflicts.some(row => !row || typeof row.path !== 'string' || !row.path
          || typeof row.sessionId !== 'string' || !row.sessionId || members.includes(row.sessionId)
          || !(row.category === 'attachments' ? attachments : row.category === 'generated' && generated)))) {
        throw Object.assign(new Error('Shared file review changed'), { code: 'session-backup/trash-list-changed' })
      }
      if (!confirmation && (shared || missingReview || preview.confirmChanges?.length)) return { confirmation: preview }
      const result = await call('trash-delete', { token: preview.token,
        ...(group?.version && { confirmedGroupVersion: group.version }),
        ...(confirmation?.confirmShared && { confirmedSharedVersion: confirmation.confirmShared.version }),
        ...(confirmation && { confirmedChangedIds: confirmation.confirmChanges.map(row => row.id) }),
        ...(missingReview && { confirmedMissingVersion: preview.missingVersion }) })
      if (result?.deleted !== true) throw new Error('The Host did not confirm the move to session trash')
      store.set({ cleanupFileRevision: store.getSnapshot().cleanupFileRevision + 1 })
      store.removeIds(members)
      refreshList()
      for (const id of members) leaveIfCurrent(id)
      return result
    } finally { finishSessionDeletion() }
  }
  const loadSessionTrash = () => call('trash-list')
  const restoreSessionTrash = async id => {
    const result = await call('trash-restore', { id })
    if (result?.restored !== true) throw new Error('The Host did not confirm restoration')
    store.set({ cleanupFileRevision: store.getSnapshot().cleanupFileRevision + 1 })
    refreshList()
    return result
  }
  const revealInterrupted = (id, interruptedVersion) => call('trash-interrupted-reveal', { id, interruptedVersion })
  const purgeSessionTrash = async (id, interruptedVersion) => {
    const result = await call('trash-purge', { id, confirmed: true, ...(interruptedVersion && { interruptedVersion }) })
    if (result?.purged !== true) throw new Error('The Host did not confirm permanent removal')
    return result
  }

  const backupWarningDetails = (backup, sessionId) => (Array.isArray(backup?.warnings) ? backup.warnings : [])
    .map(warning => String(warning ?? '').trim()).filter(Boolean)
    .map(message => ({ key: 'status.backupWarning', params: { message: sessionId ? `${sessionId}: ${message}` : message } }))

  const backupProgress = (done, total) => store.set({ status: { key: 'status.backingUpSessions', params: { done, total } } })
  const finishSessionBackup = () => store.set({ sessionBackupBusy: false,
    ...(store.getSnapshot().status?.key === 'status.backingUpSessions' ? { status: null } : {}) })
  const backupOne = async (sessionId) => {
    if (backupManagerBusy(store.getSnapshot())) return
    store.set({ sessionBackupBusy: true, error: null, operationWarning: null, operationWarnings: [] })
    backupProgress(0, 1)
    try {
      const { backup } = await mutate('create', { sessionId })
      publishBackupStatus({
        key: backup?.reused === true ? 'status.backupOneReused'
          : backup?.updated === true ? 'status.backupUpdated' : 'status.backupCreated',
        params: { count: 1 },
        ...(backupWarningDetails(backup).length > 0 ? { details: backupWarningDetails(backup) } : {}),
      })
    } catch (error) {
      publishBackupError({ key: 'error.requestFailed', params: { message: messageOf(error) } })
    } finally { finishSessionBackup() }
  }

  const backupMany = async (sessionIds) => {
    if (sessionIds.length === 0 || backupManagerBusy(store.getSnapshot())) return
    store.set({ sessionBackupBusy: true, error: null, operationWarning: null, operationWarnings: [] })
    backupProgress(0, sessionIds.length)
    const details = []
    const counts = { created: 0, updated: 0, reused: 0 }
    let done = 0
    try {
      for (const sessionId of sessionIds) {
        const { backup } = await mutate('create', { sessionId })
        if (backup?.reused === true) counts.reused++
        else if (backup?.updated === true) counts.updated++
        else counts.created++
        details.push(...backupWarningDetails(backup, sessionId))
        backupProgress(++done, sessionIds.length)
      }
      const breakdown = counts.updated > 0 || (counts.created > 0 && counts.reused > 0)
      publishBackupStatus({
        key: breakdown ? 'status.backupBreakdown' : counts.created === 0 ? 'status.backupManyReused' : 'status.backupCreated',
        params: breakdown ? counts : { count: sessionIds.length },
        ...(details.length > 0 ? { details } : {}),
      })
    } catch (error) {
      const message = messageOf(error)
      publishBackupError({
        key: sessionIds.length > 1 ? 'status.backupStopped' : 'error.requestFailed',
        params: sessionIds.length > 1 ? { done, total: sessionIds.length, message } : { message },
        ...(details.length > 0 ? { details } : {}),
      })
    } finally { finishSessionBackup() }
  }

  /** Batch delete through this plugin's own route — never the kernel's
   * `session/deleteSession`, which upstream rc.2 does not have. Running
   * sessions are skipped, not stopped: batch deletes only sessions, and the
   * single-row flow owns the stop-first upgrade. */
  const deleteMany = async (sessionIds) => {
    if (sessionIds.length === 0 || backupManagerBusy(store.getSnapshot())) return
    store.set({ sessionDeleteBusy: true, operationWarning: null, operationWarnings: [] })
    deletionProgress(0, sessionIds.length)
    let deleted = 0
    let active = 0
    const feedback = deletionFeedback()
    try {
      for (const sessionId of sessionIds) {
        try {
          const result = await deleteSessionRequest(sessionId)
          feedback.add(result)
        } catch (error) {
          if (error?.cause?.code === 'workspace/session-active' || error?.code === 'workspace/session-active') {
            active += 1
            deletionProgress(deleted + active, sessionIds.length)
            continue
          }
          const details = [
            ...(deleted > 0 || active > 0
              ? [{ key: 'status.batchDeleteProgress', params: { deleted, active } }]
              : []),
            ...feedback.details(true),
          ]
          store.fail({
            key: 'error.deleteFailed',
            params: { message: messageOf(error) },
            ...(details.length > 0 ? { details } : {}),
          })
          return
        }
        refreshList()
        leaveIfCurrent(sessionId)
        deleted += 1
        store.removeIds([sessionId])
        deletionProgress(deleted + active, sessionIds.length)
      }
      const details = [
        ...(active > 0
          ? [{ key: 'status.batchDeleteProgress', params: { deleted, active } }]
          : []),
        ...feedback.details(true),
      ]
      if (active > 0) {
        store.setStatus({
          key: deleted > 0 ? 'status.deletedWithSkipped' : 'status.activeSkipped',
          params: { deleted, active, count: active },
          ...(details.length > 0 ? { details } : {}),
        })
      } else {
        store.setStatus({
          key: 'status.deleted',
          params: { count: deleted },
          ...(details.length > 0 ? { details } : {}),
        })
      }
    } finally { finishSessionDeletion() }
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
    const context = store.getSnapshot()
    const contextStillOpen = () => {
      const current = store.getSnapshot()
      return context.dialog !== 'backups' || (current.dialog === 'backups' && current.backupView === context.backupView
        && current.cleanupDialogRevision === context.cleanupDialogRevision)
    }
    // A library scan is a point-in-time result, including entries absent from
    // the backup list. Refreshing must retire that result without rescanning.
    store.set({ backupsLoading: true, backupHealthScan: null, backupHealthRevision: store.getSnapshot().backupHealthRevision + 1 })
    try {
      const payload = await call('list')
      if (revision !== backupsRevision) return null
      const backups = Array.isArray(payload?.backups) ? payload.backups : []
      const snapshot = store.getSnapshot()
      const byPath = new Map(backups.map(backup => [backup?.path, backup]))
      // An absent list entry cannot settle an unacknowledged removal. Preserve
      // only rows covered by the current unknown result, without reviving a
      // deselected row's selection or treating its stale contents as current.
      const unknownPaths = new Set(snapshot.backupBatchResult?.kind === 'remove'
        ? (snapshot.backupBatchResult.items ?? []).filter(item => item.outcomeUnknown === true).map(item => item.path) : [])
      const unconfirmed = (snapshot.backups ?? []).filter(backup => unknownPaths.has(backup.path) && !byPath.has(backup.path))
      const nextBackups = [...backups, ...unconfirmed]
      const visiblePaths = new Set(visibleBackups({ ...snapshot, backups: nextBackups }).map(backup => backup.path))
      const invalidated = new Set((snapshot.backups ?? []).filter(backup => !sameBackupVersion(backup, byPath.get(backup.path))).map(backup => backup.path))
      for (const path of backupContentsRevision.keys()) if (!byPath.has(path)) invalidated.add(path)
      for (const path of invalidated) {
        backupContentsRevision.set(path, (backupContentsRevision.get(path) ?? 0) + 1)
        backupContentsRequests.delete(path)
      }
      const confirmationChanged = (Array.isArray(snapshot.backupRemovalPending)
        && snapshot.backupRemovalPending.some(backup => !visiblePaths.has(backup.path) || !sameBackupVersion(backup, byPath.get(backup?.path))))
        || (snapshot.removePending !== null && (!visiblePaths.has(snapshot.removePending) || invalidated.has(snapshot.removePending)))
      const currentEntries = entries => Object.fromEntries(Object.entries(entries ?? {}).filter(([path]) => byPath.has(path) && !invalidated.has(path)))
      store.set({
        backups: nextBackups,
        backupsLoading: false,
        backupSelection: snapshot.backupSelection.filter(path => visiblePaths.has(path)),
        ...(confirmationChanged ? { removePending: null, backupRemovalPending: null, removeScope: 'session',
          backupStatus: { key: 'dialog.backups.selectionChanged' }, backupError: null } : {}),
        backupContents: currentEntries(snapshot.backupContents),
        backupVerifications: currentEntries(snapshot.backupVerifications),
      })
      return null
    } catch (error) {
      if (revision !== backupsRevision) return null
      store.set({ backupsLoading: false })
      if (!silent && contextStillOpen()) publishBackupError({ key: 'error.requestFailed', params: { message: messageOf(error) } })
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

  const restoreOne = async (backup) => {
    const state = store.getSnapshot()
    if (backupManagerBusy(state)) return
    backupsRevision += 1
    store.set({ restoreBusy: true, restoringPath: backup.path, removePending: null, backupRemovalPending: null, removeScope: 'session', backupsLoading: false, backupStatus: null, backupError: null, status: null, error: null, operationWarning: null, operationWarnings: [] })
    try {
      const payload = await mutate('restore', { path: backup.path })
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
        ...(restored.backupConsumed === false ? [{ key: 'status.restoreBackupRemoveFailed', params: {} }] : []),
        ...previewCleanupDetails([restored.previews]),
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

  const backupRemovalResult = (backup, removed, operationId, recordingWarning) => {
    const receipt = backupRemovalReceipt(backup, removed, null, operationId)
    const warnings = [...new Set((Array.isArray(removed?.warnings) ? removed.warnings : [])
      .map(warning => String(warning ?? '').trim()).filter(Boolean))]
    const skipped = removed?.cleanupSkipped
    const skippedKey = skipped?.code === 'session-exists' && ['persistence', 'memory', 'directory'].includes(skipped.source)
      ? `status.backupCleanupSkipped.${skipped.source}`
      : skipped?.code === 'retained-backup' ? 'status.backupCleanupSkipped.backup' : undefined
    const details = [
      ...(receipt.backupTrashed
        ? [{ key: 'status.backupTrashPath', params: { path: removed.trashPath } }] : []),
      ...artifactCleanupDetails([removed?.cleanup]),
      ...attachmentCleanupDetails([removed?.attachments]),
      ...previewCleanupDetails([removed?.previews]),
      ...(skippedKey === undefined ? [] : [{ key: skippedKey, params: {} }]),
      ...(warnings.length > 0 ? [{ key: 'status.backupCleanupWarning', params: { message: warnings.join('; ') } }] : []),
    ]
    const warning = recordingWarningOf({ recordingWarning }, removed)
    return { path: backup.path, title: backup.title ?? backup.path, success: true, operationId, warning, details, removed, backupTrashed: receipt.backupTrashed }
  }
  const backupRemovalFailure = (backup, error, removed, operationId, recordingWarning) => {
    const normalized = backupRemovalReceipt(backup, removed, error?.details, operationId)
    if (!normalized.valid) return { path: backup.path, title: backup.title ?? backup.path, operationId,
      success: null, outcomeUnknown: true, backupTrashed: false, error: messageOf(error), details: [] }
    const { removed: receipt, backupRetained: retained } = normalized
    const result = backupRemovalResult(backup, receipt, operationId, recordingWarning)
    const reasons = retained ? [...new Set([
      receipt.reason,
      receipt.cleanupSkipped?.reason,
      ...[receipt.cleanup, receipt.attachments].flatMap(category => (Array.isArray(category?.retainedDetails) ? category.retainedDetails : [])
        .map(item => [item?.path ?? item?.id, item?.reason ?? item?.code, item?.sessionId].filter(Boolean).join(': '))),
    ].filter(value => typeof value === 'string' && value.trim()))] : []
    return { ...result, success: false, error: messageOf(error),
      ...(retained ? { backupRetained: true, reason: receipt.reason || messageOf(error) } : {}),
      details: [...result.details,
        ...(retained ? [['cleanup', 'status.artifactsCleaned'], ['attachments', 'status.attachmentsCleaned']]
          .filter(([field]) => receipt[field]?.removed === 0)
          .map(([field, key]) => ({ key, params: { count: 0, bytes: formatBytes(receipt[field].bytes ?? 0) } })) : []),
        ...(reasons.length > 0 ? [{ key: 'status.backupRetainedReason', params: { message: reasons.join('; ') } }] : []),
      ] }
  }
  const removeBackupRequest = async (backup, deletionScope, confirmShared = false) => {
    let operationId = null
    const payload = await mutate('remove', { path: backup.path, deletionScope, ...(confirmShared === true ? { confirmShared: true } : {}) }, id => { operationId = id })
    const receipt = backupRemovalReceipt(backup, payload?.removed, null, operationId)
    if (!receipt.valid || !receipt.removed || receipt.backupRetained) {
      store.set({ operationFailureId: operationId })
      throw new Error('Invalid backup-removal response; check Operation history before retrying')
    }
    return backupRemovalResult(backup, payload?.removed, operationId, payload?.recordingWarning)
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
    if (Array.isArray(state.backups) && !sameBackupVersion(backup, state.backups.find(item => item.path === backup.path))) {
      store.set({ removePending: null, removeScope: 'session', backupStatus: { key: 'dialog.backups.selectionChanged' }, backupError: null })
      return
    }
    backupsRevision += 1
    store.set({ removeBusy: true, backupsLoading: false, backupStatus: null, backupError: null, status: null, error: null, operationWarning: null, operationWarnings: [] })
    let status = { key: 'status.backupRemoved', params: {} }
    let details = []
    try {
      await loadBackupContents(backup)
      const current = store.getSnapshot()
      if (Array.isArray(current.backups) && !sameBackupVersion(backup, current.backups.find(item => item.path === backup.path))) {
        store.set({ removePending: null, removeScope: 'session', backupStatus: { key: 'dialog.backups.selectionChanged' }, backupError: null })
        return
      }
      const options = backupFileOptions(current, [backup.path])
      const scope = backupDeletionScopeForFiles(normalizedDeletionScope(deletionScope), options)
      let result
      try {
        result = await removeBackupRequest(backup, scope)
      } catch (error) {
        const pending = [error?.details, error?.cause?.details].find(details => details?.sharedConfirmationRequired === true)
        if (!pending) throw error
        const shared = (Array.isArray(pending.sharedRetained) ? pending.sharedRetained : [])
          .map(item => item?.path || item?.id).filter(Boolean)
        const prompt = `${t('dialog.backups.sharedConfirmation')}\n${shared.join('\n')}`
        if (typeof globalThis.confirm !== 'function' || !globalThis.confirm(prompt)) throw error
        result = await removeBackupRequest(backup, scope, true)
      }
      status = { key: result.backupTrashed ? 'status.backupTrashed' : 'status.backupRemoved', params: {},
        ...(result.warning ? { warning: result.warning, operationId: result.operationId } : {}) }
      details = result.details
      forgetBackup(backup.path)
      store.set({ removePending: null, removeScope: 'session' })
      publishBackupStatus({ ...status, ...(details.length > 0 ? { details } : {}),
        ...(result.operationId ? { operationId: result.operationId } : {}) })
      const refreshError = await refreshBackups({ silent: true })
      if (refreshError) publishBackupStatus({ ...status, details: [...details, { key: 'status.backupRemoveRefreshFailed', params: { message: messageOf(refreshError) } }] })
    } catch (error) {
      const result = backupRemovalFailure(backup, error, undefined, error?.operationId)
      if (result.backupRetained === true) {
        publishBackupError({ key: 'error.backupRetained', params: { message: result.reason }, details: result.details })
      } else if (result.backupTrashed) {
        // Older Hosts may report a failure after the move already completed.
        forgetBackup(backup.path)
        store.set({ removePending: null, removeScope: 'session' })
        const details = [...result.details, { key: 'dialog.backups.batchResult.followUpFailed', params: { message: result.error } }]
        const status = { key: 'status.backupTrashed', params: {},
          ...(result.warning ? { warning: result.warning, operationId: result.operationId } : {}) }
        publishBackupStatus({ ...status, details })
        const refreshError = await refreshBackups({ silent: true })
        if (refreshError) publishBackupStatus({ ...status, details: [...details,
          { key: 'status.backupRemoveRefreshFailed', params: { message: messageOf(refreshError) } }] })
      } else {
        publishBackupError({ key: result.outcomeUnknown || typeof error?.status !== 'number' ? 'error.backupRemoveUnconfirmed' : 'error.requestFailed', params: { message: messageOf(error) } })
      }
    } finally {
      store.set({ removeBusy: false })
    }
  }

  let operationsRevision = 0
  const refreshOperations = async (append = false) => {
    const initial = store.getSnapshot()
    // An append never competes with another page request. Explicit refreshes
    // may supersede one and retire its late success or failure via revision.
    if ((append && initial.operationsLoading) || backupManagerBusy(initial)) return null
    const cursor = append ? initial.operationsNextCursor : null
    if (append && !cursor) return
    const revision = ++operationsRevision
    store.set({ operationsLoading: true, operationsError: null, operationsAppendError: null,
      ...(append ? {} : { operationsNextCursor: null }) })
    try {
      // The Host's default first-page limit is 100. Keep the bare route for
      // older Hosts, whose complete responses have no nextCursor field.
      let route = 'operations'
      if (append) {
        const query = new URLSearchParams({ limit: '100' })
        if (cursor) query.set('cursor', cursor)
        route = `operations?${query}`
      }
      const payload = await call(route)
      const nextCursor = payload?.nextCursor
      if (!Array.isArray(payload?.operations) || !Array.isArray(payload?.errors)
        || !payload.operations.every(record => record && typeof record === 'object' && !Array.isArray(record)
          && typeof record.operationId === 'string' && record.operationId.length > 0)
        || (nextCursor !== undefined && nextCursor !== null
          && (typeof nextCursor !== 'string' || nextCursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(nextCursor)
            || payload.operations.length === 0))
        || (append && nextCursor === cursor)) throw new Error('Invalid operation-history response')
      if (revision !== operationsRevision) return
      const current = store.getSnapshot()
      const records = append ? [...(current.operations ?? [])] : []
      const positions = new Map(records.map((record, index) => [record.operationId, index]))
      for (const record of payload.operations) {
        const index = positions.get(record.operationId)
        if (index === undefined) {
          positions.set(record.operationId, records.length)
          records.push(record)
        } else {
          // A page boundary can overlap. Keep the stable position but accept
          // the newest DTO so a changed operation is not rendered stale.
          records[index] = record
        }
      }
      // The Host reports unreadable records on every page, not only the one
      // whose range contains them. Repeated diagnostics should remain one row.
      const errors = [...new Map([
        ...(append ? current.operationsReadErrors ?? [] : []), ...payload.errors,
      ].map(issue => [JSON.stringify([issue?.id ?? issue?.operationId, issue?.code,
        issue?.reason ?? issue?.message ?? String(issue)]), issue])).values()]
      // A new read does not revalidate an earlier assessment, even when its DTO
      // is unchanged. Unreadable IDs also retire permissions on retained rows.
      const operationAssessments = append ? { ...current.operationAssessments } : {}
      const operationErrors = append ? { ...current.operationErrors } : {}
      for (const id of [...payload.operations.map(record => record.operationId),
        ...payload.errors.map(issue => issue?.id ?? issue?.operationId)]) {
        delete operationAssessments[id]
        delete operationErrors[id]
      }
      store.set({ operations: records, operationsReadErrors: errors, operationsNextCursor: nextCursor ?? null,
        operationAssessments, operationErrors,
        operationsLoading: false, operationsError: null, operationsAppendError: null })
    } catch (error) {
      if (revision !== operationsRevision) return
      store.set({ operationsLoading: false,
        ...(append ? { operationsAppendError: messageOf(error) } : { operationsError: messageOf(error) }) })
    }
  }
  const loadMoreOperations = () => refreshOperations(true)
  const assessOperation = async (operation, retry = false) => {
    const operationId = operation?.operationId
    const snapshot = store.getSnapshot()
    if (typeof operationId !== 'string' || !operationId || backupManagerBusy(snapshot) || snapshot.operationsLoading) return
    const assessed = snapshot.operationAssessments?.[operationId]
    if (retry && assessed?.canRetryCaches !== true && assessed?.canRetryAttachment !== true && assessed?.canRecoverBackup !== true) return
    operationsRevision += 1
    // Consume the old result before starting a new attempt. Only a successful
    // response can grant another retry; a failed check must not revive it.
    const operationAssessments = { ...snapshot.operationAssessments }
    delete operationAssessments[operationId]
    store.set({ operationBusy: { id: operationId, retry }, operationsLoading: false,
      operationAssessments,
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
    const isCurrent = () => {
      const backups = store.getSnapshot().backups
      return !Array.isArray(backups) || sameBackupVersion(backup, backups.find(item => item.path === path))
    }
    if (!isCurrent()) return null
    store.set({ verificationBusy: path, backupVerifications: { ...store.getSnapshot().backupVerifications,
      [path]: { loading: true, data: null, error: null } } })
    try {
      const payload = await call('verify', { path })
      const verification = payload?.verification
      if (verification?.path !== path || !['healthy', 'invalid', 'limited'].includes(verification.status)
        || typeof verification.verifiedAt !== 'string' || !Array.isArray(verification.errors)
        || !verification.checks || typeof verification.checks !== 'object') throw new Error('Invalid backup-verification response')
      if (!isCurrent()) return null
      store.set({ backupVerifications: { ...store.getSnapshot().backupVerifications,
        [path]: { loading: false, data: verification, error: null } } })
      return verification
    } catch (error) {
      if (!isCurrent()) return null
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
    const byPath = new Map(visibleBackups(snapshot).map(backup => [backup.path, backup]))
    return snapshot.backupSelection.map(path => byPath.get(path)).filter(backup => backup && typeof backup.path === 'string')
  }
  const prepareBackupRemoval = async () => {
    const initial = store.getSnapshot()
    if (backupManagerBusy(initial) || initial.dialog !== 'backups' || initial.backupView !== 'backups') return null
    const targets = selectedBackupSnapshot()
    if (targets.length === 0) return null
    const selected = targets.map(backup => backup.path)
    store.set({ backupBatchBusy: { kind: 'prepare', done: 0, total: targets.length }, backupBatchResult: null, backupError: null, removePending: null,
      backupRemovalPending: null, backupFilesExpanded: false, cleanupDialogRevision: initial.cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalError: null })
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
    store.set({ backupBatchBusy: null })
    if (current.dialog !== 'backups' || current.backupView !== 'backups') return null
    if (targets.some(backup => !sameBackupVersion(backup, live.get(backup.path)))) {
      store.set({ backupRemovalPending: null, removeScope: 'session', backupStatus: { key: 'dialog.backups.selectionChanged' }, backupError: null })
      return null
    }
    if (!stillSelected) return null
    if (failures.length > 0) {
      store.set({ backupBatchResult: { kind: 'prepare', total: targets.length, succeeded: targets.length - failures.length, failed: failures.length, items: failures } })
      return null
    }
    store.set({ backupRemovalPending: targets, removePending: null, removeScope: 'session', backupBatchResult: null })
    return targets
  }
  const removeSelectedBackups = async () => {
    const initial = store.getSnapshot()
    const pending = Array.isArray(initial.backupRemovalPending) ? [...initial.backupRemovalPending] : []
    if (backupManagerBusy(initial) || initial.dialog !== 'backups' || initial.backupView !== 'backups' || pending.length === 0) return null
    const currentByPath = new Map(visibleBackups(initial).map(backup => [backup.path, backup]))
    if (pending.some(backup => !sameBackupVersion(backup, currentByPath.get(backup?.path)))) {
      store.set({ backupRemovalPending: null, removeScope: 'session', backupStatus: { key: 'dialog.backups.selectionChanged' }, backupError: null })
      return null
    }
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
    store.set({ backupBatchBusy: { kind: 'remove', done: 0, total: targets.length }, backupsLoading: false, backupRemovalPending: null, backupStatus: null, backupError: null, backupBatchResult: null,
      backupHealthScan: null, backupHealthRevision: initial.backupHealthRevision + 1,
      cleanupDialogRevision: initial.cleanupDialogRevision + 1, cleanupRemovalPlan: null, cleanupRemovalError: null })
    let items
    let requests = []
    try {
      requests = targets.map((backup, index) => ({ path: backup.path, deletionScope: scopes[index], operationId: newOperationId() }))
      store.set({ operationFailureId: null, operationWarning: null, operationWarnings: [], backupVerifications: {} })
      let payload = await call('remove-batch', { items: requests })
      const pendingShared = (Array.isArray(payload?.items) ? payload.items : [])
        .filter(item => item?.error?.details?.sharedConfirmationRequired === true)
      if (pendingShared.length > 0) {
        const shared = pendingShared.flatMap(item => item.error.details.sharedRetained ?? [])
          .map(item => item?.path || item?.id).filter(Boolean)
        if (typeof globalThis.confirm === 'function'
          && globalThis.confirm(`${t('dialog.backups.sharedConfirmation')}\n${[...new Set(shared)].join('\n')}`)) {
          payload = await call('remove-batch', { items: requests, confirmShared: true })
        }
      }
      if (!Array.isArray(payload?.items) || payload.items.length !== requests.length) throw new Error('Invalid batch-removal response; check operation history before retrying')
      const byPath = new Map(payload.items.map(item => [item?.path, item]))
      if (byPath.size !== requests.length || requests.some(request => {
        const item = byPath.get(request.path)
        return item?.operationId !== request.operationId || typeof item?.success !== 'boolean'
          || (!item.success && typeof item.error?.message !== 'string')
      })) throw new Error('Invalid batch-removal response; check operation history before retrying')
      items = targets.map((backup, index) => {
        const item = byPath.get(backup.path)
        const receipt = backupRemovalReceipt(backup, item.result, item.error?.details, requests[index].operationId)
        if (!receipt.valid || (item.success && (!item.result || receipt.backupRetained))) return {
          path: backup.path, title: backup.title ?? backup.path, success: null, outcomeUnknown: true,
          backupTrashed: false, error: 'Invalid batch-removal response; check operation history before retrying', operationId: requests[index].operationId,
        }
        const result = item.success
          ? backupRemovalResult(backup, receipt.removed, requests[index].operationId, item.recordingWarning)
          : backupRemovalFailure(backup, item.error, item.result, requests[index].operationId, item.recordingWarning)
        if (result.success === true || result.backupTrashed) forgetBackup(backup.path)
        return result
      })
    } catch (error) {
      items = targets.map((backup, index) => ({ path: backup.path, title: backup.title ?? backup.path, success: null, outcomeUnknown: true,
        error: messageOf(error), operationId: requests[index]?.operationId ?? null }))
    } finally {
      store.set({ cleanupFileRevision: store.getSnapshot().cleanupFileRevision + 1 })
    }
    store.set({ backupBatchBusy: { kind: 'remove', done: items.length, total: targets.length } })
    const succeeded = items.filter(item => item.success === true).length
    const failed = items.filter(item => item.success === false).length
    const unknown = items.filter(item => item.outcomeUnknown === true).length
    let result = { kind: 'remove', total: items.length, succeeded, failed, unknown, items }
    store.set({ removeScope: 'session', removePending: null, backupRemovalPending: null, backupBatchResult: result })
    // A retention receipt keeps the confirmed rows and choices until the user
    // explicitly refreshes or starts a newly confirmed operation.
    const refreshError = items.some(item => item.backupRetained === true) ? null : await refreshBackups({ silent: true })
    if (refreshError) result = { ...result, refreshError: messageOf(refreshError) }
    store.set({ backupBatchBusy: null, backupBatchResult: result })
    return result
  }
  const scanBackupLibrary = async () => {
    if (backupManagerBusy(store.getSnapshot())) return null
    const revision = store.getSnapshot().backupHealthRevision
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
      if (revision !== store.getSnapshot().backupHealthRevision) return null
      store.set({ backupHealthScan: health })
      return health
    } catch (error) {
      if (revision === store.getSnapshot().backupHealthRevision) store.set({ backupHealthScan: { error: messageOf(error) } })
      return null
    } finally {
      store.set({ backupHealthLoading: false })
    }
  }

  let cleanupRemovalRequest = 0
  const previewCleanupRemoval = async (scope = 'selected') => {
    const snapshot = store.getSnapshot()
    if (backupManagerBusy(snapshot) || !cleanupFileViewActive(snapshot)) return null
    const revision = snapshot.cleanupDialogRevision
    const owner = ++cleanupRemovalRequest
    const ownsLock = () => store.getSnapshot().cleanupRemovalOwner === owner
    const isCurrent = () => ownsLock() && cleanupFileViewActive(store.getSnapshot()) && store.getSnapshot().cleanupDialogRevision === revision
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
    store.set({ cleanupRemovalBusy: true, cleanupRemovalOwner: owner, cleanupRemovalError: null, cleanupRemovalResult: null })
    try {
      const payload = await call('cleanup-remove-preview', body)
      const plan = payload?.plan
      if (!isCurrent()) return null
      if (!plan || typeof plan.token !== 'string' || !plan.token || !Array.isArray(plan.files) || plan.files.length === 0
        || plan.count !== plan.files.length || plan.scope !== body.scope
        || !plan.files.every(cleanupFileSelectable)) throw new Error('Invalid cleanup removal preview')
      store.set({ cleanupRemovalPlan: plan, cleanupRemovalError: null })
      return plan
    } catch (error) {
      if (isCurrent()) store.set({ cleanupRemovalError: messageOf(error) })
      return null
    } finally {
      if (ownsLock()) store.set({ cleanupRemovalBusy: false, cleanupRemovalOwner: null })
    }
  }

  const confirmCleanupRemoval = async (acknowledged = false) => {
    const snapshot = store.getSnapshot()
    if (acknowledged !== true || !cleanupFileViewActive(snapshot) || backupManagerBusy(snapshot) || !snapshot.cleanupRemovalPlan?.token) return null
    const owner = ++cleanupRemovalRequest
    const ownsLock = () => store.getSnapshot().cleanupRemovalOwner === owner
    store.set({ cleanupRemovalBusy: true, cleanupRemovalOwner: owner, cleanupRemovalError: null })
    try {
      const payload = await call('cleanup-remove', { token: snapshot.cleanupRemovalPlan.token, confirmed: true })
      if (!ownsLock()) return null
      const result = payload?.result
      if (!result || !['removed', 'bytes', 'retained'].every(key => Number.isSafeInteger(result[key]) && result[key] >= 0)
        || !Array.isArray(result.failed)) throw new Error('Invalid cleanup removal result')
      store.set({
        cleanupRemovalPlan: null,
        cleanupRemovalResult: result,
        cleanupRemovalError: null,
        cleanupLoadedFiles: {},
        cleanupFileDetails: {},
        cleanupSelection: [],
        cleanupFileRevision: store.getSnapshot().cleanupFileRevision + 1,
      })
      return result
    } catch (error) {
      if (ownsLock()) store.set({ cleanupRemovalError: messageOf(error), cleanupRemovalPlan: null })
      return null
    } finally {
      if (ownsLock()) store.set({ cleanupRemovalBusy: false, cleanupRemovalOwner: null })
    }
  }

  const cancelCleanupRemoval = () => {
    if (store.getSnapshot().cleanupRemovalBusy) return
    store.set({ cleanupRemovalPlan: null, cleanupRemovalError: null })
  }

  const loadCleanupInventory = () => call('cleanup-inventory')
  const loadCleanupFiles = sessionId => call('cleanup-files', { sessionId })
  const cleanupFileAction = (reference, action) => call('cleanup-file-action', {
    ...reference, action,
  })
  const backupFileAction = (reference, action) => call('backup-file-action', {
    path: reference.path, itemId: reference.itemId, itemToken: reference.itemToken, action,
  })
  return { deleteOne, backupOne, backupMany, deleteMany, moveSessionsToTrash, loadTrashGroup, loadTrashFiles, revealTrashFile, loadSessionTrash, restoreSessionTrash, purgeSessionTrash, revealInterrupted, refreshBackups, loadBackupContents, restoreOne, removeOne, prepareBackupRemoval, removeSelectedBackups, refreshOperations, loadMoreOperations, checkOperation, retryOperation, verifyBackup, scanBackupLibrary, previewCleanupRemoval, confirmCleanupRemoval, cancelCleanupRemoval, loadCleanupInventory, loadCleanupFiles, cleanupFileAction, backupFileAction }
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

// The host replaces the leading slot with status dots and omits it on
// archived rows. The action slot mounts on every saved row, even off hover.
function RowSelectCheckbox({ sessionId, displayTitle, t }) {
  const state = useStore()
  if (!state.selecting) return null
  return createElement(SessionSelection, {
    key: sessionId, sessionId, title: displayTitle, label: t('row.toggle'),
    checked: state.ids.includes(sessionId), disabled: backupManagerBusy(state) || !!state.dialog || !!state.error,
  })
}

function SessionSelection({ sessionId, title, label, checked, disabled }) {
  const anchor = useRef(null)
  const [row, setRow] = useState(null)
  useLayoutEffect(() => {
    const host = anchor.current?.closest('[role="treeitem"][data-row-key]')
    if (!host || host.dataset.rowKey !== 'session:' + sessionId) return
    setRow(host)
    // Intercept before the host's open/rename handlers, leaving the checkbox,
    // menu, other slot actions and modified clicks to their own handlers.
    const select = event => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      if (event.type === 'keydown') {
        if (event.target !== host || (event.key !== 'Enter' && event.key !== ' ')) return
      } else {
        if (event.button !== 0 || event.target.closest('[role="treeitem"]') !== host) return
        const action = event.target.closest('label,input,button,a,select,textarea,[role="button"],[contenteditable],[data-slot]')
        if (action && host.contains(action)) return
      }
      const current = store.getSnapshot()
      if (!current.selecting) return
      event.preventDefault()
      event.stopPropagation()
      if (event.type === 'dblclick' || event.repeat || event.detail > 1) return
      if (!current.dialog && !current.error && !backupManagerBusy(current)) store.toggleId(sessionId)
    }
    const events = ['click', 'dblclick', 'keydown']
    for (const type of events) host.addEventListener(type, select, true)
    return () => {
      for (const type of events) host.removeEventListener(type, select, true)
    }
  }, [sessionId])
  // Render outside the hover-only action strip without replacing status icons.
  return createElement(Fragment, null, createElement('span', { hidden: true, ref: anchor }),
    row && createPortal(createElement('label', {
      className: 'dshsb-row', title: label, onClick: event => event.stopPropagation(),
    }, createElement('input', {
      type: 'checkbox', className: 'dshsb-rowCheckbox', 'aria-label': title ? label + ' ' + title : label,
      checked, disabled, onChange: () => store.toggleId(sessionId),
    })), row))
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
      disabled: backupManagerBusy(state),
      separatorBefore: true,
      icon: createElement(IconCheckOutlineRegular, { size: 14 }),
      onSelect: () => store.toggleFromMenu(sessionId),
      children: selected ? t('menu.deselect') : t('menu.select'),
    }),
    createElement(MenuItemButton, {
      key: 'backup',
      disabled: backupManagerBusy(state),
      icon: createElement(IconArchiveOutlineRegular, { size: 14 }),
      onSelect: () => void actions.backupOne(sessionId),
      children: t('menu.backup'),
    }),
  )
}

/** `sidebar.footer.action`: the select-mode switch and the batch action bar. */
function FooterActions({ wide, t, actions }) {
  const state = useStore()
  const deleting = backupManagerBusy(state)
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
          disabled: deleting,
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
          disabled: deleting,
          icon: createElement(IconArchiveOutlineRegular, { size: 14 }),
          onClick: () => store.openDialog('backups'),
          children: t('footer.backups'),
        },
      ),
    )
  } else {
    children.push(createElement('span', { key: 'count', className: 'dshsb-count' }, t('footer.count', { count })))
    children.push(
      createElement(
        Button,
        {
          key: 'backup',
          size: 'sm',
          disabled: deleting || count === 0,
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
          disabled: deleting || count === 0,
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
          disabled: deleting || count === 0,
          onClick: () => store.clearSelection(),
          children: t('footer.clear'),
        },
      ),
    )
    children.push(
      createElement(
        Button,
        { key: 'exit', size: 'sm', disabled: deleting, onClick: () => store.exitSelecting(), children: t('footer.exit') },
      ),
    )
  }
  return createElement(
    'div',
    { className: 'dshsb-footer', 'data-wide': wide === true ? 'true' : undefined },
    createElement('div', { className: 'dshsb-bar' }, ...children),
  )
}

/** App-wide operation feedback. The session list and title never host it. */
function OperationNotice({ t }) {
  const state = useStore()
  const { status, operationWarnings } = state
  const warnings = operationWarningsOf(state)
  const visible = state.dialog === null && state.error === null && (status || warnings.length)
  const details = Array.isArray(status?.details) ? status.details : status?.details == null ? [] : [status.details]
  const progress = ['status.backingUpSessions', 'status.deletingSessions'].includes(status?.key)
  const dismiss = () => store.dismissStatus(status, operationWarnings)
  useEffect(() => {
    if (!visible || progress || details.length || warnings.length) return
    const timer = setTimeout(dismiss, 6000)
    return () => clearTimeout(timer)
  }, [visible, progress, status, operationWarnings, details.length, warnings.length])
  if (!visible) return null
  return createElement('div', { className: 'dshsb-notice' },
    createElement('div', { role: 'status', 'aria-atomic': true },
      status ? createElement('p', null, t(status.key, status.params ?? {})) : null,
      ...details.map((detail, index) => {
        const warning = ['status.attachmentsFailed', 'status.artifactsFailed', 'status.previewsFailed', 'status.backupCleanupWarning'].includes(detail?.key)
        return createElement('p', { key: 'detail-' + index, className: warning ? 'dshsb-error' : undefined },
          typeof detail === 'string' ? detail : t(detail.key, detail.params ?? {}))
      }),
      ...warnings.map(warning => createElement('p', { key: warning.id }, t('operations.recordingWarning', warning)))),
    progress ? null : createElement(Button, { size: 'sm', variant: 'outline', onClick: dismiss, children: t('dialog.close') }),
  )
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

/** Render a backup's manifest summary; unknown and partial lists stay explicit. */
function backupFileSummaryText(summary, t) {
  if (summary === null || typeof summary !== 'object' || typeof summary.state !== 'string') return ''
  if (summary.state === 'unknown') return t('backupFiles.countUnknown')
  if (summary.state === 'empty') return t('backupFiles.countSessionOnly')
  const files = Number.isSafeInteger(summary.files) && summary.files > 0 ? summary.files : 0
  const directories = Number.isSafeInteger(summary.directories) && summary.directories > 0 ? summary.directories : 0
  const skipped = Number.isSafeInteger(summary.skipped) && summary.skipped > 0 ? summary.skipped : 0
  if (summary.state === 'partial') {
    return files + directories > 0 ? t('backupFiles.countPartialKnown', { count: files + directories }) : t('backupFiles.countPartial')
  }
  let base = ''
  if (files > 0 && directories > 0) base = t('backupFiles.countFilesDirs', { files, directories })
  else if (files > 0) base = t('backupFiles.countFiles', { count: files })
  else if (directories > 0) base = t('backupFiles.countDirs', { count: directories })
  if (skipped > 0) return base ? t('backupFiles.countWithSkipped', { base, count: skipped }) : t('backupFiles.countNoFilesSkipped', { count: skipped })
  return base
}

/** Additional source cleanup needs a known, nonempty category in each backup. */
function backupDeletionScopeForFiles(value, options) {
  const included = kind => (value === kind || value === 'all') && options[kind].count > 0 && !options[kind].unknown
  return included('generated') ? included('attachments') ? 'all' : 'generated' : included('attachments') ? 'attachments' : 'session'
}

function DeleteScopeOptions({ value, onChange, t, disabled = false, name = 'deletionScope', localePrefix = 'backupDeleteScope', options = null }) {
  const kinds = ['attachments', 'generated'].filter(kind => !options || (options[kind].count > 0 && !options[kind].unknown))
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
      createElement('span', null, t(`${localePrefix}.${kind}Option`), options ? t('backupDeleteScope.count', { count: options[kind].count }) : null,
        createElement('small', null, t(`${localePrefix}.${kind}OptionDesc`))),
    )),
  )
}

/** A comparison reads live sources only on demand. A response belongs to one dialog and selection. */
function useTrashComparison(open, ids, actions) {
  const key = open && ids.length && ids.every(Boolean) ? JSON.stringify(ids) : null
  const [expandedKey, setExpandedKey] = useState(null)
  const expanded = key !== null && expandedKey === key
  const [inventory, setInventory] = useState(null)
  const [revision, setRevision] = useState(0)
  const [membership, setMembership] = useState(null)
  // Shared files need review even when the file comparison was never opened.
  const [reviewState, setReviewState] = useState(null)
  const groupState = membership?.key === key && membership.revision === revision ? membership : null
  useEffect(() => {
    setMembership(null)
    if (!key) return
    let active = true
    const roots = JSON.parse(key)
    void actions.loadTrashGroup(roots).then(group => {
      if (!Array.isArray(group?.children) || !Array.isArray(group.sessionIds)
        || (group.children.length ? !/^[a-f0-9]{64}$/.test(group.version) : group.version !== undefined)) throw new Error('Invalid session group')
      const seen = new Set(roots)
      const descendants = new Set()
      for (const child of group.children) {
        if (!child || !seen.has(child.parentSessionId) || !['subagent', 'side'].includes(child.origin)
          || typeof child.sessionId !== 'string' || !child.sessionId || child.sessionId === child.parentSessionId
          || descendants.has(child.sessionId)) throw new Error('Invalid child session')
        descendants.add(child.sessionId)
        seen.add(child.sessionId)
      }
      if (JSON.stringify([...seen].sort()) !== JSON.stringify(group.sessionIds)) throw new Error('Invalid session membership')
      if (active) setMembership({ key, revision, group })
    }).catch(error => {
      if (active) setMembership({ key, revision, error })
    })
    return () => { active = false }
  }, [key, revision])
  const showIncomplete = (reason, fromFileList = false) => {
    const error = reason?.cause ?? reason
    if (error?.code !== 'session-backup/trash-coverage') return false
    if ((error.details?.reviewChanges || error.details?.reloadInventory) && !fromFileList) {
      setInventory(null)
      setExpandedKey(key)
      setRevision(n => n + 1)
      return true
    }
    const rows = error.details?.files
    const issues = Array.isArray(rows) && rows.length ? rows : [{}]
    setInventory({ key, issues, count: error.details?.count ?? issues.length })
    setExpandedKey(key)
    return true
  }
  useEffect(() => { setExpandedKey(null); setInventory(null); setReviewState(null) }, [key])
  useEffect(() => {
    if (!key || !expanded || (inventory?.key === key && (inventory.files || inventory.issues))) return
    let active = true
    setInventory(null)
    void actions.loadTrashFiles(JSON.parse(key)).then(value => {
      if (!Array.isArray(value?.files) || (value.issues !== undefined && !Array.isArray(value.issues))
        || !['attachments', 'generated'].every(k => typeof value.versions?.[k] === 'string' && value.versions[k])
        || !value.files.every(file => ['attachments', 'generated'].includes(file?.category) && typeof file.name === 'string'
          && Array.isArray(file.paths) && file.paths.length && file.paths.every(path => typeof path === 'string'))) {
        throw new Error('Invalid session file list')
      }
      const members = value.sessionIds ?? ids
      if (!Array.isArray(members) || !ids.every(id => members.includes(id))) throw new Error('Invalid file list membership')
      const review = value.lossReview ?? value.review
      if (review && (!/^[a-f0-9]{64}$/.test(review.version) || !value.issues?.length
          || !Array.isArray(review.files) || review.files.length !== value.issues.length
          || Boolean(value.lossReview) !== review.files.some(row => row?.history === 'unavailable')
          || value.issues.some((issue, i) => {
            const row = review.files[i]
            if (!row || typeof row.path !== 'string' || issue.path !== row.path || issue.sessionId !== row.sessionId) return true
            if (issue.category === 'attachments' || row.category === 'attachments') {
              return issue.category !== 'attachments' || row.category !== 'attachments' || row.history !== 'unavailable'
                || issue.code !== 'unavailable' || row.reason !== 'missing-upload' || row.selectId !== undefined
                || !members.includes(row.sessionId) || row.name !== issue.name || (row.name !== undefined && typeof row.name !== 'string')
                || !Number.isSafeInteger(row.bytes) || row.bytes < 0
            }
            if (row.history === 'unavailable') return issue.code !== 'unavailable' || row.selectId !== undefined
              || !['edit-sequence', 'no-verified-copy'].includes(row.reason) || !members.includes(row.sessionId)
            return !Number.isSafeInteger(row.bytes) || row.bytes < 0
              || (row.history === undefined ? issue.code !== 'content' : !['missing', 'outside'].includes(row.history) || issue.code !== row.history)
          }))) throw new Error('Invalid changed file review')
      if (active) setInventory({ ...value, review, key, accepted: false })
    }).catch(error => {
      if (!active || showIncomplete(error, true)) return
      const errorKey = error?.routeMissing ? 'trash.hostOutdated'
        : error?.code === 'session/not-found' ? 'trash.sessionGone' : trashFilesystemMessage(error) ?? 'trash.filesError'
      setInventory({ key, error: { key: errorKey, message: messageOf(error) } })
    })
    return () => { active = false }
  }, [key, expanded, revision])
  const data = inventory?.key === key ? inventory : null
  const group = groupState?.group
  const mismatch = group && data?.files && (group.version !== data.groupVersion || (group.version && JSON.stringify(group.sessionIds) !== JSON.stringify(data.sessionIds)))
  return { expanded, data, pending: expanded && !data, showIncomplete,
    group, groupPending: open && !groupState, groupError: groupState?.error, groupMismatch: mismatch,
    reloadGroup: () => { setInventory(null); setRevision(n => n + 1) },
    reveal: (path, target) => actions.revealTrashFile(ids, path, target),
    confirmation: reviewState?.key === key && reviewState.revision === revision ? reviewState.value : null,
    setConfirmation: value => setReviewState(value ? { key, revision, value } : null),
    keepChangedVersion: data?.accepted ? data.review?.version : undefined,
    accept: accepted => setInventory(current => current === data ? { ...current, accepted } : current),
    toggle: () => setExpandedKey(expanded ? null : key),
    refresh: () => { setInventory(null); setExpandedKey(key); setRevision(n => n + 1) } }
}

function trashIcon(kind) {
  const paths = {
    records: 'M5 4h14q2 0 2 2v10q0 2-2 2H10l-6 3v-3q-1 0-1-2V6q0-2 2-2zM8 9h8m-8 4h5',
    attachments: 'M21 11 12 20A6 6 0 0 1 3.5 11.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8l8.3-8.3',
    generated: 'M10 4l2.2 6L18 12l-5.8 2L10 20l-2.2-6L2 12l5.8-2zM19 2v6m-3-3h6M19 16v5m-2.5-2.5h5',
  }
  return createElement('span', { className: 'dshsb-trash-icon', 'data-kind': kind, 'aria-hidden': true },
    createElement('svg', { width: 19, height: 19, viewBox: '0 0 24 24', stroke: 'currentColor', fill: 'none', strokeWidth: 1.7,
      strokeLinecap: 'round', strokeLinejoin: 'round' }, createElement('path', { d: paths[kind] })))
}

function trashImageLabel(path, t) {
  const parts = path?.split('/') ?? []
  const hash = parts.at(-1)
  if (parts.at(-3) !== 'objects' || !/^[a-f0-9]{64}$/.test(hash) || parts.at(-2) !== hash.slice(0, 2)) return null
  return t('trash.uploadImage', { id: hash.slice(0, 8) + '…' + hash.slice(-6) })
}

function TrashPathActions({ path, desktop, target, reveal, t, children, blockedTarget, compact = false }) {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const canReveal = Boolean(target && desktop?.available === true && reveal)
  const finder = desktop?.fileManager === 'finder'
  const act = async copy => {
    if (pending.current || (!copy && !canReveal)) return
    pending.current = true
    setBusy(true)
    setFeedback(null)
    try {
      if (copy) {
        await globalThis.navigator.clipboard.writeText(path)
        setFeedback({ key: 'cleanup.copied' })
      } else {
        const result = await reveal(path, target)
        if (result?.opened !== true) throw new Error(t('cleanup.openUnavailable'))
        setFeedback({ key: target === 'upload-folder' ? 'trash.openedUploadFolder' : target === 'parent' ? 'trash.openedParent' : 'cleanup.revealed' })
      }
    } catch (error) {
      setFeedback(copy ? { key: 'cleanup.copyFailed', error: true }
        : { key: 'cleanup.openError', error: true, params: { message: trashFailureMessage(error, t) } })
    } finally { pending.current = false; setBusy(false) }
  }
  return createElement('div', { className: 'dshsb-trash-path', 'aria-busy': busy },
    children || path.startsWith('/') ? createElement('div', { className: 'dshsb-trash-path-actions' },
      children,
      path.startsWith('/') ? createElement(Fragment, null,
        canReveal || (desktop?.available && blockedTarget) ? createElement('button', {
          type: 'button', className: 'dshsb-file-button', disabled: busy || !canReveal,
          title: canReveal ? undefined : t('trash.unsafeReveal'), onClick: () => act(false),
        }, t(target === 'upload-folder' ? finder ? 'trash.uploadFolderFinder' : 'trash.uploadFolder'
          : (target ?? blockedTarget) === 'parent' ? finder ? 'trash.openParentFinder' : 'trash.openParentFolder' : finder ? 'cleanup.openFinder' : 'cleanup.openReveal')) : null,
        createElement('button', { type: 'button', className: 'dshsb-file-button', disabled: busy, onClick: () => act(true) }, t('cleanup.openCopy'))) : null) : null,
    compact ? createElement('details', null, createElement('summary', null, t('trash.logPath')),
      createElement('code', { className: 'dshsb-impact-path', dir: 'auto' }, path))
      : createElement('code', { className: 'dshsb-impact-path', dir: 'auto' }, path),
    feedback ? createElement('p', { role: feedback.error ? 'alert' : 'status',
      className: feedback.error ? 'dshsb-error' : 'dshsb-files-note' }, t(feedback.key, feedback.params)) : null)
}

function trashChoices(data, selection) {
  const rows = (data?.files ?? []).filter(row => row.category === 'generated')
  const changed = new Map((data?.review?.files ?? []).filter(row => !row.history).map(row => [row.path, row]))
  const all = [...rows, ...changed.values()]
  const available = all.length > 0 && all.every(row => /^[a-f0-9]{64}$/.test(row.selectId))
  const ids = available ? all.map(row => row.selectId) : []
  const selected = new Set(selection.generated ? selection.generatedIds ?? ids : [])
  const availableIds = new Set(ids)
  const stale = !!selection.generatedIds && (!available || selection.generatedIds.some(id => !availableIds.has(id)))
  const movingChanged = [...changed.values()].filter(row => selected.has(row.selectId))
  const toggle = (row, checked) => {
    const next = new Set(selected)
    if (checked) {
      next.add(row.selectId)
      if (row.directory) {
        for (const item of all) if ((item.path ?? item.paths[0]).startsWith(row.paths[0] + '/')) next.add(item.selectId)
      }
    } else {
      next.delete(row.selectId)
      // A directory cannot be moved over a file the user wants to keep.
      const path = row.path ?? row.paths[0]
      for (const dir of rows) if (dir.directory && path.startsWith(dir.paths[0] + '/')) next.delete(dir.selectId)
    }
    return choose(ids.filter(id => next.has(id)))
  }
  const choose = list => ({ ...selection, generated: !!list.length, generatedIds: list.length ? list : undefined })
  return { available, ids, selected, stale, movingChanged, changed, toggle, choose }
}

function trashSubmission(comparison, selection) {
  const { data, confirmation, keepChangedVersion } = comparison
  const { selected, available } = trashChoices(data, selection)
  return { ...selection, group: comparison.group, versions: data?.versions, confirmation, keepChangedVersion, missingReview: data?.lossReview,
    ...(available && selection.generated && { generatedIds: [...selected], reviewVersion: data.review?.version }) }
}

function TrashCompareColumns({ files, selection, t, incomplete, desktop, reveal, choices, change }) {
  const [limit, setLimit] = useState(30)
  return createElement('div', { className: 'dshsb-trash-columns' }, ...[true, false].map(moving => {
    const modified = choices?.available ? [...choices.changed.values()].filter(row => choices.selected.has(row.selectId) === moving) : []
    const rows = files.filter(file => (file.category === 'generated' && choices?.available
      ? choices.selected.has(file.selectId) : Boolean(selection[file.category])) === moving)
    return createElement('section', { key: String(moving), className: 'dshsb-trash-side' },
      createElement('h4', null, t(moving ? 'trash.moving' : 'trash.keeping')),
      moving ? createElement('p', null, t('trash.records')) : null,
      modified.length ? createElement('p', null, t('trash.modified', { count: modified.length }), ' · ',
        modified.slice(0, 3).map(row => row.path.split('/').pop()).join(', '), modified.length > 3 ? ' …' : '') : null,
      !modified.length && rows.length === 0 ? createElement('p', null, t(incomplete ? 'trash.noVerified' : 'trash.noFiles')) : null,
      ...['attachments', 'generated'].map(category => {
        const items = rows.filter(row => row.category === category)
        if (!items.length) return null
        return createElement('div', { key: category },
          createElement('p', null, t('trash.' + category) + ' · ' + items.length),
          ...items.slice(0, limit).map(item => createElement('div', { key: item.paths[0], className: 'dshsb-trash-file' },
            category === 'generated' && choices?.available ? createElement('input', { type: 'checkbox', checked: moving,
              'aria-label': t('trash.pick', { name: item.name }), onChange: event => change(choices.toggle(item, event.currentTarget.checked)) }) : null,
            createElement('details', null,
            createElement('summary', null, createElement('span', null, item.directory ? t('trash.directory') : formatBytes(item.bytes)),
              category === 'attachments' ? trashImageLabel(item.paths[0], t) ?? item.name : item.name),
            ...item.paths.map(path => createElement(TrashPathActions, { key: path, path, desktop, target: 'item', reveal, t }))))),
          items.length > limit ? createElement(Button, { size: 'sm', onClick: () => setLimit(n => n + 30), children: t('trash.more') }) : null)
      }))
  }))
}

function trashReviewBlocked(comparison, selection) {
  const { pending, data, keepChangedVersion } = comparison
  const choices = trashChoices(data, selection)
  return !!(comparison.groupPending || comparison.groupError || comparison.groupMismatch) || pending || choices.stale || Boolean((data?.issues?.length && (!data.review || (!keepChangedVersion && (data.lossReview || !choices.movingChanged.length))
    || (selection.generated && !choices.available))) || (data?.error && (selection.attachments || selection.generated)))
}

function TrashFileOptions({ selection, onChange, disabled, t, title, comparison }) {
  const { expanded, data, pending, toggle, refresh, reveal, confirmation } = comparison
  const issues = data?.issues ?? []
  const review = data?.review
  const missing = review?.files.filter(row => row.history === 'unavailable') ?? []
  const historic = review?.files.filter(row => row.history && row.history !== 'unavailable').length ?? 0
  const mixed = historic && historic !== review.files.length
  const accepted = Boolean(comparison.keepChangedVersion)
  const choices = trashChoices(data, selection)
  const { selected, available, ids, movingChanged } = choices
  const change = next => {
    if (accepted) comparison.accept(false)
    onChange(next)
  }
  const partial = selected.size > 0 && selected.size < ids.length
  const summary = t('trash.picked', { count: selected.size, total: ids.length })
  const keep = selection.attachments ? 'generated' : 'attachments'
  const lostUploads = missing.filter(row => row.category === 'attachments').length
  const uploads = data?.files?.filter(row => row.category === 'attachments').length ?? 0
  const noUploads = lostUploads > 0 && !uploads
  const hint = lostUploads && !available ? noUploads ? t('trash.noUploads') : t(selection.attachments ? 'trash.withUploads' : 'trash.keep', { category: t('trash.attachments') })
    : missing.length && !available ? t('trash.noOriginals') : available ? summary + ' · ' + t(selection.attachments ? 'trash.withUploads' : 'trash.keep', { category: t('trash.attachments') })
    : selection.attachments && selection.generated ? t('trash.moveAll')
      : selection.attachments || selection.generated ? t('trash.keep', { category: t('trash.' + keep) }) : t('trash.scopeHint')
  const issueTitle = !review && issues.some(issue => issue.category === 'attachments') ? 'trash.mixedIssues' : !review || mixed ? 'trash.incomplete' : historic ? 'trash.historyTitle' : 'trash.modified'
  const issueHint = !review ? 'trash.incompleteHint' : mixed ? 'trash.mixedHint' : historic ? 'trash.historyHint' : 'trash.modifiedHint'
  const lossTitle = t(!lostUploads ? 'trash.lossTitle' : lostUploads === missing.length ? 'trash.uploadLoss' : 'trash.mixedLoss', { count: missing.length })
  const lossHint = t(lostUploads && !historic ? 'trash.uploadLossHint' : 'trash.lossHint', { count: historic, uploads })
  const children = comparison.group?.children ?? []
  const sources = new Map(children.map(child => [child.sessionId, child.title || child.label || child.sessionId]))
  const sourceName = id => sources.get(id) || (comparison.group.sessionIds.length === children.length + 1 ? title : id)
  const groupNotice = comparison.groupPending ? createElement('small', { role: 'status' }, t('trash.groupLoading'))
    : comparison.groupError || comparison.groupMismatch ? createElement('div', { className: 'dshsb-trash-retry', role: 'alert' },
      createElement('span', null, comparison.groupMismatch ? t('trash.changed') : t('trash.groupError', { message: trashFailureMessage(comparison.groupError, t) })),
      createElement(Button, { size: 'sm', variant: 'outline', onClick: comparison.reloadGroup, children: t('trash.recheck') }))
    : children.length ? createElement('details', { className: 'dshsb-trash-group', open: children.length <= 2 },
      createElement('summary', null, createElement('strong', null, t('trash.groupTitle', { count: children.length })),
        createElement('span', null, t('trash.groupHint'))),
      ...children.map(child => createElement('div', { key: child.sessionId },
        createElement('span', { className: 'dshsb-trash-badge' }, t('trash.' + child.origin)),
        createElement('strong', null, child.label || child.title || child.sessionId),
        child.label && child.title && child.label !== child.title ? createElement('small', null, child.title) : null,
        createElement('code', { className: 'dshsb-impact-path' }, child.sessionId),
        children.length > 1 || comparison.group.sessionIds.length > children.length + 1
          ? createElement('small', null, t('trash.groupParent') + ' · ' + (child.parentTitle || child.parentSessionId)) : null))) : null
  const unavailable = category => category === 'attachments' ? noUploads : !!missing.length && !available
  if (confirmation) {
    const group = (rows, heading, note) => rows?.length ? createElement('div', { className: 'dshsb-trash-issues' },
      createElement('strong', null, heading), createElement('small', null, note), ...rows.map(({ id, sessionId, path, name, category }) =>
        createElement('div', { key: sessionId ? sessionId + ':' + path : id, className: 'dshsb-trash-issue' },
          createElement('strong', null, category === 'attachments' ? t('trash.attachments') + ' · ' + (name || trashImageLabel(path, t) || path.split('/').pop()) : path.split('/').pop()), createElement('code', { className: 'dshsb-impact-path' }, path)))) : null
    return createElement('div', { className: 'dshsb-trash-retry', role: 'alert' },
      ...(confirmation.confirmShared ? [createElement('strong', { key: 'warning' }, t('trash.sharedWarning')),
        ...trashDetailRows(trashConflictDetails(confirmation, t), true, t)] : []),
      groupNotice,
      group(confirmation.confirmMissing, lossTitle, t('trash.lossFinal')),
      group(confirmation.confirmChanges, t('trash.confirmTitle', { count: confirmation.confirmChanges.length }), t('trash.confirmHint')),
      createElement('span', null, missing.length ? createElement('small', null, lossHint)
        : historic ? createElement('small', null, t('trash.absentCount', { count: historic })) : null,
        hint))
  }
  return createElement('fieldset', { className: 'dshsb-delete-scope', disabled, 'aria-label': t('trash.scope') },
    groupNotice,
    createElement('div', { className: 'dshsb-trash-bar' },
      createElement('span', { role: 'status' }, issues.length && !review ? t('trash.blocked') : hint),
      createElement('button', { type: 'button', className: 'dshsb-files-toggle', 'aria-expanded': expanded, onClick: toggle },
        t(expanded ? 'trash.collapse' : 'trash.compare'), createElement('span', { 'aria-hidden': true }, expanded ? '−' : '+'))),
    pending ? createElement('p', { role: 'status', className: 'dshsb-itemMeta' }, t('trash.loadingFiles')) : null,
    data?.error ? createElement('div', { role: 'alert', className: 'dshsb-trash-retry' },
      createElement('span', null, t(data.error.key, { message: data.error.message })),
      createElement(Button, { size: 'sm', variant: 'outline', onClick: refresh, children: t('backupFiles.retry') })) : null,
    choices.stale && !pending ? createElement('div', { role: 'alert', className: 'dshsb-trash-retry' }, t('trash.changed'),
      createElement(Button, { size: 'sm', onClick: () => change(choices.choose([])), children: t('trash.selectNone') })) : null,
    issues.length ? createElement('div', { role: accepted ? 'status' : 'alert', className: 'dshsb-trash-retry', 'data-kept': accepted },
      createElement('span', null, createElement('strong', null, missing.length ? lossTitle : t(issueTitle, { count: data.count ?? issues.length })),
        createElement('small', null, missing.length ? lossHint : t(accepted ? 'trash.snapshotReady' : issueHint)),
        missing.length && choices.changed.size ? createElement('small', null, t('trash.extraReview', { count: choices.changed.size })) : null),
      createElement(Button, { size: 'sm', variant: 'outline', onClick: refresh, children: t('trash.recheck') }),
      expanded || missing.length ? createElement('div', { className: 'dshsb-trash-issues' }, ...issues.map((issue, index) => {
        const row = review?.files[index]
        if (missing.length && row?.history !== 'unavailable' && (!expanded || row.history)) return null
        const path = issue?.path || issue?.name || ''
        const code = ['missing', 'content', 'identity', 'outside', 'input'].includes(issue?.code) ? issue.code : 'unverified'
        const upload = issue.category === 'attachments'
        const name = (upload && (issue.name || trashImageLabel(path, t))) || path.split('/').pop()
        const reason = upload ? t('trash.lostUpload', { size: formatBytes(row?.bytes ?? issue.bytes) })
          : row?.history === 'unavailable' || issue.code === 'unavailable' ? t(row?.reason === 'edit-sequence' ? 'trash.lostEdit' : 'trash.lostCopy')
          : row?.reason === 'edit-sequence' ? t('trash.editReview', { size: formatBytes(row.bytes) })
          : t('trash.issue.' + code) + (!row ? '' : ' · ' + (row.history
            ? t('trash.historyFile', { size: formatBytes(row.bytes) })
            : t('trash.sizeChange', { before: formatBytes(row.originalBytes), after: formatBytes(row.bytes) })))
        const target = data.issueTargets ? data.issueTargets[index] : row?.history ? row.revealParent ? 'parent' : null : row ? 'item' : null
        return createElement('div', { className: 'dshsb-trash-issue', key: index + ':' + path },
          createElement(TrashPathActions, { path, desktop: data.desktop, target, reveal, t, blockedTarget: upload || code === 'missing' || row?.history ? 'parent' : 'item' },
            createElement('label', null,
              available && row?.selectId ? createElement('input', { type: 'checkbox', checked: selected.has(row.selectId),
                'aria-label': t('trash.pick', { name }), onChange: event => change(choices.toggle(row, event.currentTarget.checked)) }) : null,
              createElement('strong', null, name)),
            row?.selectId ? createElement('span', null, t(selected.has(row.selectId) ? 'trash.moving' : 'trash.keeping')) : null,
            createElement('small', { className: 'dshsb-trash-reason' }, reason)))
      })) : null,
      missing.length && historic && expanded ? createElement('details', { className: 'dshsb-trash-issues' },
        createElement('summary', null, t('trash.historyCopies', { count: historic })),
        ...review.files.filter(row => row.history && row.history !== 'unavailable').map(row =>
          createElement(TrashPathActions, { key: row.sessionId + ':' + row.path, path: row.path, desktop: data.desktop,
            target: row.revealParent ? 'parent' : null, reveal, t }, createElement('strong', null, row.path.split('/').pop()),
            createElement('span', null, formatBytes(row.bytes)),
            children.length ? createElement('small', { className: 'dshsb-trash-reason' }, sourceName(row.sessionId)) : null))) : null,
      missing.length ? createElement('label', { className: 'dshsb-trash-ack' },
        createElement('input', { type: 'checkbox', checked: accepted, onChange: event => {
          if (!available || noUploads) onChange({ ...(!available ? choices.choose([]) : selection), ...(noUploads && { attachments: false }) })
          comparison.accept(event.currentTarget.checked)
        } }), t('trash.lossAccept', { count: missing.length }))
      : review && !accepted && !movingChanged.length ? createElement('button', { type: 'button', className: 'dshsb-files-toggle dshsb-trash-keep',
        onClick: () => { if (!available) onChange(choices.choose([])); comparison.accept(true) } },
        t(available ? 'trash.acceptSnapshot' : mixed ? 'trash.keepMixed' : historic ? 'trash.keepHistory' : 'trash.keepCurrent')) : null) : null,
    createElement('div', { className: 'dshsb-trash-box' },
      createElement('div', { className: 'dshsb-delete-scope-option dshsb-trash-record' },
        trashIcon('records'), createElement('span', null, createElement('strong', null, title), createElement('small', null, children.length ? t('trash.groupTotal', { count: comparison.group.sessionIds.length }) : t('trash.records'))),
        createElement('span', { className: 'dshsb-trash-badge' }, createElement(IconCheckOutlineRegular, { size: 13, 'aria-hidden': true }), t('trash.required'))),
      ...['attachments', 'generated'].map(category => createElement('label', { key: category, className: 'dshsb-delete-scope-option' },
        trashIcon(category),
        createElement('span', null, createElement('strong', null, t('trash.' + category)),
          createElement('small', null, t(category === 'attachments' ? noUploads ? 'trash.noUploads' : 'trash.attachmentHint' : missing.length && !available ? 'trash.noOriginals' : 'trash.generatedHint'))),
        createElement('input', { type: 'checkbox', disabled: unavailable(category),
          checked: unavailable(category) ? false : selection[category] === true && !(category === 'generated' && partial),
          'aria-checked': category === 'generated' && partial ? 'mixed' : undefined,
          ref: node => { if (node && category === 'generated') node.indeterminate = partial },
          onChange: event => {
            const checked = event.currentTarget.checked
            if (category === 'attachments') change({ ...selection, attachments: checked })
            else change(available ? choices.choose(checked ? ids : []) : { ...selection, generated: checked, generatedIds: undefined })
          } })))),
    expanded && available ? createElement('div', { className: 'dshsb-trash-bar' },
      createElement('strong', null, summary), ...[true, false].map(all => createElement('button', { type: 'button', key: String(all),
        className: 'dshsb-files-toggle', disabled: all ? selected.size === ids.length : selected.size === 0,
        onClick: () => change(choices.choose(all ? ids : [])) }, t(all ? 'trash.selectAll' : 'trash.selectNone')))) : null,
    expanded && data?.files && (data.files.length || !issues.length || available)
      ? createElement(TrashCompareColumns, { files: data.files, choices, change, selection, t, incomplete: issues.length > 0, desktop: data.desktop, reveal }) : null,
  )
}

function TrashShortcut({ t, disabled }) {
  return createElement('button', { type: 'button', className: 'dshsb-trash-link', disabled, onClick: () => {
    if (backupManagerBusy(store.getSnapshot())) return
    store.openDialog('backups')
    store.set({ deleteReq: null })
    store.setBackupView('trash')
  } }, createElement(IconTrashOutlineRegular, { size: 15, 'aria-hidden': true }), t('trash.title'))
}

function trashFailureMessage(reason, t) {
  const error = reason?.cause ?? reason
  if (error?.routeMissing) return t('trash.hostOutdated')
  if (error?.code === 'session-backup/trash-list-changed') return t('trash.changed')
  if (error?.code === 'session/not-found') return t('trash.sessionGone')
  const filesystem = trashFilesystemMessage(error)
  if (filesystem) return t(filesystem)
  if (error?.code === 'session-backup/trash-references-changed') return t('trash.referenceBusy')
  if (error?.code === 'session-backup/trash-catalog' || error?.message === 'A session on disk is missing from the active session catalog') {
    return t('trash.catalog', { id: error?.details?.sessionId ?? '' })
  }
  return messageOf(reason)
}

function trashFilesystemMessage(error) {
  if (error?.code === 'ATTACHMENT_PARTIAL') return 'trash.partialUpload'
  if (/^Missing (canonical upload|attachment canonical) object:/.test(error?.message)) return 'trash.oldUploads'
  if (error?.code === 'session-backup/trash-filesystem-timeout') return 'trash.filesystemTimeout'
  if (error?.code === 'session-backup/trash-filesystem-busy') return 'trash.filesystemBusy'
  if (error?.code === 'session-backup/trash-filesystem-interrupted') return 'trash.filesystemInterrupted'
  return null
}

function trashDetailRows(details, shared, t) {
  const readers = new Map()
  const otherDetails = details.filter(detail => {
    if (!shared || detail.key !== 'trash.sharedLine') return true
    const { sessionId } = detail.params
    if (!readers.has(sessionId)) readers.set(sessionId, [])
    readers.get(sessionId).push(detail.params)
    return false
  })
  return [
    ...Array.from(readers, ([id, files]) => createElement('section', { key: id, className: 'dshsb-trash-conflict' },
      files[0].origin ? createElement('span', { className: 'dshsb-trash-badge' }, files[0].origin) : null,
      createElement('strong', null, t('trash.referencedBy', { id })),
      files[0].parent ? createElement('span', { className: 'dshsb-itemMeta' }, t('trash.parent', { id: files[0].parent })) : null,
      ...files.map(({ category, label, path, paths }, index) => createElement('div', { key: index },
        createElement('span', { className: 'dshsb-trash-badge' }, category),
        label ? createElement('details', null, createElement('summary', null, label),
          ...(paths ?? [path]).map(value => createElement('code', { key: value, className: 'dshsb-impact-path' }, value)))
          : createElement('code', { className: 'dshsb-impact-path' }, path))))),
    ...otherDetails.map((detail, index) => createElement('p', { key: index, className: 'dshsb-error' },
      typeof detail === 'string' ? detail : t(detail.key, detail.params ?? {}))),
  ]
}

function trashConflictDetails(reason, t) {
  const error = reason?.cause ?? reason
  const shared = error?.code === 'session-backup/trash-shared' ? error.details ?? {} : reason?.confirmShared
  if (!shared) return null
  const rows = Array.isArray(shared.conflicts) ? shared.conflicts : []
  // A named upload has a canonical object and one or more named paths.
  // Show it once per reader, with every affected path available on expansion.
  const uploads = new Map()
  const files = []
  for (const row of rows) {
    if (row.category !== 'attachments' || !row.id) { files.push(row); continue }
    const key = JSON.stringify([row.sessionId, row.id])
    if (!uploads.has(key)) {
      const file = { ...row, paths: [], names: [] }
      uploads.set(key, file)
      files.push(file)
    }
    const file = uploads.get(key)
    file.paths.push(row.path)
    if (row.path.includes('/attachments/v1/files/')) file.names.push(row.path.split('/').pop())
  }
  const details = files.map(row => ({ key: 'trash.sharedLine', params: {
    category: t(row.category === 'attachments' ? 'trash.attachments' : 'trash.generated'), path: row.path,
    sessionId: row.title ? row.title + ' · ' + row.sessionId : row.sessionId,
    ...(row.parentSessionId && { parent: row.parentTitle || row.parentSessionId }),
    ...(['subagent', 'side'].includes(row.origin) && { origin: t('trash.' + row.origin) }),
    ...(row.category === 'attachments' && { label: row.names?.join(', ') || trashImageLabel(row.path, t) }),
    ...(row.paths && { paths: row.paths }),
  } }))
  const count = Number(shared.conflictCount) - rows.length
  if (count > 0) details.push({ key: 'trash.moreConflicts', params: { count } })
  return details
}

function ConfirmDeleteDialog({ open, t, actions }) {
  const state = useStore()
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [selection, setSelection] = useState({})
  const comparison = useTrashComparison(open, state.ids, actions)
  const reviewing = trashReviewBlocked(comparison, selection)
  const second = comparison.confirmation
  const [changed, setChanged] = useState(false)
  useEffect(() => {
    setSelection(open && state.trashRetry?.ids ? state.trashRetry.selection : {})
    if (open && state.trashRetry?.selection?.generatedIds) comparison.refresh()
    if (open && state.trashRetry) store.set({ trashRetry: null })
    setChanged(false)
  }, [open, JSON.stringify(state.ids)])
  const close = () => { if (!pending.current) store.closeDialog() }
  const confirm = async () => {
    const snapshot = store.getSnapshot()
    const ids = snapshot.ids
    if (pending.current || reviewing || backupManagerBusy(snapshot) || snapshot.dialog !== 'confirmDelete'
      || !ids.length || JSON.stringify(ids) !== JSON.stringify(state.ids)) return
    pending.current = true
    setBusy(true)
    try {
      const result = await actions.moveSessionsToTrash(ids, trashSubmission(comparison, selection))
      if (result?.confirmation) return comparison.setConfirmation(result.confirmation)
      if (result === null) return
      store.closeDialog()
      store.setStatus({ key: 'trash.deleted', params: { count: result.sessionIds?.length ?? ids.length }, details: result.warnings })
    } catch (error) {
      if (second) comparison.setConfirmation(null)
      if (comparison.showIncomplete(error)) return
      if (error?.code === 'session-backup/trash-list-changed') {
        setChanged(true)
        comparison.refresh()
        return
      }
      store.closeDialog()
      const conflicts = trashConflictDetails(error, t)
      if (conflicts) store.set({ trashRetry: { ids, selection } })
      store.fail(conflicts === null ? { key: 'error.deleteFailed', params: { message: trashFailureMessage(error, t) } }
        : { key: 'trash.shared', details: conflicts })
    } finally { pending.current = false; setBusy(false) }
  }
  return createElement(Modal, {
    open,
    onClose: close,
    title: t(second?.confirmShared ? 'trash.conflictTitle' : second ? 'trash.confirmStep' : 'dialog.delete.title'),
    className: comparison.expanded ? 'dshsb-trash-dialog dshsb-wide' : 'dshsb-trash-dialog',
    contentClassName: 'dshsb-trash-content',
    tone: second?.confirmShared ? 'warning' : undefined,
    description: t(comparison.data?.lossReview ? 'trash.lossDesc' : 'dialog.delete.description', { count: state.ids.length }),
    closeLabel: t('dialog.close'),
    children: createElement(Fragment, null,
      busy ? createElement('p', { role: 'status', className: 'dshsb-itemMeta' }, t('trash.deleting')) : null,
      changed ? createElement('p', { role: 'alert', className: 'dshsb-itemWarn' }, t('trash.changed')) : null,
      createElement(TrashFileOptions, { t, selection, onChange: setSelection, disabled: busy, comparison, title: t('trash.batch', { count: state.ids.length }) }),
    ),
    footer: createElement(Fragment, null,
      second ? null : createElement(TrashShortcut, { t, disabled: busy }),
      createElement(Button, { key: 'cancel', variant: 'outline', onClick: second ? () => comparison.setConfirmation(null) : close, disabled: busy, 'data-modal-autofocus': true, children: t(second?.confirmShared ? 'trash.adjust' : second ? 'trash.back' : 'dialog.delete.cancel') }),
      createElement(Button, { key: second?.confirmShared ? 'reviewed' : 'confirm', variant: 'primary', onClick: event => { if (!(second && event?.detail > 1)) void confirm() },
        disabled: busy || reviewing || backupManagerBusy(state) || state.ids.length === 0,
        children: t(second?.confirmShared ? 'trash.moveAnyway' : second ? 'trash.confirmMove' : comparison.data?.lossReview ? 'trash.continueMove' : 'dialog.delete.confirm', { count: state.ids.length }),
      }),
    ),
  })
}

/** Open or locate the same validated archived file. */
function BackupFileActions({ backup, item, desktop, t, actions }) {
  const state = useStore()
  const pending = useRef(false)
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)
  const [completedAction, setCompletedAction] = useState(null)
  const blocked = backupManagerBusy(state) || state.removePending !== null || Array.isArray(state.backupRemovalPending)
  const eligible = desktop?.available === true && item.included === true && item.openable === true
    && item.kind !== 'directory' && typeof item.id === 'string' && item.id.length > 0
    && typeof item.itemToken === 'string' && item.itemToken.length > 0
  const canReveal = typeof item.backupPath === 'string' && item.backupPath !== ''
  const act = async action => {
    const current = store.getSnapshot()
    if (pending.current || !eligible || (action === 'reveal' && !canReveal)
      || backupManagerBusy(current) || current.removePending !== null || Array.isArray(current.backupRemovalPending)) return
    pending.current = true
    setBusy(action)
    setError(null)
    setCompletedAction(null)
    try {
      const payload = await actions.backupFileAction({ path: backup.path, itemId: item.id, itemToken: item.itemToken }, action)
      if (payload?.opened !== true) throw new Error('The Host did not acknowledge the file action')
      setCompletedAction(action)
    } catch (issue) { setError(messageOf(issue)) }
    finally { pending.current = false; setBusy(null) }
  }
  if (!eligible) return null
  return createElement('div', { className: 'dshsb-backup-file-actions', 'aria-busy': Boolean(busy) },
    createElement('button', {
      key: 'open', type: 'button', className: 'dshsb-file-button', disabled: Boolean(busy) || blocked,
      'aria-label': t('backupFiles.openLabel', { name: item.names?.[0] || t('backupFiles.unnamed') }),
      title: t('backupFiles.openTitle'), onClick: () => void act('open'),
    }, t(busy === 'open' ? 'backupFiles.opening' : 'backupFiles.open')),
    canReveal ? createElement('button', {
      key: 'reveal', type: 'button', className: 'dshsb-file-button', disabled: Boolean(busy) || blocked,
      title: t('backupFiles.revealTitle'), onClick: () => void act('reveal'),
    }, t(busy === 'reveal' ? 'backupFiles.revealing' : desktop.fileManager === 'finder' ? 'cleanup.openFinder' : 'cleanup.openReveal')) : null,
    completedAction ? createElement('span', { role: 'status', className: 'dshsb-backup-files-note' },
      t(completedAction === 'reveal' ? 'cleanup.revealed' : 'backupFiles.opened')) : null,
    error ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('cleanup.openError', { message: error })) : null,
  )
}

/** A manifest lists captured files; opening and explicit verification check payload bytes. */
function BackupContents({ contents, backup, scope, mode = 'removal', t, actions }) {
  const browsing = mode === 'browse'
  const section = (children) => createElement('section', { className: 'dshsb-backup-files', 'aria-label': t('backupFiles.title') },
    browsing ? null : createElement('h4', { className: 'dshsb-backup-files-title' }, t('backupFiles.title')),
    ...children,
  )
  if (!contents || contents.loading) return section([
    createElement('p', { className: 'dshsb-backup-files-note', role: 'status' }, t('backupFiles.loading')),
  ])
  if (contents.error) return section([
    createElement('p', { className: 'dshsb-error', role: 'alert' }, t(browsing ? 'backupFiles.browseLoadFailed' : 'backupFiles.loadFailed', { message: contents.error })),
    createElement(Button, { key: 'retry', size: 'sm', onClick: () => { void actions.loadBackupContents(backup, { force: true }) }, children: t('backupFiles.retry') }),
  ])
  const data = contents.data
  if (data?.available !== true) return section([
    createElement('p', { className: 'dshsb-backup-files-note' }, t(browsing ? 'backupFiles.browseUnavailable' : 'backupFiles.unavailable')),
  ])
  const items = Array.isArray(data.items) ? data.items : []
  const categories = ['generated', 'artifacts', 'attachments']
  const partial = categories.some(category => data.declared?.[category] !== true)
  if (!partial && data.truncated !== true && items.length === 0 && categories.every(category => data.counts?.[category] === 0)) return browsing
    ? section([createElement('p', { className: 'dshsb-backup-files-note' }, t('backupFiles.sessionOnly'))])
    : null
  const groups = ['attachments', 'generated', 'other'].map(category => {
    const groupItems = items.filter(item => sessionFileGroup(item?.category) === category)
    const sourceCategories = categories.filter(source => sessionFileGroup(source) === category)
    const countKnown = sourceCategories.length > 0 && sourceCategories.every(source => data.declared?.[source] === true
      && Number.isSafeInteger(data.counts?.[source]) && data.counts[source] >= 0)
    const count = countKnown ? sourceCategories.reduce((sum, source) => sum + data.counts[source], 0) : null
    if (category === 'other' ? groupItems.length === 0 : count === 0 && groupItems.length === 0) return null
    const label = t(`backupFiles.group.${category}`)
    const heading = createElement('h5', { className: 'dshsb-backup-files-category' }, label,
      countKnown ? ` · ${count}` : category === 'other' && data.truncated !== true ? ` · ${groupItems.length}` : '')
    const shouldAttemptCategory = category === 'attachments'
      ? scope === 'attachments' || scope === 'all'
      : category === 'generated' && (scope === 'generated' || scope === 'all')
    return createElement('div', { key: category, className: 'dshsb-backup-file-group', 'data-file-group': category }, heading,
      category === 'attachments' && groupItems.length > 0
        ? createElement('p', { className: 'dshsb-backup-files-note' }, t('backupFiles.uploadHint')) : null,
      category !== 'other' && !countKnown
        ? createElement('p', { className: 'dshsb-backup-files-note' }, t('backupFiles.unknown')) : null,
      groupItems.length === 0 && count > 0
        ? createElement('p', { className: 'dshsb-backup-files-note' }, t('backupFiles.categoryTruncated', { count })) : null,
      groupItems.length > 0 ? createElement('ul', {
        className: 'dshsb-backup-file-list',
        tabIndex: 0,
        'aria-label': label,
      }, ...groupItems.map(item => {
        const attempt = !browsing && item.included === true && shouldAttemptCategory
        const statusKey = browsing ? item.included === true ? null : 'backupFiles.excluded'
          : item.included !== true ? 'backupFiles.notIncluded' : attempt ? 'backupFiles.tryClean' : 'backupFiles.retain'
        const cleanup = browsing ? undefined : attempt ? 'attempt' : 'retain'
        const names = Array.isArray(item.names) && item.names.length > 0 ? item.names : [t('backupFiles.unnamed')]
        const text = names.join(' · ')
        return createElement('li', {
          key: `${item.category}:${item.id}`,
          className: 'dshsb-backup-file',
          'data-cleanup': cleanup,
        },
        createElement('span', { className: 'dshsb-backup-file-name' },
          text,
          item.kind === 'directory' ? ` · ${t('backupFiles.kind.directory')}` : '',
          Number.isSafeInteger(item.bytes) && item.bytes >= 0 ? ` · ${formatBytes(item.bytes)}` : '',
          Number.isSafeInteger(item.moreNames) && item.moreNames > 0 ? ` · ${t('backupFiles.moreNames', { count: item.moreNames })}` : '',
        ),
        statusKey ? createElement('span', { className: 'dshsb-backup-file-status', 'data-cleanup': cleanup }, t(statusKey)) : null,
        createElement('div', { className: 'dshsb-backup-file-paths' },
          ...[...new Set(Array.isArray(item.sourcePaths) ? item.sourcePaths.filter(path => typeof path === 'string' && path !== '') : [])].map(path =>
            createElement('p', { key: path, className: 'dshsb-backup-file-path' },
              t('backupFiles.sourcePath'), ' ', createElement('code', null, path))),
          typeof item.backupPath === 'string' && item.backupPath !== ''
            ? createElement('p', { className: 'dshsb-backup-file-path' },
              t('backupFiles.backupPath'), ' ', createElement('code', null, item.backupPath)) : null,
        ),
        browsing && item.included === true && item.openable === true && item.kind !== 'directory'
          && typeof item.id === 'string' && item.id.length > 0
          && typeof item.itemToken === 'string' && item.itemToken.length > 0 && data.desktop?.available === true
          ? createElement(BackupFileActions, { key: `${item.id}:${item.itemToken}`, backup, item, desktop: data.desktop, t, actions }) : null,
        )
      })) : null,
    )
  })
  const total = Object.values(data.counts ?? {}).reduce((sum, count) => sum + (Number.isSafeInteger(count) && count > 0 ? count : 0), 0)
  return section([
    ...(partial ? [createElement('p', { key: 'partial', className: 'dshsb-backup-files-note' }, t('backupFiles.partial'))] : []),
    ...(browsing && data.desktop?.available === true && items.some(item => item.included === true && item.openable === true)
      ? [createElement('p', { key: 'direct-open', className: 'dshsb-backup-files-note' }, t('backupFiles.directOpenHint'))] : []),
    ...groups,
    ...(data.truncated === true ? [createElement('p', { key: 'truncated', className: 'dshsb-backup-files-note' }, t('backupFiles.truncated', { count: total, shown: items.length }))] : []),
  ])
}

/** Read-only assessments expose only the limited follow-up actions offered by the Host. */
function OperationHistory({ t, actions }) {
  const state = useStore()
  const busy = backupManagerBusy(state) || state.operationsLoading
  const errors = Array.isArray(state.operationsReadErrors) ? state.operationsReadErrors : []
  const records = Array.isArray(state.operations) ? state.operations : []
  const [search, setSearch] = useState('')
  const [attention, setAttention] = useState(false)
  const query = search.trim().toLowerCase()
  const bySession = new Map()
  const byPath = new Map()
  for (const backup of state.backups ?? []) {
    if (backup.sessionId && !bySession.has(backup.sessionId)) bySession.set(backup.sessionId, backup.title)
    if (backup.path) byPath.set(backup.path, backup.title)
  }
  const titleOf = record => byPath.get(record.path) || bySession.get(record.sessionId)
  const needsAttention = record => record.status !== 'completed' || record.error || recordingWarningOf(record)
    || state.operationErrors?.[record.operationId] || state.operationBusy?.id === record.operationId
    || ['canRetryCaches', 'canRetryAttachment', 'canRecoverBackup'].some(key => state.operationAssessments?.[record.operationId]?.[key] === true)
  const flagged = records.filter(needsAttention)
  const filtered = (attention ? flagged : records).filter(record => !query ||
    [titleOf(record), record.sessionId, record.operationId, record.path, t('operations.kind.' + record.kind)]
      .some(value => String(value ?? '').toLowerCase().includes(query)))
  return createElement('div', { className: 'dshsb-operations', 'aria-busy': state.operationsLoading || busy },
    createElement('div', { className: 'dshsb-record-tools' },
      createElement('input', { type: 'search', className: 'dshsb-search', value: search, disabled: busy,
        placeholder: t('operations.search'), 'aria-label': t('operations.search'), onChange: event => setSearch(event.target.value) }),
      createElement('button', { type: 'button', className: 'dshsb-filter', disabled: busy, 'aria-pressed': attention,
        onClick: () => setAttention(value => !value) }, t('operations.attention'), ' · ', flagged.length),
      createElement(Button, { key: 'refresh-operations', size: 'sm', disabled: busy,
        onClick: () => void actions.refreshOperations(), children: t('operations.refresh') }),
    ),
    records.length > 0 && !filtered.length ? createElement('p', { className: 'dshsb-empty', role: 'status' }, t('operations.noMatch')) : null,
    state.operationsLoading && !state.operationsNextCursor ? createElement('p', { role: 'status', className: 'dshsb-pending' }, t('operations.loading')) : null,
    state.operationsError ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('operations.error', { message: state.operationsError })) : null,
    // Read diagnostics arrive after a successful page load, so the live region
    // has to exist before its text does; otherwise assistive technology has
    // nothing to announce. It stays mounted and empty instead of appearing
    // together with its first message.
    createElement('div', { className: 'dshsb-diagnostics', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
      ...errors.map((issue, index) => createElement('p', { key: `read-error-${index}`, className: 'dshsb-error' },
        t('operations.recordError', { message: String(issue?.reason ?? issue?.message ?? issue) })))),
    records.length === 0 && !state.operationsLoading && !state.operationsError && errors.length === 0
      ? createElement('p', { className: 'dshsb-empty' }, t('operations.empty')) : null,
    createElement('ul', { className: 'dshsb-list dshsb-records' }, ...filtered.map(record => {
      const id = record?.operationId
      const assessment = state.operationAssessments?.[id]
      const issue = state.operationErrors?.[id]
      const working = state.operationBusy?.id === id
      const receipt = backupRemovalReceipt({ path: record.path }, record.receipt, null, id)
      const recordingWarning = recordingWarningOf(record)
      const status = ['running', 'completed', 'failed', 'interrupted'].includes(record.status) ? t(`operations.status.${record.status}`) : t('operations.unknown')
      const stageKey = `operations.stage.${record.stage}`
      const translatedStage = t(stageKey)
      const stage = translatedStage === stageKey ? String(record.stage ?? '') : translatedStage
      const authorization = record.authorization ?? record.request
      const authorizationDetails = authorization && typeof authorization === 'object' ? [
        ...(DELETION_SCOPES.includes(authorization.deletionScope) ? [t(`deleteScope.${authorization.deletionScope}`)] : []),
        ...(authorization.stopActivity === true ? [t('operations.stopActivity')] : []),
      ] : []
      const retry = (flag, label) => assessment?.[flag] === true ? createElement(Button, {
        key: flag, size: 'sm', disabled: busy, onClick: () => void actions.retryOperation(record), children: t(label),
      }) : null
      const name = titleOf(record) || (record.sessionId ? t('operations.session', { id: String(record.sessionId).replace(/^session-/, '').slice(0, 8) })
        : String(record.path ?? '').split('/').pop() || id)
      return createElement('li', { key: id, className: 'dshsb-item dshsb-operation', 'data-operation-id': id },
        createElement('details', { className: 'dshsb-operation-details' },
          createElement('summary', null,
            createElement('span', { className: 'dshsb-itemMain' },
              createElement('span', { className: 'dshsb-itemTitle', title: name }, name),
              createElement('span', { className: 'dshsb-itemMeta' }, t('operations.kind.' + record.kind), ' · ', formatWhen(record.updatedAt ?? record.createdAt)),
            ),
            createElement('span', { className: 'dshsb-outcome', 'data-status': record.status }, status),
            createElement('span', { className: 'dshsb-visually-hidden' }, t('operations.details')),
          ),
          record.sessionId ? createElement('code', { className: 'dshsb-impact-path' }, String(record.sessionId)) : null,
          record.path ? createElement('p', { className: 'dshsb-backup-location' },
            t('operations.backupPath'), ' ', createElement('code', { className: 'dshsb-impact-path' }, String(record.path))) : null,
          receipt.backupTrashed ? createElement(Fragment, null,
            createElement('p', { className: 'dshsb-backup-location' }, t('operations.trashPath'), ' ',
              createElement('code', { className: 'dshsb-impact-path' }, receipt.removed.trashPath)),
            createElement('p', { className: 'dshsb-backup-files-note' }, t('operations.trashReceiptHint')),
          ) : null,
          createElement('span', { className: 'dshsb-itemMeta' }, t('operations.id', { id })),
          createElement('span', { className: 'dshsb-itemMeta' }, t('operations.stage', { stage })),
          authorizationDetails.length > 0 ? createElement('span', { className: 'dshsb-itemMeta' },
            t('operations.authorization', { details: authorizationDetails.join(' · ') })) : null,
          createElement('div', { className: 'dshsb-itemActions' },
            createElement(Button, { key: 'check-operation', size: 'sm', disabled: busy,
              onClick: () => void actions.checkOperation(record),
              children: t(working ? state.operationBusy.retry ? 'operations.retrying' : 'operations.checking' : 'operations.check') }),
            retry('canRetryCaches', 'operations.retryCaches'),
            retry('canRetryAttachment', 'operations.retryAttachment'),
            retry('canRecoverBackup', 'operations.recoverBackup'),
          ),
        ),
        record.error ? createElement('p', { className: 'dshsb-error' }, messageOf(record.error)) : null,
        recordingWarning ? createElement('p', { className: 'dshsb-itemWarn' }, t('operations.recordingWarning', { id, message: recordingWarning })) : null,
        assessment ? createElement('p', { role: 'status', className: 'dshsb-status' }, assessment.summary) : null,
        issue ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('operations.actionError', { message: issue })) : null,
        assessment?.canRetryCaches === true || assessment?.canRetryAttachment === true || assessment?.canRecoverBackup === true
          ? createElement('p', { className: 'dshsb-pending' }, t('operations.retryHint')) : null,
      )
    })),
    state.operationsNextCursor ? createElement('div', { className: 'dshsb-operation-pagination' },
      createElement('span', { className: 'dshsb-itemMeta' }, t('operations.loaded', { count: records.length })),
      state.operationsLoading ? createElement('p', { role: 'status', className: 'dshsb-pending' }, t('operations.moreLoading')) : null,
      state.operationsAppendError ? createElement('p', { role: 'alert', className: 'dshsb-error' },
        t('operations.moreError', { message: state.operationsAppendError })) : null,
      createElement(Button, { key: 'load-more-operations', size: 'sm', disabled: busy,
        onClick: () => void actions.loadMoreOperations(),
        children: t(state.operationsLoading ? 'operations.moreLoading' : state.operationsAppendError ? 'operations.moreRetry' : 'operations.more'),
      }),
    ) : null,
  )
}

/** Actions for the independent backup-snapshot selection. */
function BackupSelectionToolbar({ t, actions }) {
  const state = useStore()
  const backups = visibleBackups(state)
  const paths = backups.map(backup => backup.path).filter(path => typeof path === 'string' && path !== '')
  const selectedPaths = new Set(state.backupSelection)
  const selected = paths.filter(path => selectedPaths.has(path))
  const locked = backupManagerBusy(state) || Array.isArray(state.backupRemovalPending) || state.removePending !== null
  const all = paths.length > 0 && selected.length === paths.length
  const progress = state.backupBatchBusy
  const result = state.backupBatchResult
  return createElement('div', { className: 'dshsb-backup-selection', 'aria-busy': progress ? true : undefined },
    createElement('label', { className: 'dshsb-backup-select-all' },
      createElement('input', { type: 'checkbox', name: 'backupSelectAll', checked: all,
        ref: node => { if (node) node.indeterminate = !all && selected.length > 0 },
        disabled: locked || paths.length === 0, onChange: () => store.toggleAllBackups() }),
      t(state.backupQuery.trim() ? 'library.selectMatches' : 'dialog.backups.selectAll'),
    ),
    createElement('p', { className: 'dshsb-backup-selected-count', 'aria-live': 'polite' },
      selected.length ? t('dialog.backups.selected', { count: selected.length })
        : t(state.backupQuery.trim() ? 'library.matches' : 'library.total', { count: paths.length })),
    selected.length ? createElement('div', { className: 'dshsb-itemActions' },
      createElement(Button, { key: 'removeSelected', size: 'sm', className: 'dshsb-danger', disabled: locked || selected.length === 0,
        onClick: () => { if (!locked) void actions.prepareBackupRemoval() },
        children: t('dialog.backups.removeSelected') }),
      createElement(Button, { key: 'clearSelection', size: 'sm', disabled: locked,
        onClick: () => { if (!locked) store.clearBackupSelection() }, children: t('dialog.backups.clearSelection') }),
    ) : null,
    progress ? createElement('p', { className: 'dshsb-pending', role: 'status' },
      t(`dialog.backups.batchProgress.${progress.kind}`, { done: progress.done, total: progress.total })) : null,
    result ? createElement('section', { className: 'dshsb-backup-batch-results', 'data-kind': result.kind, role: 'status' },
      createElement('p', null, t(`dialog.backups.batchResult.${result.unknown > 0 ? 'unconfirmed' : result.kind}`,
        { succeeded: result.succeeded, failed: result.failed, unknown: result.unknown })),
      result.refreshError ? createElement('p', { className: 'dshsb-error' }, result.refreshError) : null,
      Array.isArray(result.items) && result.items.length > 0 ? createElement('details', { className: 'dshsb-backup-batch-details' },
        createElement('summary', null, t('dialog.backups.batchResult.details', { count: result.items.length })),
        createElement('ul', null, ...result.items.map((item, index) => createElement('li', { key: `${item.path ?? index}:${index}` },
          createElement('strong', null, item.title || item.path || ''), ' · ',
          item.outcomeUnknown === true ? t('dialog.backups.batchResult.unknown')
            : item.backupRetained === true ? t('error.backupRetained', { message: item.reason ?? item.error ?? '' })
            : result.kind === 'remove' && item.backupTrashed === true ? t('status.backupTrashed')
            + (item.success === true ? '' : ` · ${t('dialog.backups.batchResult.followUpFailed', { message: item.error ?? '' })}`)
            : item.success === true && result.kind === 'remove' ? t('status.backupRemoved')
            : item.success !== true ? t('dialog.backups.batchResult.failed', { message: item.error ?? item.warning ?? '' }) : '',
          item.operationId && !item.warning ? createElement('p', { className: 'dshsb-itemMeta' }, t('operations.id', { id: item.operationId })) : null,
          item.warning ? createElement('p', { className: 'dshsb-itemWarn' }, t('operations.recordingWarning', { id: item.operationId, message: item.warning })) : null,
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
      || current.backupRemovalPending.some((backup, index) => !sameBackupVersion(backup, backups[index]))
      || !Array.isArray(current.backups) || backups.some(backup => !sameBackupVersion(backup, current.backups.find(item => item.path === backup.path)))) return
    const currentContents = backups.map(backup => current.backupContents?.[backup.path])
    if (currentContents.some(entry => !entry || entry.loading === true || entry.error != null || entry.data == null)) return
    void actions.removeSelectedBackups()
  }
  return createElement('section', { className: 'dshsb-backup-batch-remove', role: 'group', 'aria-label': t('dialog.backups.batchRemoveTitle', { count: backups.length }), 'aria-busy': busy || undefined },
    createElement('p', { className: 'dshsb-itemTitle' }, t('dialog.backups.batchRemoveTitle', { count: backups.length })),
    createElement('p', { className: 'dshsb-pending' }, t('dialog.backups.removeDescription')),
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

/** One backup row: session title, time, size, and backup actions. */
function BackupRow({ backup, pending, t, actions }) {
  const state = useStore()
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    if (expanded && !pending) void actions.loadBackupContents(backup)
  }, [expanded, pending, backup])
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
  const contentsId = `dshsb-backup-contents-${encodeURIComponent(backup.path)}`
  const summaryText = backupFileSummaryText(backup.fileSummary, t)
  const restore = () => {
    const snapshot = store.getSnapshot()
    if (backupManagerBusy(snapshot) || Array.isArray(snapshot.backupRemovalPending) || snapshot.removePending !== null || backup.restorable === false) return
    if (Array.isArray(snapshot.backups) && !snapshot.backups.includes(backup)) return
    void actions.restoreOne(backup)
  }
  const confirm = () => {
    const snapshot = store.getSnapshot()
    const loaded = snapshot.backupContents?.[backup.path]
    if (backupManagerBusy(snapshot) || Array.isArray(snapshot.backupRemovalPending) || snapshot.removePending !== backup.path
      || loaded === undefined || loaded.loading === true || loaded.error != null || loaded.data == null) return
    if (Array.isArray(snapshot.backups) && !sameBackupVersion(backup, snapshot.backups.find(item => item.path === backup.path))) return
    void actions.removeOne(backup, backupDeletionScopeForFiles(snapshot.removeScope, backupFileOptions(snapshot, [backup.path])))
  }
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
      createElement('span', { className: 'dshsb-itemTitle', title: backup.title, 'data-folded': !expanded && !pending }, backup.title || backup.sessionId || backup.path),
      createElement('div', { className: 'dshsb-record-meta' },
        createElement('span', { className: 'dshsb-itemMeta' }, [formatWhen(backup.createdAt), formatBytes(backup.bytes)].filter(Boolean).join(' · ')),
        !pending ? createElement('button', {
          type: 'button', className: 'dshsb-files-toggle', disabled: busy, title: t('backupFiles.details'),
          'aria-expanded': expanded, 'aria-controls': contentsId,
          onClick: () => { if (!backupManagerBusy(store.getSnapshot())) setExpanded(value => !value) },
        },
          createElement('span', { className: summaryText ? 'dshsb-visually-hidden' : 'dshsb-files-toggle-label' }, t('backupFiles.details')),
          createElement('span', { className: 'dshsb-files-toggle-side' },
            summaryText ? createElement('span', { className: 'dshsb-files-summary' }, summaryText) : null,
            createElement('span', { 'aria-hidden': true }),
          ),
        ) : null,
      ),
      ...notices.map((notice, index) => createElement('p', { key: `backup-notice-${index}`, className: 'dshsb-itemWarn' }, notice)),
      verification?.data ? createElement('div', { className: 'dshsb-backup-verification' },
        createElement('p', { className: verification.data.status === 'invalid' ? 'dshsb-error' : 'dshsb-status', role: verification.data.status === 'invalid' ? 'alert' : 'status' },
          t('verification.summary', { status: t(`verification.${verification.data.status}`), time: formatWhen(verification.data.verifiedAt) })),
        verificationChecks.length + verificationErrors.length > 0 ? createElement('details', { className: 'dshsb-verification-details' },
          createElement('summary', null, t('verification.details', { count: verificationChecks.length + verificationErrors.length })),
          ...verificationChecks.map(([part, check]) => {
            const count = Number.isSafeInteger(check?.count) && check.count >= 0 ? check.count : null
            const skipped = Number.isSafeInteger(check?.skipped) && check.skipped > 0 ? check.skipped : 0
            let status = ['healthy', 'absent', 'limited', 'invalid', 'unverified'].includes(check?.status) ? check.status : 'unverified'
            if (['healthy', 'absent'].includes(status) && skipped > 0) status = 'limited'
            else if (status === 'healthy' && part !== 'logs' && count === 0) status = 'absent'
            return createElement('p', { key: part, className: 'dshsb-itemMeta' },
              t(`verification.part.${part}`), ' · ', t(`verification.${['healthy', 'limited'].includes(status) ? `check.${status}` : status}`),
              count !== null ? ` · ${t('verification.count', { count })}` : '',
              skipped > 0 ? ` · ${t('verification.skipped', { count: skipped })}` : '',
              check?.legacy === true ? ` · ${t('verification.legacy')}` : '',
              check?.reason ? ` · ${check.reason}` : '',
            )
          }),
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
        variant: 'outline',
        disabled: rowActionsBlocked || backup.restorable === false,
        title: backup.restorable === false ? backup.warning || t('dialog.backups.notRestorable') : undefined,
        onClick: restore,
        children: t(restoring ? 'dialog.backups.restoring' : 'dialog.backups.restore'),
      }),
      createElement(Button, {
        key: 'verify', size: 'sm', variant: 'ghost', disabled: rowActionsBlocked,
        onClick: () => { const current = store.getSnapshot(); if (!current.removePending && !Array.isArray(current.backupRemovalPending)) void actions.verifyBackup(backup) },
        children: t(verification?.loading ? 'dialog.backups.verifying' : 'dialog.backups.verify'),
      }),
      createElement(Button, {
        key: 'remove',
        size: 'sm',
        variant: 'ghost',
        title: t('dialog.backups.remove'), 'aria-label': t('dialog.backups.remove'),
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
        children: createElement(IconTrashOutlineRegular, { size: 16, 'aria-hidden': true }),
      }),
    ),
    createElement('div', { id: contentsId, hidden: !expanded && !pending, className: 'dshsb-backup-inline-files' },
      backup.sessionId ? createElement('span', { className: 'dshsb-itemMeta' }, t('cleanup.sessionId', { id: backup.sessionId })) : null,
      createElement('p', { className: 'dshsb-backup-location' },
        t('backupFiles.location'), ' ', createElement('code', null, backup.path)),
      expanded && !pending ? createElement(BackupContents, { contents, backup, mode: 'browse', t, actions }) : null,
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
        createElement('p', { className: 'dshsb-backup-files-note' }, t('backupDeleteScope.removalNotice')),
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

function SessionTrashPanel({ t, actions }) {
  const state = useStore()
  const pending = useRef(false)
  const [listing, setListing] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [feedback, setFeedback] = useState(null)
  const [confirmation, setConfirmation] = useState(null)
  const [selection, setSelection] = useState(new Set())
  const [progress, setProgress] = useState(null)
  const [, tick] = useState(0)
  const [showInterrupted, setShowInterrupted] = useState(null)
  const records = listing?.entries ?? []
  const interrupted = records.filter(entry => entry.state === 'preparing')
  const regular = records.filter(entry => entry.state !== 'preparing')
  const reviewing = interrupted.length > 0 && (showInterrupted ?? !regular.length)
  const groupKey = row => row.interrupted ? row.sessions[0].sessionId + '/' + row.interrupted.digest : row.id
  const entries = reviewing ? interrupted : regular
  const canRemove = entry => entry.state === 'deleted' || entry.state === 'purging'
    || (entry.state === 'preparing' && !!entry.interrupted?.version)
  const eligible = entries.filter(canRemove)
  const selected = eligible.filter(entry => selection.has(entry.id))
  const all = eligible.length > 0 && selected.length === eligible.length
  const batch = Array.isArray(confirmation) ? confirmation : null
  const reviewedGroups = new Map()
  if (reviewing) for (const row of batch ?? entries) {
    const key = groupKey(row)
    if (!reviewedGroups.has(key)) reviewedGroups.set(key, [])
    reviewedGroups.get(key).push(row)
  }
  const visible = reviewing ? [...reviewedGroups.values()].flat() : batch ?? entries
  const sessionCount = rows => reviewing
    ? new Set(rows.flatMap(row => row.sessions.map(session => session.sessionId))).size
    : rows.reduce((total, row) => total + row.sessions.length, 0)
  const entryTitle = entry => entry.sessions[0]?.title || entry.sessions[0]?.sessionId || entry.id
  const entryTime = entry => Number.isFinite(entry.deletedAt) ? formatWhen(entry.deletedAt) : entry.id
  const select = ids => {
    if (pending.current || loading || batch) return
    setConfirmation(null)
    setFeedback(null)
    setSelection(new Set(ids))
  }
  useEffect(() => {
    if (!listing?.entries?.length || typeof window === 'undefined') return
    const timer = window.setInterval(() => tick(n => n + 1), 60_000)
    return () => window.clearInterval(timer)
  }, [listing])
  const refresh = async (retry = new Set()) => {
    setLoading(true)
    setError(null)
    setConfirmation(null)
    setSelection(new Set())
    try {
      const next = await actions.loadSessionTrash()
      setListing(next)
      if (retry.size) setSelection(new Set(next.entries.filter(row => canRemove(row) && retry.has(row.id)).map(row => row.id)))
    } catch (issue) { setError(messageOf(issue)); setListing(null) }
    finally { setLoading(false) }
  }
  useEffect(() => { void refresh() }, [])
  const mutate = async (operation, entry) => {
    if (pending.current || loading || backupManagerBusy(store.getSnapshot())) return
    if (operation === 'batch') {
      if (!batch?.length || batch.length !== selected.length || batch.some((row, i) => row !== selected[i])) return
    } else if (!entry || selected.length || (operation === 'purge' && confirmation !== entry.id)) return
    if (operation === 'restore' && entry.state === 'deleted' && Date.now() >= entry.expiresAt) {
      tick(n => n + 1)
      return
    }
    pending.current = true
    store.set({ trashBusy: true })
    setFeedback(null)
    try {
      if (operation === 'batch') {
        // Each entry owns its snapshots. Keep the reviewed set fixed and let
        // the Host verify every entry separately, even after an earlier error.
        const retry = new Set()
        const warnings = []
        for (const [done, row] of batch.entries()) {
          setProgress({ done, count: batch.length })
          try { await actions.purgeSessionTrash(row.id, row.interrupted?.version) }
          catch (issue) {
            retry.add(row.id)
            const reason = row.interrupted && issue?.status === 409 ? t('trash.interruptedChanged') : trashFailureMessage(issue, t)
            warnings.push([entryTitle(row), entryTime(row), reason].join(' · '))
          }
        }
        setProgress(null)
        setFeedback({ interrupted: reviewing, key: retry.size ? 'trash.batchPartial' : reviewing ? 'trash.interruptedPurged' : 'trash.batchPurged', count: batch.length - retry.size,
          sessions: sessionCount(batch), failed: retry.size, warnings })
        await refresh(retry)
        return
      }
      const purge = operation === 'purge'
      const result = await (purge ? actions.purgeSessionTrash(entry.id) : actions.restoreSessionTrash(entry.id))
      const missing = purge ? [] : entry.sessions.flatMap(session => [...(session.omittedAttachments ?? []), ...(session.omittedGeneratedFiles ?? [])])
      setFeedback({ key: purge ? 'trash.purged' : 'trash.restored', count: entry.sessions.length,
        warnings: [...(result.warnings ?? []), ...(missing.length ? [t('trash.notArchived', { count: missing.length })] : [])] })
      await refresh()
    } catch (issue) {
      await refresh()
      setError(trashFailureMessage(issue, t))
    } finally {
      setProgress(null)
      pending.current = false
      store.set({ trashBusy: false })
    }
  }
  const disabled = loading || backupManagerBusy(state)
  const rowDisabled = disabled || selected.length > 0
  return createElement('section', { id: 'dshsb-backups-trash', className: 'dshsb-cleanup-panel', 'aria-label': t('trash.title'), 'aria-busy': disabled },
    createElement('div', { className: 'dshsb-trash-bar' },
      createElement('p', { className: 'dshsb-backup-files-note' }, t(reviewing ? 'trash.interruptedHint' : 'trash.hint')),
      createElement(Button, { size: 'sm', disabled, onClick: () => { setFeedback(null); void refresh() }, children: t('trash.refresh') })),
    loading ? createElement('p', { role: 'status' }, t('trash.loading')) : null,
    error ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('error.requestFailed', { message: error })) : null,
    feedback ? createElement('div', { role: 'status', className: 'dshsb-status' },
      createElement('p', null, t(feedback.key, { count: feedback.count, sessions: feedback.sessions, failed: feedback.failed })),
      !loading && !feedback.interrupted && interrupted.length && ['trash.purged', 'trash.batchPurged', 'trash.batchPartial'].includes(feedback.key)
        ? createElement('p', null, t('trash.interruptedRemaining', { count: interrupted.length })) : null,
      ...feedback.warnings.map((warning, index) => createElement('p', { key: index, className: 'dshsb-itemWarn' }, warning)),
    ) : null,
    interrupted.length && !batch && !progress ? createElement('div', { className: 'dshsb-trash-tabs' },
      ...[false, true].map(value => createElement('button', { type: 'button', key: String(value), disabled,
        'aria-pressed': reviewing === value, onClick: () => {
          if (disabled || pending.current || reviewing === value) return
          select([])
          setShowInterrupted(value)
        } }, t(value ? 'trash.interruptedTab' : 'trash.regularTab', { count: value ? interrupted.length : regular.length })))) : null,
    listing?.damaged?.length ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('trash.damage', { count: listing.damaged.length })) : null,
    !loading && !error && entries.length === 0 ? createElement('p', { className: 'dshsb-empty' }, t('trash.empty')) : null,
    eligible.length ? createElement('div', { className: 'dshsb-backup-selection dshsb-trash-tools' },
      progress ? createElement('p', { role: 'status', className: 'dshsb-pending' }, t('trash.purgeProgress', progress))
      : batch ? createElement(Fragment, null,
        createElement('p', { role: 'alert', className: 'dshsb-itemWarn' }, t(reviewing ? 'trash.interruptedWarning' : 'trash.batchWarning', { count: batch.length, sessions: sessionCount(batch) })),
        createElement('div', { className: 'dshsb-itemActions' },
          createElement(Button, { size: 'sm', disabled, onClick: () => setConfirmation(null), children: t('dialog.delete.cancel') }),
          createElement(Button, { key: 'confirmBatch', size: 'sm', variant: 'outline', className: 'dshsb-danger', disabled,
            onClick: event => { if (!(event?.detail > 1)) void mutate('batch') }, children: t('trash.confirmSelected', { count: batch.length }) })))
      : createElement(Fragment, null,
        createElement('label', { className: 'dshsb-backup-select-all' },
          createElement('input', { type: 'checkbox', name: 'trashSelectAll', checked: all, disabled,
            ref: node => { if (node) node.indeterminate = !all && selected.length > 0 },
            onChange: () => select(all ? [] : eligible.map(row => row.id)) }), t('dialog.backups.selectAll')),
        createElement('p', { className: 'dshsb-backup-selected-count', 'aria-live': 'polite' }, selected.length
          ? t('trash.selected', { count: selected.length, sessions: sessionCount(selected) }) : t('trash.selectable', { count: eligible.length })),
        selected.length ? createElement('div', { className: 'dshsb-itemActions' },
          createElement(Button, { size: 'sm', disabled, onClick: () => select([]), children: t('dialog.backups.clearSelection') }),
          createElement(Button, { key: 'purgeSelected', size: 'sm', variant: 'outline', className: 'dshsb-danger', disabled,
            onClick: event => {
              if (pending.current || disabled) return
              setFeedback(null)
              setConfirmation(selected)
              event?.currentTarget?.closest('.dshsb-cleanup')?.scrollTo({ top: 0 })
            }, children: t(reviewing ? 'trash.interruptedPurge' : 'trash.purgeSelected') })) : null)) : null,
    createElement('ul', { className: 'dshsb-list' }, ...visible.map(entry => {
      const omitted = entry.sessions.flatMap(session => [...(session.omittedAttachments ?? []), ...(session.omittedGeneratedFiles ?? [])])
      const expired = Number.isFinite(entry.expiresAt) && Date.now() >= entry.expiresAt
      const restored = entry.state === 'restored'
      const canRestore = (entry.state === 'deleted' && !expired) || (restored && !entry.restoreComplete)
      const canPurge = canRemove(entry)
      const confirming = confirmation === entry.id && canPurge
      const days = Math.ceil((entry.expiresAt - Date.now()) / 86_400_000)
      const checked = canPurge && selection.has(entry.id)
      const checkbox = createElement('label', { className: 'dshsb-backup-check' },
          createElement('input', { type: 'checkbox', name: 'trashSelection', value: entry.id, 'aria-label': t('trash.selectEntry', { title: entryTitle(entry), time: entryTime(entry) }),
            checked, disabled: disabled || !!batch || !canPurge,
            onChange: () => select(checked ? [...selection].filter(id => id !== entry.id) : [...selection, entry.id]) }))
      const rowProps = { key: entry.id, className: 'dshsb-item dshsb-backup-row dshsb-trash-entry', 'data-selected': checked || undefined }
      if (reviewing) {
        const log = entry.interrupted
        const members = reviewedGroups.get(groupKey(entry))
        return createElement(Fragment, { key: entry.id },
          members[0] === entry ? createElement('li', { className: 'dshsb-interrupted-group' },
            createElement('strong', null, entryTitle(entry)),
            members.length > 1 ? createElement('span', { className: 'dshsb-trash-badge' },
              t('trash.interruptedGroup', { count: members.length, size: formatBytes(log.bytes * members.length) })) : null) : null,
          createElement('li', rowProps, checkbox, createElement('div', { className: 'dshsb-itemMain' },
            createElement('div', { className: 'dshsb-trash-bar' },
              createElement('code', { title: entry.id }, entry.id.slice(0, 8)),
              log ? t('trash.interruptedLog', { size: formatBytes(log.bytes) }) : null),
            log ? createElement(TrashPathActions, { t, compact: true, path: log.file, desktop: listing.desktop, target: 'item',
              reveal: () => actions.revealInterrupted(entry.id, log.version) }) : createElement('details', { className: 'dshsb-itemWarn' },
              createElement('summary', null, t('trash.interruptedUnavailable')),
              ...(entry.warnings ?? []).map((warning, i) => createElement('p', { key: i }, warning))))))
      }
      return createElement('li', rowProps, checkbox,
        createElement('div', { className: 'dshsb-itemMain' },
          omitted.length ? createElement('details', { className: 'dshsb-itemWarn' },
            createElement('summary', null, t('trash.notArchived', { count: omitted.length })),
            ...omitted.map(({ path, name, category }, i) => createElement('code', { key: i, className: 'dshsb-impact-path' }, category === 'attachments' ? [t('trash.attachments'), name, path].filter(Boolean).join(' · ') : path))) : null,
          createElement('div', { className: 'dshsb-trash-bar' },
            createElement('ul', null, ...entry.sessions.map(session => createElement('li', { key: session.sessionId },
              ['subagent', 'side'].includes(session.origin) ? t('trash.' + session.origin) + ' · ' : null, session.title || session.sessionId))),
            entry.state === 'deleted' && days > 0 ? createElement('span', { className: 'dshsb-trash-badge', 'data-soon': days === 1 },
              t(days === 1 ? 'trash.soon' : 'trash.remaining', { count: days })) : null),
          createElement('p', null, entry.scope === 'session' ? t('trash.session') : t('trash.scopeSummary', { category: t('trash.' + entry.scope) }),
            entry.generatedCount ? ' · ' + t('trash.movedCount', { count: entry.generatedCount }) : null),
          createElement('div', { className: 'dshsb-trash-bar' },
            Number.isFinite(entry.deletedAt) ? createElement('span', null, t('trash.deletedAt', { time: formatWhen(entry.deletedAt) })) : null,
            Number.isFinite(entry.expiresAt) ? createElement('span', null, t('trash.expiresAt', { time: formatWhen(entry.expiresAt) })) : null),
          !canRestore && !entry.restoreComplete ? createElement('p', { className: 'dshsb-itemWarn' }, t(expired ? 'trash.expired' : 'trash.unavailable')) : null,
          ...(entry.warnings ?? []).map((warning, index) => createElement('p', { key: index, className: 'dshsb-itemWarn' }, warning)),
          confirming ? createElement('p', { role: 'alert', className: 'dshsb-itemWarn' }, t('trash.purgeWarning', { count: entry.sessions.length })) : null,
        ),
        batch ? null : createElement('div', { className: 'dshsb-itemActions' },
          confirming ? createElement(Button, { size: 'sm', disabled, onClick: () => setConfirmation(null), children: t('dialog.delete.cancel') })
            : canRestore ? createElement(Button, { size: 'sm', variant: 'primary', disabled: rowDisabled, onClick: () => void mutate('restore', entry), children: t(restored ? 'trash.resumeRestore' : 'trash.restore') }) : null,
          canPurge ? createElement(Button, { size: 'sm', variant: confirming ? 'outline' : 'ghost', 'data-confirming': confirming, className: 'dshsb-danger', disabled: rowDisabled,
            onClick: () => confirming ? void mutate('purge', entry) : setConfirmation(entry.id), children: t(confirming ? 'trash.confirmPurge' : 'trash.purge'),
          }) : null,
        ),
      )
    })),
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
  }, [open, view])
  const rows = visibleBackups(state).map((backup) =>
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
      state.backupsLoading ? t('dialog.backups.loading') : t(state.backupQuery.trim() ? 'library.noMatch' : 'dialog.backups.empty'),
    )
  } else {
    body = createElement('ul', { className: 'dshsb-list dshsb-records' }, ...rows)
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
        ...[['backups', 'dialog.backups.viewBackups'], ['operations', 'dialog.backups.viewOperations'], ['trash', 'library.trash']].map(([option, label]) => createElement('button', {
          type: 'button', key: option, className: 'dshsb-cleanup-view', disabled: busy,
          'aria-pressed': view === option, 'aria-controls': `dshsb-backups-${option}`,
          onClick: event => {
            store.setBackupView(option)
            event?.currentTarget.closest('.dshsb-cleanup')?.scrollTo({ top: 0 })
          },
        }, t(label))),
      ),
      ...operationWarningsOf(state).map(warning => createElement('p', {
        key: `recording-${warning.id}`, className: 'dshsb-status', role: 'status',
      }, t('operations.recordingWarning', warning))),
      open && view === 'trash' ? createElement(SessionTrashPanel, { t, actions }) : null,
      createElement('section', { id: 'dshsb-backups-backups', className: 'dshsb-cleanup-panel', hidden: view !== 'backups', 'aria-label': t('dialog.backups.viewBackups') },
      createElement('div', { key: 'backup-status', role: 'status', 'aria-atomic': true },
        feedback ? createElement(Fragment, null,
          createElement('p', { className: 'dshsb-status' }, t(feedback.key, feedback.params ?? {})),
          feedback.warning && !operationWarningsOf(state).some(warning => warning.id === feedback.operationId && warning.message === feedback.warning)
            ? createElement('p', { className: 'dshsb-itemWarn' }, t('operations.recordingWarning', { id: feedback.operationId, message: feedback.warning })) : null,
          ...details.map((detail, index) => createElement('p', {
            key: `backup-detail-${index}`,
            className: ['status.attachmentsFailed', 'status.artifactsFailed', 'status.previewsFailed', 'status.backupCleanupWarning'].includes(detail?.key) ? 'dshsb-error' : 'dshsb-status',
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
      createElement('div', { className: 'dshsb-record-tools' },
        createElement('input', { type: 'search', className: 'dshsb-search', value: state.backupQuery,
          placeholder: t('library.search'), 'aria-label': t('library.search'),
          disabled: busy || state.removePending !== null || state.backupRemovalPending !== null,
          onChange: event => store.setBackupQuery(event.target.value) }),
        createElement('p', { className: 'dshsb-visually-hidden', role: 'status', 'aria-live': 'polite', 'aria-atomic': true },
          state.backupHealthLoading ? t('dialog.backups.healthScanning')
            : scan && !scan.error ? t('dialog.backups.healthAnnounced', {
              status: t('dialog.backups.healthStatus.' + scan.status), count: scan.summary?.discovered ?? 0,
            }) : ''),
        createElement(Button, { key: 'health-scan', size: 'sm', disabled: busy || state.backupsLoading,
          onClick: () => void actions.scanBackupLibrary(),
          children: t(state.backupHealthLoading ? 'dialog.backups.healthScanning' : 'dialog.backups.healthScan') }),
        createElement('button', {
          type: 'button', className: 'dshsb-files-toggle', disabled: busy || state.removePending !== null || state.backupRemovalPending !== null,
          'aria-expanded': state.backupFilesExpanded, 'aria-controls': 'dshsb-associated-files-content',
          onClick: () => store.setBackupFilesExpanded(!store.getSnapshot().backupFilesExpanded),
        }, t('cleanup.manageFiles'), createElement('span', { 'aria-hidden': true }, state.backupFilesExpanded ? '−' : '+')),
      ),
      open && cleanupFileViewActive(state) ? createElement('section', { className: 'dshsb-associated-files', id: 'dshsb-associated-files-content', 'aria-label': t('cleanup.manageFiles') },
        createElement('p', { className: 'dshsb-backup-files-note' }, t('cleanup.manageFilesHint')),
        createElement(CleanupFileInventory, { revision: state.cleanupFileRevision, t, actions }),
      ) : null,
      createElement(BackupHealthPanel, { t }),
      view === 'backups' && (rows.length > 0 || state.backupBatchBusy || state.backupBatchResult) ? createElement(BackupSelectionToolbar, { t, actions }) : null,
      view === 'backups' ? createElement(BackupRemovalConfirmation, { t, actions }) : null,
      createElement('div', { 'aria-busy': busy || state.backupsLoading }, body),
      createElement('details', { className: 'dshsb-cleanup-rules' },
        createElement('summary', null, t('library.guide')),
        createElement('p', null, t('dialog.backups.healthNote')),
        createElement('p', null, t('backupFiles.listHint')),
      ),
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
  const [visible, setVisible] = useState({ attachments: 50, generated: 50, other: 50 })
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
        setVisible({ attachments: 50, generated: 50, other: 50 })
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
      ...['attachments', 'generated', 'other'].map(category => {
        const groupFiles = files.filter(file => sessionFileGroup(file.source) === category)
        if (groupFiles.length === 0) return null
        const label = t(`backupFiles.group.${category}`)
        return createElement('section', { key: category, className: 'dshsb-file-group', 'data-file-group': category, 'aria-label': label },
          createElement('h4', { className: 'dshsb-file-group-title' }, `${label} · ${groupFiles.length}`),
          category === 'attachments' ? createElement('p', { className: 'dshsb-files-note' }, t('backupFiles.uploadHint')) : null,
          createElement('ul', { className: 'dshsb-file-records' },
            ...groupFiles.slice(0, visible[category]).map(file => createElement('li', { key: `${file.source}:${file.id}`, className: 'dshsb-file-record' },
              createElement('h5', null, createElement('label', { className: 'dshsb-file-selection' },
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
              createElement('p', { className: 'dshsb-file-state' },
                ['directory', 'generated-directory'].includes(file.kind) ? `${t('backupFiles.kind.directory')} · ` : '',
                `${formatBytes(file.bytes)} · ${t(`cleanup.fileStatus.${statuses.includes(file.status) ? file.status : 'unknown'}`)}`),
              file.reason ? createElement('details', { className: 'dshsb-file-diagnostics' },
                createElement('summary', null, t('cleanup.fileDiagnostics')),
                createElement('p', { className: ['unsafe', 'unverified'].includes(file.status) ? 'dshsb-error' : 'dshsb-files-note' }, file.reason),
              ) : null,
              ...(file.paths ?? []).map(path => createElement(CleanupFilePath, { key: path, file, path, sessionId: group.sessionId, desktop, t, actions })),
            )),
          ),
          groupFiles.length > visible[category] ? createElement('button', {
            type: 'button', className: 'dshsb-file-button', onClick: () => setVisible(value => ({ ...value, [category]: value[category] + 50 })),
          }, t('cleanup.filesMore', { count: groupFiles.length - visible[category] })) : null,
        )
      }),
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
  const issues = [...new Map((payload?.errors ?? [])
    .map(issue => ({ ...issue, source: issue.source === 'deliveries' ? 'delivered' : issue.source }))
    .map(issue => [`${issue.source}:${issue.sessionId}`, issue])).values()]
  // Upload copies are verified per session only when a preview is built; their
  // declared totals are not removable counts, but still enable "all" so the
  // Host can resolve the eligible subset.
  const total = (payload?.groups ?? []).reduce((sum, group) => sum + Math.max(
    group.removable ?? (group.artifacts ?? 0) + (group.attachments ?? 0),
    group.attachments ?? 0,
  ), 0)
  const removalBlocked = issues.some(issue => issue.source !== 'delivered')
  const removalSummary = cleanupSummary(Array.isArray(state.cleanupRemovalResult?.results) ? state.cleanupRemovalResult.results : [])
  const protectedNotices = artifactCleanupDetails(state.cleanupRemovalResult ? [state.cleanupRemovalResult] : [])
    .filter(detail => ['status.artifactsShared', 'status.artifactsInput'].includes(detail.key))
  const protectedCount = protectedNotices.reduce((sum, detail) => sum + detail.params.count, 0)
  const otherRemovalRetained = Math.max(0, (state.cleanupRemovalResult?.retained ?? 0) - protectedCount)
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
    ...[['delivered', 'cleanup.deliveredErrors']].map(([source, key]) => {
      const failures = issues.filter(issue => issue.source === source)
      return failures.length ? createElement('section', { key, role: 'alert', className: 'dshsb-error' },
        createElement('p', null, t(key, { count: failures.length })),
        ...failures.map((issue, index) => createElement('p', { key: index }, t('cleanup.pendingError', { sessionId: issue.sessionId, reason: issue.reason }))),
      ) : null
    }),
    payload ? createElement('p', { className: 'dshsb-files-note' }, t(payload.desktop?.available ? 'cleanup.openHost' : 'cleanup.openUnavailable', { name: payload.desktop?.name ?? '' })) : null,
     state.cleanupRemovalError ? createElement('p', { role: 'alert', className: 'dshsb-error' }, t('cleanup.removeError', { message: state.cleanupRemovalError })) : null,
     state.cleanupRemovalResult ? createElement('section', { className: 'dshsb-file-state', 'aria-label': t('cleanup.removeResult') },
       createElement('strong', null, t('cleanup.removeResult')),
        state.cleanupRemovalResult.removed > 0 ? createElement('p', null, t('cleanup.removeResultRemoved', { count: state.cleanupRemovalResult.removed, bytes: formatBytes(state.cleanupRemovalResult.bytes) })) : null,
          otherRemovalRetained > 0 ? createElement('p', null, t('cleanup.removeResultRetained', { count: otherRemovalRetained })) : null,
          ...protectedNotices.map(detail => createElement('p', { key: detail.key, role: 'status' }, t(detail.key, detail.params))),
         removalSummary.missing > 0 ? createElement('p', null, t('cleanup.removeResultMissing', { count: removalSummary.missing })) : null,
         removalSummary.deferred > removalSummary.restartRequired ? createElement('p', null, t('status.attachmentsDeferred', { count: removalSummary.deferred - removalSummary.restartRequired })) : null,
         removalSummary.restartRequired > 0 ? createElement('p', null, t('status.attachmentsRestartRequired', { count: removalSummary.restartRequired })) : null,
        ...previewCleanupDetails((state.cleanupRemovalResult.results ?? []).map(result => result.previews)).map((detail, index) => createElement('p', {
          key: `preview-result-${index}`, role: detail.key === 'status.previewsFailed' ? 'alert' : 'status',
          className: detail.key === 'status.previewsFailed' ? 'dshsb-error' : undefined,
        }, t(detail.key, detail.params ?? {}))),
       Array.isArray(state.cleanupRemovalResult.failed) && state.cleanupRemovalResult.failed.length > 0 ? createElement(Fragment, null,
         createElement('p', { className: 'dshsb-error' }, t('cleanup.removeResultFailed', { count: state.cleanupRemovalResult.failed.length })),
         ...state.cleanupRemovalResult.failed.map((failure, index) => createElement('p', { key: `remove-failure-${index}`, className: 'dshsb-error' }, t('cleanup.removeResultFailure', { id: failure.id ?? failure.sessionId ?? 'unknown', reason: failure.reason ?? failure.code ?? 'Unknown error' }))),
         createElement('p', null, t('cleanup.removeResultRetry')),
        ) : state.cleanupRemovalResult.removed === 0 && state.cleanupRemovalResult.retained === 0 && removalSummary.missing === 0 && removalSummary.deferred === 0 && removalSummary.restartRequired === 0 ? createElement('p', null, t('cleanup.removeResultEmpty')) : null,
     ) : null,

    !error && payload?.groups.length === 0 && issues.length === 0 ? createElement('p', { className: 'dshsb-files-note' }, t('cleanup.filesEmpty')) : null,
    ...(payload?.groups ?? []).map(group => createElement(CleanupSessionFiles, { key: group.sessionId, revision: payload, detailRevision: revision, group, desktop: payload.desktop, t, actions })),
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
  const shared = state.error?.key === 'trash.shared'
  const retry = () => {
    const { trashRetry } = store.getSnapshot()
    if (!trashRetry || backupManagerBusy(store.getSnapshot())) return
    store.set({ error: null, status: null })
    if (trashRetry.request) store.openDeleteOne(trashRetry.request.sessionId, trashRetry.request.displayTitle)
    else {
      store.set({ ids: trashRetry.ids })
      store.openDialog('confirmDelete')
    }
  }
  const details = Array.isArray(state.error?.details)
    ? state.error.details
    : state.error?.details == null ? [] : [state.error.details]
  return createElement(Modal, {
    open,
    onClose: () => store.dismissError(),
    title: t(shared ? 'trash.conflictTitle' : 'error.title'),
    tone: shared ? 'warning' : undefined,
    className: shared ? 'dshsb-trash-dialog' : undefined,
    contentClassName: shared ? 'dshsb-trash-content' : undefined,
    closeLabel: t('dialog.close'),
    children: createElement(Fragment, null,
      createElement('p', null, state.error === null ? '' : t(state.error.key, state.error.params ?? {})),
      state.error && state.operationFailureId ? createElement('p', { className: 'dshsb-status' }, t('operations.failureId', { id: state.operationFailureId })) : null,
      ...trashDetailRows(details, shared, t),
      shared ? createElement('p', { className: 'dshsb-itemMeta' }, t('trash.conflictHint')) : null,
    ),
    footer: shared && state.trashRetry ? createElement(Fragment, null,
      createElement(Button, { variant: 'outline', onClick: () => store.dismissError(), children: t('dialog.close') }),
      createElement(Button, { variant: 'primary', onClick: retry, children: t('trash.adjust') }))
      : createElement(Button, { variant: 'primary', onClick: () => store.dismissError(), children: t('error.dismiss') }),
  })
}

/** `shell.overlay`: the dialogs, so they survive a collapsed sidebar. */
function BackupOverlay({ t, actions }) {
  const state = useStore()
  return createElement(
    Fragment,
    null,
    createElement(OperationNotice, { t }),
    createElement(DeleteOneDialog, { t, actions, open: state.dialog === 'deleteOne' }),
    createElement(ConfirmDeleteDialog, { t, actions, open: state.dialog === 'confirmDelete' }),
    createElement(BackupsDialog, { t, actions, open: state.dialog === 'backups' }),
    createElement(CleanupRemovalDialog, { t, actions, open: cleanupFileViewActive(state) }),
    createElement(ErrorDialog, { t, open: state.error !== null }),
  )
}

/** `sidebar.workspaces.session.menu.item`: the permanent-delete row. Same id as
 * the kernel's built-in row, so on kernels that still ship it (local alpha.3)
 * this entry shadows theirs at a lower priority and exactly one row renders;
 * on upstream rc.2 (no built-in delete row) it is simply the delete row. */
function DeleteMenuRow({ sessionId, displayTitle, t, useMenuOpenState }) {
  const state = useStore()
  // The slot injects this hook exactly as it does the kernel's own row (both
  // alpha.3 and rc.2 declare it), so it is called unconditionally.
  const [, setMenuOpen] = useMenuOpenState()
  return createElement(MenuItemButton, {
    danger: true,
    disabled: backupManagerBusy(state),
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
  const comparison = useTrashComparison(open, [request?.sessionId], actions)
  const pending = useRef(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState(null)
  const [selection, setSelection] = useState({})
  const reviewing = trashReviewBlocked(comparison, selection)
  const second = comparison.confirmation
  useEffect(() => {
    setError(null)
    setSelection(open && request && state.trashRetry?.request?.sessionId === request.sessionId ? state.trashRetry.selection : {})
    if (open && state.trashRetry?.selection?.generatedIds) comparison.refresh()
    if (open && state.trashRetry) store.set({ trashRetry: null })
  }, [request?.sessionId, open])
  if (request === null || request === undefined) return null
  const busy = Array.isArray(request.activity) && request.activity.length > 0
  const close = () => {
    if (pending.current || deleting) return
    store.closeDeleteOne()
  }
  const confirm = () => {
    const snapshot = store.getSnapshot()
    if (pending.current || deleting || reviewing || backupManagerBusy(snapshot) || snapshot.deleteReq !== request || snapshot.dialog !== 'deleteOne') return
    pending.current = true
    setDeleting(true)
    setError(null)
    actions
      .moveSessionsToTrash([request.sessionId], {
        ...trashSubmission(comparison, selection),
        ...(busy ? { stopActivity: true } : {}),
      })
      .then((result) => {
        pending.current = false
        setDeleting(false)
        if (result?.confirmation) return comparison.setConfirmation(result.confirmation)
        if (result === null) return
        if (store.getSnapshot().deleteReq === request) store.closeDeleteOne()
        store.setStatus({
          key: 'trash.deleted', params: { count: result.sessionIds?.length ?? 1 }, details: result.warnings,
        })
      })
      .catch((reason) => {
        pending.current = false
        setDeleting(false)
        if (store.getSnapshot().deleteReq !== request) return
        if (second) comparison.setConfirmation(null)
        if (comparison.showIncomplete(reason)) return
        const cause = reason?.cause ?? reason
        const conflicts = trashConflictDetails(reason, t)
        if (conflicts !== null) {
          store.closeDeleteOne()
          store.set({ trashRetry: { request, selection } })
          store.fail({ key: 'trash.shared', details: conflicts })
          return
        }
        if (cause?.code === 'session-backup/trash-list-changed') {
          comparison.refresh()
          setError({ sessionId: request.sessionId, message: t('trash.changed') })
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
          message: cause?.code === 'workspace/session-active' ? t('deleteOne.leaseBusy') : trashFailureMessage(reason, t),
        })
      })
  }
  const visibleError = error?.sessionId === request.sessionId ? error.message : null
  return createElement(Modal, {
    open: open === true,
    onClose: close,
    title: t(second?.confirmShared ? 'trash.conflictTitle' : second ? 'trash.confirmStep' : busy ? 'deleteOne.stopTitle' : 'deleteOne.title'),
    description: t(comparison.data?.lossReview ? 'trash.lossDesc' : 'deleteOne.desc'),
    className: comparison.expanded ? 'dshsb-trash-dialog dshsb-wide' : 'dshsb-trash-dialog',
    contentClassName: 'dshsb-trash-content',
    tone: busy || second?.confirmShared ? 'warning' : undefined,
    closeLabel: t('dialog.close'),
    footer: createElement(
      Fragment,
      null,
      second ? null : createElement(TrashShortcut, { t, disabled: deleting }),
      createElement(Button, { key: 'cancel', variant: 'outline', disabled: deleting, onClick: second ? () => comparison.setConfirmation(null) : close, 'data-modal-autofocus': true, children: t(second?.confirmShared ? 'trash.adjust' : second ? 'trash.back' : 'dialog.delete.cancel') }),
      createElement(Button, {
        key: second?.confirmShared ? 'reviewed' : 'confirm',
        variant: busy ? 'outline' : 'primary',
        className: busy ? 'dshsb-danger' : undefined,
        disabled: deleting || reviewing || backupManagerBusy(state),
        onClick: event => { if (!(second && event?.detail > 1)) confirm() },
        children: t(second?.confirmShared ? 'trash.moveAnyway' : second ? 'trash.confirmMove' : busy ? 'deleteOne.stopAction' : comparison.data?.lossReview ? 'trash.continueMove' : 'deleteOne.action'),
      }),
    ),
    children: createElement(
      Fragment,
      null,
      deleting ? createElement('div', { className: 'dshsb-pending', role: 'status' }, t(busy ? 'deleteOne.pending' : 'trash.deleting')) : null,
      visibleError !== null ? createElement('div', { className: 'dshsb-error', role: 'alert' }, visibleError) : null,
      busy ? createElement('p', { className: 'dshsb-itemWarn' }, t('trash.stopHint')) : null,
      createElement(TrashFileOptions, { t, selection, onChange: setSelection, disabled: deleting, comparison, title: request.displayTitle || request.sessionId }),
      busy
        ? createElement(
            'ul',
            { className: 'dshsb-activity', 'aria-label': t('deleteOne.activity') },
            ...request.activity.map((entry, index) =>
              createElement('li', { key: `${entry.kind}-${String(index)}` }, activityLineOf(entry)),
            ),
          )
        : null,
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
  const actions = createActions()
  injectStyles()
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-backup: locale')
  ctx.slots.inject('sidebar.workspaces.session.row.action', () =>
    ctx.slots.register({ name: 'sidebar.workspaces.session.row.action', id: 'session-backup', order: 20, locale: NS }, RowSelectCheckbox),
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
