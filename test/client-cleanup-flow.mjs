/** Exercise actual Client actions and control callbacks without a running profile. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Script, createContext } from 'node:vm'
import { webcrypto } from 'node:crypto'
import test from 'node:test'

const source = await readFile(new URL('../src/client.mjs', import.meta.url), 'utf8')
const stylesheet = source.match(/^const CSS = `([\s\S]*?)`/m)?.[1] ?? ''
function declaration(name) {
  const match = source.match(new RegExp(`^function ${name}\\([^\\n]*\\) \\{\\r?\\n[\\s\\S]*?^\\}`, 'm'))
  assert.ok(match, `Actual ${name} source must be present`)
  return match[0]
}
const plain = value => structuredClone(value)
function fixture(respond, lookupGroup = ids => ({ sessionIds: [...ids].sort(), children: [] })) {
  const requests = []
  const wireRequests = []
  const refreshes = []
  const clipboard = []
  const hookStates = new Map()
  let currentHooks
  let store
  const context = createContext({
    DELETION_SCOPES: ['session', 'generated', 'attachments', 'all'],
    normalizedDeletionScope: value => ['session', 'generated', 'attachments', 'all'].includes(value) ? value : 'session',
    call: async (action, body) => {
      if (action === 'trash-group') return lookupGroup(plain(body.sessionIds))
      const copied = plain(body)
      wireRequests.push({ action, body: copied })
      // Operation metadata is asserted separately from the established scope contracts.
      const domain = copied && Object.hasOwn(copied, 'operationId') ? { ...copied } : copied
      if (domain && Object.hasOwn(domain, 'operationId') && ['create', 'delete', 'restore', 'remove'].includes(action)) delete domain.operationId
      requests.push({ action, body: domain })
      return await respond(action, body)
    },
    messageOf: error => String(error?.message ?? error),
    useStore: () => store.getSnapshot(),
    useState: initial => {
      const hooks = currentHooks
      const index = hooks.cursor++
      if (!(index in hooks.values)) hooks.values[index] = initial
      return [hooks.values[index], value => {
        hooks.values[index] = typeof value === 'function' ? value(hooks.values[index]) : value
      }]
    },
    useRef: initial => {
      const hooks = currentHooks
      const index = hooks.cursor++
      if (!(index in hooks.values)) hooks.values[index] = { current: initial }
      return hooks.values[index]
    },
    useEffect: (effect, dependencies) => {
      const hooks = currentHooks
      const index = hooks.cursor++
      const previous = hooks.values[index]
      if (!previous || dependencies.some((value, i) => value !== previous[i])) hooks.effects.push(effect)
      hooks.values[index] = dependencies
    },
    refreshList: () => refreshes.push('refreshList'),
    leaveIfCurrent: id => refreshes.push(id),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'Fragment', Modal: 'Modal', Button: 'Button', Checkbox: 'Checkbox', MenuItemButton: 'MenuItemButton',
    IconArchiveOutlineRegular: 'Archive', IconCheckOutlineRegular: 'Check', IconTrashOutlineRegular: 'Trash', CleanupFileInventory: 'CleanupFileInventory',
    CleanupFilePath: 'CleanupFilePath', CleanupSessionFiles: 'CleanupSessionFiles', OperationHistory: 'OperationHistory',
    navigator: { clipboard: { writeText: async text => clipboard.push(text) } },
    crypto: webcrypto,
    URLSearchParams,
  })
  context.DeleteScopeOptions = new Script(`${declaration('DeleteScopeOptions')}\nDeleteScopeOptions`).runInContext(context)
  for (const name of ['visibleBackups', 'backupManagerBusy', 'sameBackupVersion', 'absoluteBackupPath', 'backupRemovalReceipt', 'recordingWarningOf', 'operationWarningsOf', 'cleanupFileViewActive', 'sessionFileGroup']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  for (const name of ['deletionFeedback', 'formatBytes', 'backupFileOptions', 'backupFileSummaryText', 'backupDeletionScopeForFiles']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  store = new Script(`${declaration('createStore')}\ncreateStore()`).runInContext(context)
  context.store = store
  context.BackupContents = new Script(`${declaration('BackupContents')}\nBackupContents`).runInContext(context)
  context.BackupFileActions = new Script(`${declaration('BackupFileActions')}\nBackupFileActions`).runInContext(context)
  context.BackupsDialog = new Script(`${declaration('BackupsDialog')}\nBackupsDialog`).runInContext(context)
  context.BackupHealthPanel = new Script(`${declaration('BackupHealthPanel')}\nBackupHealthPanel`).runInContext(context)
  context.OperationHistory = new Script(`${declaration('OperationHistory')}\nOperationHistory`).runInContext(context)
  context.BackupRow = new Script(`${declaration('BackupRow')}\nBackupRow`).runInContext(context)
  for (const name of ['BackupSelectionToolbar', 'BackupRemovalConfirmation', 'useTrashComparison', 'trashChoices', 'trashSubmission', 'trashReviewBlocked', 'trashIcon', 'trashImageLabel', 'TrashPathActions', 'TrashCompareColumns', 'TrashShortcut', 'TrashFileOptions', 'trashFailureMessage', 'trashFilesystemMessage', 'trashConflictDetails', 'trashDetailRows', 'SessionTrashPanel']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  for (const name of ['cleanupFileKey', 'cleanupFileSelectable', 'cleanupGroupFingerprint', 'busyActivityOf', 'activityLineOf', 'formatBytes', 'formatWhen', 'cleanupSummary', 'artifactCleanupDetails', 'attachmentCleanupDetails', 'previewCleanupDetails']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  const actions = new Script(`${declaration('createActions')}\ncreateActions({})`).runInContext(context)
  const render = (name, runEffects = false, hookKey = name) => {
    const component = new Script(`${declaration(name)}\n${name}`).runInContext(context)
    return props => {
      if (!hookStates.has(hookKey)) hookStates.set(hookKey, { values: [], cursor: 0, effects: [] })
      currentHooks = hookStates.get(hookKey)
      currentHooks.cursor = 0
      currentHooks.effects = []
      const tree = component(props)
      if (runEffects) for (const effect of currentHooks.effects) effect()
      return tree
    }
  }
  return { actions, store, requests, wireRequests, refreshes, clipboard, render, state: () => plain(store.getSnapshot()), set: store.set, context }
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  return tree == null || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)]
}
function textOf(tree) {
  if (tree == null) return ''
  if (typeof tree !== 'object') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOf).join(' ')
  return textOf(tree.children.length > 0 ? tree.children : tree.props.children)
}
const translate = (key, params = {}) => `${key} ${JSON.stringify(params)}`
function translationFor(name) {
  const block = source.match(/^const (?:zh|en) = \{[\s\S]*?^\}/gm)?.find(value => value.startsWith('const ' + name + ' = '))
  assert.ok(block)
  const messages = new Script(`${block}\n${name}`).runInNewContext()
  return (key, params = {}) => {
    assert.ok(Object.hasOwn(messages, key), `Translation ${name}.${key} must exist`)
    return messages[key].replace(/\{(\w+)\}/g, (_, parameter) => String(params[parameter] ?? `{${parameter}}`))
  }
}
const sampleBackupContents = {
  available: true,
  declared: { generated: true, artifacts: true, attachments: true },
  counts: { generated: 1, artifacts: 1, attachments: 1 },
  items: [
    { id: 'generated:1', category: 'generated', kind: 'file', names: ['report.txt'], bytes: 32, included: true },
    { id: 'artifacts:1', category: 'artifacts', kind: 'artifact', names: ['registered.txt'], bytes: 64, included: true },
    { id: 'attachments:1', category: 'attachments', kind: 'file', names: ['upload.txt'], bytes: 128, included: true },
  ],
  truncated: false,
}
function seedBackupContents(f, backups, contents = sampleBackupContents) {
  f.set({ backupContents: Object.fromEntries(backups.map(backup => [backup.path, { loading: false, data: contents, error: null }])) })
}
function withoutOperationId(value) {
  const copy = plain(value)
  if (copy && typeof copy === 'object') delete copy.operationId
  return copy
}
const flush = () => new Promise(resolve => setImmediate(resolve))
function confirmButton(dialog) {
  return nodes(dialog.props.footer).find(node => node.props.key === 'confirm')
}

function backupContentsWith(items = [], extra = {}) {
  const counts = { generated: 0, artifacts: 0, attachments: 0 }
  const includedCounts = { ...counts }
  for (const item of items) {
    counts[item.category] += 1
    if (item.included === true) includedCounts[item.category] += 1
  }
  return { available: true, declared: { generated: true, artifacts: true, attachments: true },
    counts, includedCounts, items, truncated: false, ...extra }
}

function backupItem(category, included = true, kind = 'file') {
  return { id: `${category}:1`, category, included, kind, names: [`${category}.txt`], bytes: 10 }
}

function batchRemovalResponse(body, result = {}) {
  return { items: body.items.map(({ path, operationId }) => ({ path, operationId, success: true, result: { path, ...result } })) }
}

test('backup cleanup choices use included contents and distinguish empty, skipped, and unknown manifests', () => {
  const f = fixture(async () => ({}))
  const path = 'session-contents/backup'
  const options = data => plain(f.context.backupFileOptions({ backupContents: {
    [path]: { loading: false, error: null, data },
  } }, [path]))
  const empty = { attachments: { count: 0, unknown: false }, generated: { count: 0, unknown: false } }
  assert.deepEqual(options(backupContentsWith()), empty)
  assert.deepEqual(options(backupContentsWith([backupItem('generated', false), backupItem('artifacts', false)])), empty,
    'entries skipped during backup do not become optional source-cleanup candidates')
  assert.deepEqual(options(backupContentsWith([backupItem('attachments')])), {
    attachments: { count: 1, unknown: false }, generated: { count: 0, unknown: false },
  })
  assert.deepEqual(options(backupContentsWith([backupItem('artifacts'), backupItem('generated', true, 'directory')])), {
    attachments: { count: 0, unknown: false }, generated: { count: 2, unknown: false },
  }, 'registered objects and owned directories share the generated-content choice')
  const legacy = options({ available: false, declared: { generated: false, artifacts: false, attachments: false }, items: [] })
  assert.equal(legacy.attachments.unknown, true)
  assert.equal(legacy.generated.unknown, true)
  const partial = options(backupContentsWith([], { declared: { generated: true, artifacts: false, attachments: true } }))
  assert.equal(partial.generated.unknown, true)
  assert.equal(partial.attachments.unknown, false)
  for (const entry of [undefined, { loading: true }, { loading: false, error: 'cannot read manifest', data: null }]) {
    const detected = f.context.backupFileOptions({ backupContents: { [path]: entry } }, [path])
    assert.ok(Object.values(detected).every(option => option.unknown), 'unavailable content cannot be treated as an empty manifest')
  }
})

const archiveSummaryCases = [
  ['files only', { state: 'complete', files: 3, directories: 0, skipped: 0 }, '含 3 个归档文件', 'Archived files: 3'],
  ['files folders and skipped', { state: 'complete', files: 2, directories: 1, skipped: 1 }, '含 2 个归档文件、1 个文件夹，另有 1 项未收录', 'Archived files: 2, folders: 1; 1 skipped'],
  ['folders only', { state: 'complete', files: 0, directories: 2, skipped: 0 }, '含 2 个文件夹', 'Archived folders: 2'],
  ['all records skipped', { state: 'complete', files: 0, directories: 0, skipped: 2 }, '无归档文件（2 项未收录）', 'No archived files (2 skipped)'],
  ['session only', { state: 'empty', files: 0, directories: 0, skipped: 0 }, '仅会话记录', 'Session records only'],
  ['missing list', { state: 'unknown', files: null, directories: null, skipped: null }, '无法判断（缺少文件清单）', 'Unknown (file list missing)'],
  ['partial without known items', { state: 'partial', files: 0, directories: 0, skipped: 0 }, '无法完整判断（部分类别无清单）', 'Cannot fully determine (some file lists missing)'],
  ['partial with known items', { state: 'partial', files: 2, directories: 1, skipped: 0 }, '已知含 3 项归档内容（部分类别无清单）', 'Known archived items: 3 (some lists missing)'],
]

test('collapsed file details show the archived count or an explicit unknown reason on the right', () => {
  for (const [name, fileSummary, zh, en] of archiveSummaryCases) {
    const backup = { path: `session-summary/${name}`, title: name, createdAt: '2026-12-20T00:00:00.000Z', bytes: 100, fileSummary }
    for (const [locale, expected] of [['zh', zh], ['en', en]]) {
      const f = fixture(async () => ({}))
      f.set({ backups: [backup] })
      const t = translationFor(locale)
      const tree = f.render('BackupRow')({ backup, pending: false, t, actions: f.actions })
      const toggle = nodes(tree).find(node => node.props.className === 'dshsb-files-toggle')
      assert.ok(toggle, `${name}: file-details toggle must render`)
      assert.equal(toggle.props['aria-expanded'], false, `${name}: starts collapsed`)
      assert.equal(textOf(toggle.children[0]), t('backupFiles.details'))
      const side = toggle.children.find(child => child?.props?.className === 'dshsb-files-toggle-side')
      assert.ok(side, `${name}: summary must live in the right-side wrapper`)
      const summary = side.children.find(child => child?.props?.className === 'dshsb-files-summary')
      assert.equal(textOf(summary), expected, `${name}:${locale}`)
      assert.equal(side.children.at(-1).props['aria-hidden'], true, 'the expand indicator stays after the summary')
    }
  }
  // A Host that does not provide the summary must not get an invented count.
  const f = fixture(async () => ({}))
  const backup = { path: 'session-summary/no-summary', title: 'Old Host', createdAt: '2026-12-20T00:00:00.000Z' }
  f.set({ backups: [backup] })
  const tree = f.render('BackupRow')({ backup, pending: false, t: translationFor('zh'), actions: f.actions })
  const toggle = nodes(tree).find(node => node.props.className === 'dshsb-files-toggle')
  assert.equal(nodes(toggle).some(node => node.props.className === 'dshsb-files-summary'), false)
})

test('expanding file details keeps the right-side archive summary', () => {
  const backup = {
    path: 'session-summary/expand', title: 'Expand', createdAt: '2026-12-20T00:00:00.000Z',
    fileSummary: { state: 'complete', files: 2, directories: 1, skipped: 1 },
  }
  const f = fixture(async action => action === 'contents'
    ? { contents: backupContentsWith([backupItem('generated'), backupItem('artifacts'), backupItem('attachments')]) }
    : {})
  f.store.openDialog('backups')
  f.set({ backups: [backup] })
  const render = f.render('BackupRow', true)
  const t = translationFor('zh')
  let tree = render({ backup, pending: false, t, actions: f.actions })
  let toggle = nodes(tree).find(node => node.props.className === 'dshsb-files-toggle')
  toggle.props.onClick()
  tree = render({ backup, pending: false, t, actions: f.actions })
  toggle = nodes(tree).find(node => node.props.className === 'dshsb-files-toggle')
  assert.equal(toggle.props['aria-expanded'], true)
  const summary = nodes(toggle).find(node => node.props.className === 'dshsb-files-summary')
  assert.equal(textOf(summary), '含 2 个归档文件、1 个文件夹，另有 1 项未收录')
})

test('backup manager explains what the per-backup count covers and why some lists are unknown', () => {
  const backups = [{
    path: 'session-explain/unknown', title: 'Unknown', createdAt: '2026-12-20T00:00:00.000Z',
    fileSummary: { state: 'unknown', files: null, directories: null, skipped: null },
  }]
  for (const locale of ['zh', 'en']) {
    const t = translationFor(locale)
    const f = fixture(async action => action === 'list' ? { backups } : {})
    f.store.openDialog('backups')
    f.set({ backups })
    const tree = f.render('BackupsDialog')({ open: true, t, actions: f.actions })
    const text = textOf(tree)
    if (locale === 'zh') {
      assert.ok(text.includes('数量只统计已归档的文件'))
      assert.ok(text.includes('不代表会话没有关联文件'))
      assert.ok(text.includes('关联文件管理'))
      assert.ok(text.includes('清单缺失或不完整时会注明原因'))
    } else {
      assert.ok(text.includes('Counts cover archived files only'))
      assert.ok(text.includes('does not mean the session has no associated files'))
      assert.ok(text.includes('Associated files'))
      assert.ok(text.includes('say why they cannot be determined'))
    }
    assert.doesNotMatch(text, /\{(?:count|files|directories|skipped|base)\}/)
  }
})

test('expanded file details explain session-only backups and missing lists in both locales', () => {
  const emptyData = {
    available: true, declared: { generated: true, artifacts: true, attachments: true },
    counts: { generated: 0, artifacts: 0, attachments: 0 },
    includedCounts: { generated: 0, artifacts: 0, attachments: 0 }, items: [], truncated: false,
  }
  const missingData = {
    available: false, declared: { generated: false, artifacts: false, attachments: false },
    counts: { generated: 0, artifacts: 0, attachments: 0 },
    includedCounts: { generated: 0, artifacts: 0, attachments: 0 }, items: [], truncated: false,
  }
  for (const locale of ['zh', 'en']) {
    const t = translationFor(locale)
    const f = fixture(async () => ({}))
    const emptyText = textOf(f.render('BackupContents')({
      contents: { loading: false, error: null, data: emptyData }, backup: { path: 'session-explain/empty' },
      mode: 'browse', t, actions: f.actions,
    }))
    const missingText = textOf(f.render('BackupContents')({
      contents: { loading: false, error: null, data: missingData }, backup: { path: 'session-explain/missing' },
      mode: 'browse', t, actions: f.actions,
    }))
    if (locale === 'zh') {
      assert.ok(emptyText.includes('此备份仅含会话日志'))
      assert.ok(emptyText.includes('没有归档生成文件、登记对象或上传副本'))
      assert.ok(emptyText.includes('不代表会话没有关联文件'))
      assert.ok(emptyText.includes('关联文件管理'))
      assert.ok(missingText.includes('此备份缺少文件清单'))
      assert.ok(missingText.includes('无法判断里面有哪些文件'))
      assert.ok(missingText.includes('不显示文件数量'))
    } else {
      assert.ok(emptyText.includes('This backup contains only session logs'))
      assert.ok(emptyText.includes('no generated files, registered objects, or upload copies were archived'))
      assert.ok(emptyText.includes('does not mean the session has no associated files'))
      assert.ok(emptyText.includes('Associated files'))
      assert.ok(missingText.includes('This backup has no readable file list'))
      assert.ok(missingText.includes('no file count is shown'))
    }
    assert.doesNotMatch(emptyText + missingText, /\{(?:count|files|directories|skipped|base)\}/)
  }
})

test('complete included counts survive truncated display lists, while older truncated lists remain uncertain', () => {
  const f = fixture(async () => ({}))
  const path = 'session-truncated/backup'
  const detected = contents => plain(f.context.backupFileOptions({ backupContents: { [path]: { data: contents } } }, [path]))
  const data = backupContentsWith([backupItem('generated')], { truncated: true,
    counts: { generated: 700, artifacts: 2, attachments: 4 },
    includedCounts: { generated: 699, artifacts: 2, attachments: 4 } })
  assert.deepEqual(detected(data), { attachments: { count: 4, unknown: false }, generated: { count: 701, unknown: false } })
  const older = { ...data }
  delete older.includedCounts
  const uncertain = detected(older)
  assert.equal(uncertain.attachments.unknown, true)
  assert.equal(uncertain.generated.unknown, true)
  const complete = backupContentsWith([backupItem('attachments'), backupItem('generated', false)])
  delete complete.includedCounts
  assert.deepEqual(detected(complete), { attachments: { count: 1, unknown: false }, generated: { count: 0, unknown: false } },
    'complete older API responses can still be counted from included items')
})

test('backup cleanup scope cannot retain hidden or uncertain categories from an older selection', () => {
  const f = fixture(async () => ({}))
  const normalize = f.context.backupDeletionScopeForFiles
  assert.equal(normalize('all', { attachments: { count: 0, unknown: false }, generated: { count: 2, unknown: false } }), 'generated')
  assert.equal(normalize('all', { attachments: { count: 1, unknown: true }, generated: { count: 2, unknown: false } }), 'generated')
  assert.equal(normalize('all', { attachments: { count: 0, unknown: false }, generated: { count: 0, unknown: false } }), 'session')
  assert.equal(normalize('all', { attachments: { count: 1, unknown: false }, generated: { count: 2, unknown: false } }), 'all')
})

test('single-backup confirmation hides irrelevant cleanup choices and normalizes a stale all scope on click', async () => {
  const backup = { path: 'session-empty/backup', title: 'No files' }
  const f = fixture(async (action, body) => action === 'remove' ? { removed: { path: body.path,} } : { backups: [] })
  f.store.openDialog('backups')
  f.set({ backups: [backup], backupContents: { [backup.path]: { data: backupContentsWith() } } })
  f.store.setRemovePending(backup.path)
  f.store.setRemoveScope('all')
  const tree = f.render('BackupRow')({ backup, pending: true, t: translate, actions: f.actions })
  const scope = nodes(tree).find(node => node.props.localePrefix === 'backupDeleteScope')
  assert.equal(scope ? scope.type(scope.props) : null, null, 'empty manifests render no optional cleanup fieldset')
  const confirm = nodes(tree).find(node => node.props.key === 'removeConfirm')
  assert.equal(confirm.props.disabled, false)
  confirm.props.onClick()
  await flush()
  assert.deepEqual(f.requests.find(request => request.action === 'remove')?.body, { path: backup.path, deletionScope: 'session' })
})

test('single-backup cleanup checkboxes match known categories and hide legacy choices', () => {
  const cases = [
    [backupContentsWith([backupItem('attachments')]), ['attachments']],
    [backupContentsWith([backupItem('artifacts')]), ['generated']],
    [backupContentsWith([backupItem('generated', false)]), []],
    [backupContentsWith([backupItem('generated')], { declared: { generated: true, artifacts: false, attachments: true } }), []],
    [{ available: false, declared: { generated: false, artifacts: false, attachments: false }, items: [] }, []],
  ]
  for (const [data, kinds] of cases) {
    const f = fixture(async () => ({}))
    const backup = { path: 'session-kinds/backup', title: 'Kinds' }
    f.store.openDialog('backups')
    f.set({ backups: [backup], backupContents: { [backup.path]: { data } } })
    f.store.setRemovePending(backup.path)
    const detected = f.context.backupFileOptions(f.state(), [backup.path])
    if (data.available === false) assert.ok(Object.values(detected).every(option => option.unknown), 'legacy manifests remain unknown in the current row state')
    const row = f.render('BackupRow')({ backup, pending: true, t: translate, actions: f.actions })
    const option = nodes(row).find(node => node.props.localePrefix === 'backupDeleteScope')
    const fieldset = option ? option.type(option.props) : null
    const checkboxes = nodes(fieldset).filter(node => node.props.type === 'checkbox')
    assert.deepEqual(checkboxes.map(node => node.props.value), kinds)
    assert.ok(checkboxes.every(node => node.props.disabled === false))
    assert.equal(nodes(row).find(node => node.props.key === 'removeConfirm').props.disabled, false,
      'a legacy manifest may still be deleted with the narrow backup-only scope')
  }
})

test('backup selection is independent, supports select-all and rejects missing paths and changes while busy', () => {
  const backups = [{ path: 'session-a/one', title: 'A' }, { path: 'session-a/two', title: 'A' }, { path: 'session-b/one', title: 'B' }]
  const f = fixture(async () => ({}))
  f.store.openDialog('backups')
  f.set({ backups, ids: ['live-session'] })
  f.store.toggleBackup(backups[0].path)
  assert.deepEqual(f.state().backupSelection, [backups[0].path])
  assert.deepEqual(f.state().ids, ['live-session'])
  f.store.toggleBackup('missing/backup')
  assert.deepEqual(f.state().backupSelection, [backups[0].path])
  f.store.toggleAllBackups()
  assert.deepEqual(new Set(f.state().backupSelection), new Set(backups.map(backup => backup.path)))
  f.store.toggleAllBackups()
  assert.deepEqual(f.state().backupSelection, [])
  const row = f.render('BackupRow')({ backup: backups[1], pending: false, t: translate, actions: f.actions })
  const checkbox = nodes(row).find(node => node.props.name === 'backupSelection')
  assert.ok(checkbox, 'each backup exposes its own accessible selection checkbox')
  checkbox.props.onChange({ target: { checked: true } })
  assert.deepEqual(f.state().backupSelection, [backups[1].path], 'different snapshots of the same session remain independently selectable')
  const toolbar = f.render('BackupSelectionToolbar')({ t: translate, actions: f.actions })
  assert.deepEqual(nodes(toolbar).filter(node => node.type === 'Button').map(node => node.props.key), ['removeSelected', 'clearSelection'])
  f.set({ backupBatchBusy: { kind: 'prepare', total: 1, done: 0 } })
  f.store.toggleBackup(backups[0].path)
  f.store.toggleAllBackups()
  f.store.clearBackupSelection()
  assert.deepEqual(f.state().backupSelection, [backups[1].path])
  const busyRow = f.render('BackupRow')({ backup: backups[1], pending: false, t: translate, actions: f.actions })
  assert.equal(nodes(busyRow).find(node => node.props.name === 'backupSelection').props.disabled, true)
})

test('backup refresh removes stale selections without selecting newly discovered snapshots', async () => {
  const old = { path: 'session-a/old' }
  const retained = { path: 'session-b/retained' }
  const fresh = { path: 'session-a/new' }
  const f = fixture(async () => ({ backups: [retained, fresh] }))
  f.set({ backups: [old, retained], backupSelection: [old.path, retained.path],
    backupContents: { [old.path]: { data: backupContentsWith() }, [retained.path]: { data: backupContentsWith() } } })
  await f.actions.refreshBackups()
  assert.deepEqual(f.state().backupSelection, [retained.path])
  assert.equal(f.state().backupContents[old.path], undefined)
})

test('unchanged backup versions reuse contents and verification while in-place replacements reload them', async () => {
  const original = { path: 'session-version/backup', createdAt: '2026-12-04T00:00:00Z', bytes: 10, files: 1 }
  let listed = { ...original }
  const f = fixture(async action => action === 'list' ? { backups: [listed] }
    : { contents: backupContentsWith([backupItem('attachments')]) })
  f.store.openDialog('backups')
  f.set({ backups: [original], backupSelection: [original.path], backupVerifications: { [original.path]: { data: { status: 'healthy' } } } })
  seedBackupContents(f, [original], backupContentsWith())
  await f.actions.refreshBackups()
  await f.actions.prepareBackupRemoval()
  assert.deepEqual(f.requests.map(request => request.action), ['list'], 'unchanged backups do not reread their manifests')
  assert.ok(f.state().backupVerifications[original.path])
  listed = { ...original, createdAt: '2026-12-04T01:00:00Z', bytes: 100, files: 2 }
  await f.actions.refreshBackups()
  assert.equal(f.state().backupContents[original.path], undefined)
  assert.equal(f.state().backupVerifications[original.path], undefined)
  assert.equal(f.state().backupRemovalPending, null)
  await f.actions.prepareBackupRemoval()
  assert.deepEqual(f.requests.map(request => request.action), ['list', 'list', 'contents'])
  assert.equal(f.context.backupFileOptions(f.state(), [original.path]).attachments.count, 1)
})

test('an old manifest response cannot overwrite a replacement version or its newer request', async () => {
  const original = { path: 'session-inflight/backup', createdAt: '2026-12-04T00:00:00Z' }
  const changed = { ...original, createdAt: '2026-12-04T01:00:00Z' }
  let releaseOld
  const oldResponse = new Promise(resolve => { releaseOld = resolve })
  let reads = 0
  const f = fixture(async action => action === 'list' ? { backups: [changed] }
    : ++reads === 1 ? await oldResponse : { contents: backupContentsWith([backupItem('attachments')]) })
  f.set({ backups: [original] })
  const oldRead = f.actions.loadBackupContents(original)
  await f.actions.refreshBackups()
  await f.actions.loadBackupContents(changed)
  releaseOld({ contents: backupContentsWith() })
  assert.equal(await oldRead, null)
  assert.equal(reads, 2, 'the replacement cannot join the retired manifest request')
  assert.equal(f.context.backupFileOptions(f.state(), [changed.path]).attachments.count, 1)
})

test('a replacement during batch preparation aborts the old target and requires fresh contents', async () => {
  const original = { path: 'session-preparing/backup', createdAt: '2026-12-04T00:00:00Z' }
  const changed = { ...original, createdAt: '2026-12-04T01:00:00Z' }
  let releaseOld
  const oldResponse = new Promise(resolve => { releaseOld = resolve })
  let reads = 0
  const f = fixture(async action => action === 'list' ? { backups: [changed] }
    : ++reads === 1 ? await oldResponse : { contents: backupContentsWith([backupItem('generated')]) })
  f.store.openDialog('backups')
  f.set({ backups: [original], backupSelection: [original.path] })
  const preparing = f.actions.prepareBackupRemoval()
  await f.actions.refreshBackups()
  releaseOld({ contents: backupContentsWith() })
  assert.equal(await preparing, null)
  assert.equal(f.state().backupRemovalPending, null)
  assert.equal(f.state().backupBatchBusy, null)
  assert.equal(f.state().backupStatus.key, 'dialog.backups.selectionChanged')
  await f.actions.prepareBackupRemoval()
  assert.deepEqual(f.state().backupRemovalPending, [changed])
  assert.equal(reads, 2)
})

test('late verification cannot republish a result for a replaced backup', async () => {
  const original = { path: 'session-verifying/backup', createdAt: '2026-12-04T00:00:00Z' }
  const changed = { ...original, createdAt: '2026-12-04T01:00:00Z' }
  let release
  const response = new Promise(resolve => { release = resolve })
  const f = fixture(async action => action === 'verify' ? await response : { backups: [changed] })
  f.set({ backups: [original] })
  const verifying = f.actions.verifyBackup(original)
  await f.actions.refreshBackups()
  release({ verification: { path: original.path, status: 'healthy', verifiedAt: '2026-12-04T00:00:00Z', errors: [], checks: {} } })
  assert.equal(await verifying, null)
  assert.equal(f.state().backupVerifications[original.path], undefined)
  assert.equal(f.state().verificationBusy, null)
})

test('in-place replacement cancels single and batch confirmations and rejects their stale buttons', async () => {
  for (const batch of [false, true]) {
    const original = { path: 'session-confirming/backup', createdAt: '2026-12-04T00:00:00Z' }
    const changed = { ...original, createdAt: '2026-12-04T01:00:00Z' }
    const f = fixture(async action => {
      assert.equal(action, 'list', 'the changed confirmation must remain read-only')
      return { backups: [changed] }
    })
    f.store.openDialog('backups')
    f.set({ backups: [original], backupSelection: [original.path] })
    seedBackupContents(f, [original], backupContentsWith())
    if (batch) f.store.setBackupRemovalPending([original])
    else f.store.setRemovePending(original.path)
    const tree = f.render(batch ? 'BackupRemovalConfirmation' : 'BackupRow')({ backup: original, pending: true, t: translate, actions: f.actions })
    const confirm = nodes(tree).find(node => node.props.key === (batch ? 'confirmBatchRemove' : 'removeConfirm'))
    await f.actions.refreshBackups()
    assert.equal(f.state().removePending, null)
    assert.equal(f.state().backupRemovalPending, null)
    assert.equal(f.state().backupStatus.key, 'dialog.backups.selectionChanged')
    confirm.props.onClick()
    await flush()
    assert.deepEqual(f.requests.map(request => request.action), ['list'])
  }
})

test('deletion actions reject a frozen version replaced since the last render', async () => {
  for (const batch of [false, true]) {
    const original = { path: 'session-executing/backup', createdAt: '2026-12-04T00:00:00Z' }
    const changed = { ...original, createdAt: '2026-12-04T01:00:00Z' }
    const f = fixture(async action => assert.fail(`unexpected mutation: ${action}`))
    f.store.openDialog('backups')
    f.set({ backups: [original], backupSelection: [original.path] })
    seedBackupContents(f, [original], backupContentsWith())
    if (batch) f.store.setBackupRemovalPending([original])
    else f.store.setRemovePending(original.path)
    f.set({ backups: [changed] })
    if (batch) await f.actions.removeSelectedBackups()
    else await f.actions.removeOne(original)
    assert.equal(f.state().removePending, null)
    assert.equal(f.state().backupRemovalPending, null)
    assert.equal(f.state().backupStatus.key, 'dialog.backups.selectionChanged')
    assert.deepEqual(f.requests, [])
  }
})

test('refresh cancels the whole frozen deletion when any backup disappears and rejects stale confirmation callbacks', async () => {
  const [missing, retained, fresh] = ['missing', 'retained', 'fresh'].map(name => ({ path: `session-${name}/backup` }))
  const f = fixture(async action => {
    assert.equal(action, 'list', 'a cancelled confirmation must remain read-only')
    return { backups: [retained, fresh] }
  })
  f.store.openDialog('backups')
  f.set({ backups: [missing, retained], backupSelection: [missing.path, retained.path] })
  seedBackupContents(f, [missing, retained], backupContentsWith([backupItem('attachments')]))
  f.store.setBackupRemovalPending([missing, retained])
  f.store.setRemoveScope('attachments')
  const render = f.render('BackupRemovalConfirmation')
  const staleConfirm = nodes(render({ t: translate, actions: f.actions })).find(node => node.props.key === 'confirmBatchRemove')
  assert.equal(staleConfirm.props.disabled, false)
  await f.actions.refreshBackups()
  assert.equal(f.state().backupRemovalPending, null, 'refresh cannot shrink an already-confirmed deletion to its surviving subset')
  assert.equal(f.state().removeScope, 'session')
  assert.deepEqual(f.state().backupSelection, [retained.path])
  assert.ok(f.state().backupStatus || f.state().backupError, 'the user is told that the confirmation was cancelled')
  assert.equal(render({ t: translate, actions: f.actions }), null)
  staleConfirm.props.onClick()
  await f.actions.removeSelectedBackups()
  await flush()
  assert.deepEqual(f.requests.map(request => request.action), ['list'])
})

test('refresh adds newly found backups without expanding a frozen deletion', async () => {
  const [first, second, fresh] = ['first', 'second', 'fresh'].map(name => ({ path: `session-${name}/backup` }))
  let lists = 0
  const f = fixture(async (action, body) => {
    if (action === 'remove-batch') return batchRemovalResponse(body)
    assert.equal(action, 'list')
    return { backups: ++lists === 1 ? [first, second, fresh] : [fresh] }
  })
  f.store.openDialog('backups')
  f.set({ backups: [first, second], backupSelection: [first.path, second.path] })
  seedBackupContents(f, [first, second], backupContentsWith())
  f.store.setBackupRemovalPending([first, second])
  const render = f.render('BackupRemovalConfirmation')
  const confirm = nodes(render({ t: translate, actions: f.actions })).find(node => node.props.key === 'confirmBatchRemove')
  await f.actions.refreshBackups()
  assert.deepEqual(f.state().backupRemovalPending, [first, second])
  assert.deepEqual(f.state().backupSelection, [first.path, second.path])
  confirm.props.onClick()
  await flush()
  assert.deepEqual(f.requests.find(request => request.action === 'remove-batch').body.items.map(withoutOperationId), [
    { path: first.path, deletionScope: 'session' }, { path: second.path, deletionScope: 'session' },
  ])
  assert.deepEqual(f.state().backups, [fresh])
})

test('preparing a batch deletion freezes exact selected backups and cancellation cannot invoke a stale confirmation', async () => {
  const backups = [{ path: 'session-a/one' }, { path: 'session-b/two' }, { path: 'session-c/unselected' }]
  const f = fixture(async action => {
    assert.equal(action, 'contents', 'preparation is read-only')
    return { contents: backupContentsWith() }
  })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: [backups[0].path, backups[1].path] })
  await f.actions.prepareBackupRemoval()
  assert.deepEqual(f.state().backupRemovalPending, [backups[0], backups[1]])
  assert.deepEqual(f.requests.map(request => request.body.path), [backups[0].path, backups[1].path])
  const confirm = f.actions.removeSelectedBackups
  f.store.setBackupRemovalPending(null)
  await confirm()
  assert.deepEqual(f.requests.map(request => request.action), ['contents', 'contents'])
})

test('batch deletion normalizes each scope, continues failures and excludes backups added after confirmation', async () => {
  const [failed, attachments, empty, unselected, fresh] = ['failed', 'attachments', 'empty', 'unselected', 'fresh']
    .map(name => ({ path: `session-${name}/backup`, title: name }))
  const loaded = {
    [failed.path]: backupContentsWith([backupItem('generated')]),
    [attachments.path]: backupContentsWith([backupItem('attachments')]),
    [empty.path]: backupContentsWith(),
  }
  let releaseFirst
  const first = new Promise(resolve => { releaseFirst = resolve })
  const f = fixture(async (action, body) => {
    if (action === 'contents') return { contents: loaded[body.path] }
    if (action === 'remove-batch') {
      await first
      return { items: body.items.map(({ path, operationId }) => path === failed.path
        ? { path, operationId, success: false, error: { message: 'backup in use' } }
        : { path, operationId, success: true, result: { path } }) }
    }
    assert.equal(action, 'list')
    return { backups: [failed, unselected, fresh] }
  })
  f.store.openDialog('backups')
  f.set({ backups: [failed, attachments, empty, unselected], backupSelection: [failed.path, attachments.path, empty.path] })
  await f.actions.prepareBackupRemoval()
  f.store.setRemoveScope('all')
  const pending = f.actions.removeSelectedBackups()
  assert.ok(f.state().backupBatchBusy)
  f.set({ backups: [...f.state().backups, fresh] })
  f.store.toggleBackup(fresh.path)
  f.store.setBackupRemovalPending([fresh])
  await f.actions.removeSelectedBackups()
  await f.actions.verifyBackup(unselected)
  assert.equal(f.requests.filter(request => request.action === 'remove-batch').length, 1, 'busy state prevents a second batch request')
  assert.deepEqual(f.state().backups, [failed, attachments, empty, unselected, fresh], 'rows stay visible until the batch response arrives')
  releaseFirst()
  await pending
  assert.deepEqual(f.requests.find(request => request.action === 'remove-batch').body.items.map(withoutOperationId), [
    { path: failed.path, deletionScope: 'generated' },
    { path: attachments.path, deletionScope: 'attachments' },
    { path: empty.path, deletionScope: 'session' },
  ])
  assert.equal(f.requests.filter(request => request.action === 'list').length, 1)
  const operationIds = f.wireRequests.find(request => request.action === 'remove-batch').body.items.map(item => item.operationId)
  assert.equal(new Set(operationIds).size, 3, 'each removal has its own audit receipt')
  assert.ok(operationIds.every(id => /^op-[0-9a-f-]{36}$/i.test(id)))
  assert.deepEqual(f.state().backupSelection, [failed.path])
  assert.deepEqual(f.state().backups, [failed, unselected, fresh])
  assert.equal(f.state().backupRemovalPending, null)
  assert.equal(f.state().backupBatchBusy, null)
  assert.equal(f.state().backupBatchResult.total, 3)
  assert.equal(f.state().backupBatchResult.succeeded, 2)
  assert.equal(f.state().backupBatchResult.failed, 1)
  assert.match(f.state().backupBatchResult.items.find(item => item.path === failed.path).error, /backup in use/)
})

test('batch results may arrive out of order and are matched to each path and operation ID', async () => {
  const backups = [{ path: 'session-a/backup', title: 'A' }, { path: 'session-b/backup', title: 'B' }]
  const f = fixture(async (action, body) => action === 'remove-batch'
    ? { items: batchRemovalResponse(body).items.reverse() } : { backups: [] })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: backups.map(backup => backup.path) })
  seedBackupContents(f, backups, backupContentsWith())
  f.store.setBackupRemovalPending(backups)
  const result = await f.actions.removeSelectedBackups()
  assert.equal(result.succeeded, 2)
  assert.deepEqual(plain(result.items.map(item => [item.path, item.title])), backups.map(backup => [backup.path, backup.title]))
  assert.deepEqual(plain(result.items.map(item => item.operationId)), f.wireRequests[0].body.items.map(item => item.operationId))
  assert.deepEqual(f.state().backups, [])
  assert.deepEqual(f.state().backupSelection, [])
})

test('malformed or interrupted batch responses never claim success or discard selected backups', async () => {
  const cases = {
    'missing items': response => ({ items: response.items.slice(0, 1) }),
    'duplicate path': response => ({ items: [response.items[0], response.items[0]] }),
    'unknown path': response => ({ items: [response.items[0], { ...response.items[1], path: 'session-other/backup' }] }),
    'wrong operation ID': response => ({ items: [response.items[0], { ...response.items[1], operationId: response.items[0].operationId }] }),
    'invalid success flag': response => ({ items: [response.items[0], { ...response.items[1], success: 'true' }] }),
    'missing failure message': response => ({ items: [response.items[0], { ...response.items[1], success: false, error: {} }] }),
    'network failure': () => { throw new Error('batch connection interrupted') },
  }
  for (const [name, alter] of Object.entries(cases)) {
    const backups = [{ path: 'session-a/backup' }, { path: 'session-b/backup' }]
    const f = fixture(async (action, body) => {
      if (action === 'remove-batch') return alter(batchRemovalResponse(body))
      throw new Error('final refresh unavailable')
    })
    f.store.openDialog('backups')
    f.set({ backups, backupSelection: backups.map(backup => backup.path) })
    seedBackupContents(f, backups, backupContentsWith())
    f.store.setBackupRemovalPending(backups)
    const result = await f.actions.removeSelectedBackups()
    assert.equal(result.succeeded, 0, name)
    assert.equal(result.failed, 0, name)
    assert.equal(result.unknown, backups.length, name)
    assert.ok(result.items.every(item => item.success === null && item.outcomeUnknown === true
      && /Invalid batch-removal response|batch connection interrupted/.test(item.error)), name)
    assert.deepEqual(f.state().backups, backups, name)
    assert.deepEqual(f.state().backupSelection, backups.map(backup => backup.path), name)
    assert.deepEqual(plain(result.items.map(item => item.operationId)), f.wireRequests[0].body.items.map(item => item.operationId), name)
    assert.equal(f.state().backupBatchBusy, null, name)
    assert.match(result.refreshError, /final refresh unavailable/, name)
  }
})

test('an interrupted batch remains unconfirmed when the refreshed list no longer contains its backups', async () => {
  const backups = [{ path: 'session-a/backup' }, { path: 'session-b/backup' }]
  const f = fixture(async action => {
    if (action === 'remove-batch') throw new Error('batch reply lost after Host work')
    return { backups: [] }
  })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: backups.map(backup => backup.path) })
  seedBackupContents(f, backups, backupContentsWith())
  f.store.setBackupRemovalPending(backups)
  const result = await f.actions.removeSelectedBackups()
  assert.equal(result.succeeded, 0)
  assert.equal(result.failed, 0, 'list absence cannot turn an unacknowledged operation into a reported failure')
  assert.equal(result.unknown, 2)
  assert.ok(result.items.every(item => item.success === null && item.outcomeUnknown === true))
  assert.deepEqual(f.state().backups, backups, 'an automatic list refresh cannot discard an unacknowledged row')
  assert.deepEqual(f.state().backupSelection, backups.map(backup => backup.path))
  const rendered = textOf(f.render('BackupSelectionToolbar')({ t: translate, actions: f.actions }))
  assert.match(rendered, /dialog.backups.batchResult.unconfirmed.*"unknown":2/)
  assert.match(rendered, /dialog.backups.batchResult.unknown/)
  assert.doesNotMatch(rendered, /dialog.backups.batchResult.failed/)
  assert.match(rendered, /op-[0-9a-f-]{36}/i)
  assert.equal(f.requests.filter(request => request.action === 'remove-batch').length, 1, 'unknown results are never replayed automatically')
})

test('explicit refresh preserves only current unconfirmed batch rows and their existing selection', async () => {
  const backups = ['unknown', 'confirmed', 'unrelated'].map(name => ({ path: `/fixture/backups/session-${name}/snapshot`, title: name }))
  const f = fixture(async (action, body) => {
    if (action === 'list') return { backups: [] }
    assert.equal(action, 'remove-batch')
    return { items: body.items.map((request, index) => ({ ...request, success: true,
      result: { path: request.path, trashed: true, ...(index === 1 ? { trashPath: '/Users/fixture/.Trash/confirmed' } : {}) },
    })) }
  })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: backups.map(backup => backup.path) })
  seedBackupContents(f, backups, backupContentsWith())
  f.store.setBackupRemovalPending(backups.slice(0, 2))
  const result = await f.actions.removeSelectedBackups()
  assert.deepEqual([result.succeeded, result.failed, result.unknown], [1, 0, 1])
  assert.deepEqual(f.state().backups, [backups[0]])
  assert.deepEqual(f.state().backupSelection, [backups[0].path])
  for (let index = 0; index < 2; index += 1) {
    await f.actions.refreshBackups()
    assert.deepEqual(f.state().backups, [backups[0]], 'explicit list absence cannot settle the unknown result')
    assert.deepEqual(f.state().backupSelection, [backups[0].path])
    assert.deepEqual(f.state().backupBatchResult, plain(result))
  }
  f.store.clearBackupSelection()
  await f.actions.refreshBackups()
  assert.deepEqual(f.state().backups, [backups[0]], 'deselecting does not turn an unknown move into confirmation')
  assert.deepEqual(f.state().backupSelection, [], 'refresh never reselects a deliberately deselected row')
  f.set({ backupBatchResult: null })
  await f.actions.refreshBackups()
  assert.deepEqual(f.state().backups, [], 'an obsolete result cannot keep an absent row after a new operation clears it')
  assert.deepEqual(f.requests.map(request => request.action), ['remove-batch', 'list', 'list', 'list', 'list', 'list'])
})

test('retaining an unconfirmed row on refresh does not retain a stale deletion confirmation or cached contents', async () => {
  const backup = { path: '/fixture/backups/session-unknown/snapshot', title: 'Unknown' }
  const f = fixture(async () => ({ backups: [] }))
  f.store.openDialog('backups')
  const result = { kind: 'remove', total: 1, succeeded: 0, failed: 0, unknown: 1,
    items: [{ path: backup.path, success: null, outcomeUnknown: true, operationId: 'op-unknown' }] }
  for (const confirmation of ['single', 'batch']) {
    f.set({ backups: [backup], backupSelection: [backup.path], backupBatchResult: result,
      backupContents: { [backup.path]: { data: backupContentsWith() } },
      backupVerifications: { [backup.path]: { data: { status: 'healthy' } } },
      removePending: confirmation === 'single' ? backup.path : null,
      backupRemovalPending: confirmation === 'batch' ? [backup] : null })
    await f.actions.refreshBackups()
    assert.deepEqual(f.state().backups, [backup])
    assert.deepEqual(f.state().backupSelection, [backup.path])
    assert.equal(f.state().removePending, null)
    assert.equal(f.state().backupRemovalPending, null)
    assert.deepEqual(f.state().backupContents, {})
    assert.deepEqual(f.state().backupVerifications, {})
    assert.equal(f.state().backupStatus.key, 'dialog.backups.selectionChanged')
    assert.deepEqual(f.state().backupBatchResult, result)
  }
  assert.deepEqual(f.requests.map(request => request.action), ['list', 'list'])
})

test('failed batch items retain cleanup details and nested recording warnings in their visible result', async () => {
  const backups = [{ path: 'session-success/backup', title: 'Success' }, { path: 'session-failed/backup', title: 'Failed' }]
  const f = fixture(async (action, body) => {
    if (action !== 'remove-batch') return { backups: [backups[1]] }
    const response = batchRemovalResponse(body)
    response.items[1] = { ...response.items[1], success: false, error: { message: 'backup directory remains' },
      result: { path: backups[1].path, cleanup: { removed: 1, bytes: 10, failed: [{ reason: 'generated item remains' }] },
        attachments: { retained: 2, failed: [] }, warnings: ['partial cleanup warning'],
        recordingWarning: { message: 'partial receipt warning' } } }
    return response
  })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: backups.map(backup => backup.path) })
  seedBackupContents(f, backups, backupContentsWith([backupItem('generated'), backupItem('attachments')]))
  f.store.setBackupRemovalPending(backups)
  f.store.setRemoveScope('all')
  const result = await f.actions.removeSelectedBackups()
  assert.equal(result.succeeded, 1)
  assert.equal(result.failed, 1)
  assert.equal(result.unknown, 0)
  assert.equal(result.items[1].success, false, 'an explicit Host refusal remains a confirmed failure')
  assert.notEqual(result.items[1].outcomeUnknown, true)
  assert.deepEqual(f.state().backups, [backups[1]])
  assert.deepEqual(f.state().backupSelection, [backups[1].path])
  const rendered = textOf(f.render('BackupSelectionToolbar')({ t: translate, actions: f.actions }))
  assert.match(rendered, /backup directory remains/)
  assert.match(rendered, /status.artifactsCleaned.*"count":1/)
  assert.match(rendered, /generated item remains/)
  assert.match(rendered, /status.attachmentsRetained.*"count":2/)
  assert.match(rendered, /partial cleanup warning/)
  assert.match(rendered, /partial receipt warning/)
  assert.match(rendered, /op-[0-9a-f-]{36}/i)
})

test('result and legacy error-details move claims share validation, unknown counts, and preserved rows', async () => {
  const backup = { path: '/fixture/session-backups/session-unknown/snapshot', title: 'Unknown receipt' }
  const trashPath = '/Users/fixture/.Trash/snapshot'
  const cases = [
    ['missing details path', request => ({ error: { message: 'follow-up failed', details: { trashed: true, trashPath } } })],
    ['wrong details path', request => ({ error: { message: 'follow-up failed', details: { path: '/wrong/snapshot', trashed: true, trashPath } } })],
    ...[undefined, '', '.Trash/relative', '/Trash/../snapshot', '/Trash//snapshot', '/Trash/snapshot/'].map(value => [
      `invalid details Trash path ${String(value)}`, request => ({ error: { message: 'follow-up failed', details: { path: request.path, trashed: true, trashPath: value } } }),
    ]),
    ['relative original path', request => ({ error: { message: 'follow-up failed', details: { path: 'relative/snapshot', trashed: true, trashPath } } })],
    ['wrong nested operation ID', request => ({ error: { message: 'follow-up failed', details: { path: request.path, operationId: 'op-other', trashed: true, trashPath } } })],
    ['wrong operation ID without move fields', request => ({ error: { message: 'follow-up failed', details: { operationId: 'op-other' } } })],
    ['wrong result operation ID', request => ({ result: { path: request.path, operationId: 'op-other', trashed: true, trashPath } })],
    ['different move destinations', request => ({ result: { path: request.path, trashed: true, trashPath },
      error: { message: 'follow-up failed', details: { path: request.path, trashed: true, trashPath: '/Users/fixture/.Trash/different' } } })],
    ['false details conflict', request => ({ result: { path: request.path, trashed: true, trashPath },
      error: { message: 'follow-up failed', details: { path: request.path, trashed: false } } })],
    ['invalid details beside valid move', request => ({ result: { path: request.path, trashed: true, trashPath },
      error: { message: 'follow-up failed', details: { path: request.path, trashed: true, trashPath: '.Trash/relative' } } })],
    ['invalid result beside valid details', request => ({ result: { path: request.path, trashed: true },
      error: { message: 'follow-up failed', details: { path: request.path, trashed: true, trashPath } } })],
  ]
  for (const [name, response] of cases) {
    const f = fixture(async (action, body) => {
      if (action === 'list') return { backups: [] }
      assert.equal(action, 'remove-batch')
      const request = body.items[0]
      return { items: [{ ...request, success: false, error: { message: 'follow-up failed' }, ...response(request) }] }
    })
    f.store.openDialog('backups')
    f.set({ backups: [backup], backupSelection: [backup.path] })
    seedBackupContents(f, [backup], backupContentsWith())
    f.store.setBackupRemovalPending([backup])
    const result = await f.actions.removeSelectedBackups()
    assert.deepEqual([result.succeeded, result.failed, result.unknown], [0, 0, 1], name)
    assert.equal(result.items[0].outcomeUnknown, true, name)
    assert.equal(result.items[0].backupTrashed === true, false, name)
    assert.deepEqual(f.state().backups, [backup], name)
    assert.deepEqual(f.state().backupSelection, [backup.path], name)
    assert.equal(f.state().backupBatchBusy, null, name)
    for (const locale of ['zh', 'en']) {
      const t = translationFor(locale)
      const tree = f.render('BackupSelectionToolbar')({ t, actions: f.actions })
      const text = textOf(tree)
      assert.ok(text.includes(t('dialog.backups.batchResult.unknown')), name)
      assert.equal(text.includes(t('status.backupTrashed')), false, name)
      assert.equal(text.includes(t('status.backupRemoved')), false, name)
      assert.match(text, /op-[0-9a-f-]{36}/i, name)
    }
    assert.deepEqual(f.requests.map(request => request.action), ['remove-batch', 'list'], `${name}: a read-only refresh cannot replay the move`)
  }
})

test('valid legacy details-only moves retain cleanup evidence and recording warnings without replay', async () => {
  const backup = { path: '/fixture/session-backups/session-legacy/snapshot', title: 'Legacy move' }
  for (const resultPresent of [false, true]) {
    const f = fixture(async (action, body) => {
      if (action === 'list') return { backups: [] }
      const request = body.items[0]
      const details = { path: request.path, operationId: request.operationId, trashed: true, trashPath: '/Users/fixture/.Trash/legacy snapshot',
        cleanup: { removed: 1, bytes: 12, retained: 0, failed: [] }, recordingWarning: 'legacy recording failure' }
      return { items: [{ ...request, success: false, error: { message: 'legacy follow-up failed', details },
        ...(resultPresent ? { result: { path: request.path, cleanup: details.cleanup } } : {}) }] }
    })
    f.store.openDialog('backups')
    f.set({ backups: [backup], backupSelection: [backup.path] })
    seedBackupContents(f, [backup], backupContentsWith())
    f.store.setBackupRemovalPending([backup])
    const result = await f.actions.removeSelectedBackups()
    assert.deepEqual([result.succeeded, result.failed, result.unknown], [0, 1, 0])
    assert.equal(result.items[0].backupTrashed, true)
    assert.deepEqual(f.state().backups, [])
    assert.deepEqual(f.state().backupSelection, [])
    const t = translationFor('en')
    const text = textOf(f.render('BackupSelectionToolbar')({ t, actions: f.actions }))
    assert.ok(text.includes(t('status.backupTrashed')))
    assert.ok(text.includes(t('status.artifactsCleaned', { count: 1, bytes: '12 B' })))
    assert.ok(text.includes(t('operations.recordingWarning', { id: f.wireRequests[0].body.items[0].operationId, message: 'legacy recording failure' })))
    assert.match(text, /legacy follow-up failed/)
    assert.deepEqual(f.requests.map(request => request.action), ['remove-batch', 'list'])
  }
})

test('an ordinary failure may carry only its matching operation ID without inventing a move receipt', async () => {
  const backup = { path: '/fixture/session-backups/session-failed/snapshot' }
  const f = fixture(async (action, body) => action === 'list' ? { backups: [backup] } : {
    items: body.items.map(request => ({ ...request, success: false, error: { message: 'backup remains', details: { operationId: request.operationId } } })),
  })
  f.store.openDialog('backups')
  f.set({ backups: [backup], backupSelection: [backup.path] })
  seedBackupContents(f, [backup], backupContentsWith())
  f.store.setBackupRemovalPending([backup])
  const result = await f.actions.removeSelectedBackups()
  assert.deepEqual([result.succeeded, result.failed, result.unknown], [0, 1, 0])
  assert.equal(result.items[0].backupTrashed, false)
  assert.equal(result.items[0].removed, undefined)
  assert.deepEqual(f.state().backups, [backup])
  assert.deepEqual(f.state().backupSelection, [backup.path])
})

test('an invalid item cannot hide another confirmed move or its recording warning', async () => {
  const backups = ['confirmed', 'unknown'].map(name => ({ path: `/fixture/session-backups/session-${name}/snapshot`, title: name }))
  const malformed = [
    request => ({ success: true }),
    request => ({ success: true, result: { path: '/wrong/snapshot' } }),
    request => ({ success: false, error: { message: 'legacy follow-up failed', details: { path: request.path, trashed: true, trashPath: 'relative/path' } } }),
    request => ({ success: false, result: { path: '/wrong/snapshot' }, error: { message: 'backup remains' } }),
  ]
  for (const alter of malformed) {
    const f = fixture(async (action, body) => action === 'list' ? { backups: [] } : {
      items: body.items.map((request, index) => index === 0
        ? { ...request, success: true, result: { path: request.path, trashed: true, trashPath: '/Users/fixture/.Trash/confirmed', recordingWarning: 'confirmed receipt warning' } }
        : { ...request, ...alter(request) }),
    })
    f.store.openDialog('backups')
    f.set({ backups, backupSelection: backups.map(backup => backup.path) })
    seedBackupContents(f, backups, backupContentsWith())
    f.store.setBackupRemovalPending(backups)
    const result = await f.actions.removeSelectedBackups()
    assert.deepEqual([result.succeeded, result.failed, result.unknown], [1, 0, 1])
    assert.equal(result.items[0].backupTrashed, true)
    assert.equal(result.items[0].warning, 'confirmed receipt warning')
    assert.equal(result.items[1].outcomeUnknown, true)
    assert.deepEqual(f.state().backups, [backups[1]])
    assert.deepEqual(f.state().backupSelection, [backups[1].path])
    const t = translationFor('en')
    const tree = f.render('BackupSelectionToolbar')({ t, actions: f.actions })
    const rows = nodes(tree).filter(node => node.type === 'li')
    assert.ok(textOf(rows[0]).includes(t('status.backupTrashed')))
    assert.match(textOf(rows[0]), /confirmed receipt warning/)
    assert.ok(textOf(rows[0]).includes(f.wireRequests[0].body.items[0].operationId))
    assert.ok(textOf(rows[1]).includes(t('dialog.backups.batchResult.unknown')))
    assert.equal(textOf(rows[1]).includes(t('status.backupTrashed')), false)
    assert.deepEqual(f.requests.map(request => request.action), ['remove-batch', 'list'])
  }
})

test('backupRetained takes precedence over conflicting move evidence from result or legacy details', async () => {
  const backup = { path: '/fixture/session-backups/session-retained/snapshot' }
  for (const retainedInDetails of [false, true]) {
    const f = fixture(async (action, body) => {
      assert.equal(action, 'remove-batch', 'retention avoids an automatic refresh')
      const request = body.items[0]
      const retained = { path: request.path, backupRetained: true, reason: 'protected source remains', cleanup: { removed: 0, bytes: 0, retained: 1, failed: [] } }
      const moved = { path: request.path, trashed: true, trashPath: '.Trash/unconfirmed' }
      return { items: [{ ...request, success: false, result: retainedInDetails ? moved : retained,
        error: { message: 'cleanup blocked', details: retainedInDetails ? retained : moved } }] }
    })
    f.store.openDialog('backups')
    f.set({ backups: [backup], backupSelection: [backup.path] })
    seedBackupContents(f, [backup], backupContentsWith())
    f.store.setBackupRemovalPending([backup])
    const result = await f.actions.removeSelectedBackups()
    assert.deepEqual([result.succeeded, result.failed, result.unknown], [0, 1, 0])
    assert.equal(result.items[0].backupRetained, true)
    assert.equal(result.items[0].backupTrashed, false)
    assert.equal(result.items[0].removed.trashed, undefined)
    assert.deepEqual(f.state().backups, [backup])
    assert.deepEqual(f.state().backupSelection, [backup.path])
    const t = translationFor('en')
    const text = textOf(f.render('BackupSelectionToolbar')({ t, actions: f.actions }))
    assert.match(text, /session backup remains.*was not moved to Trash/)
    assert.equal(text.includes(t('status.backupTrashed')), false)
    assert.equal(text.includes('.Trash/unconfirmed'), false)
  }
})

test('batch cleanup-incomplete details keep protected and partially cleaned backups visible and selected without refresh or replay', async () => {
  const backups = ['Moved', 'Protected', 'Partial'].map(name => ({ path: `/fixture/backups/sessions/${name}/backup`, title: name }))
  const protectedDetails = { backupRetained: true, path: backups[1].path, deletionScope: 'all', reason: 'shared generated file remains',
    cleanup: { removed: 0, bytes: 0, retained: 1, failed: [], retainedDetails: [
      { path: '/fixture/shared.txt', sessionId: 'session-other', code: 'shared-reference', reason: 'still used by another session' },
    ] }, attachments: { removed: 0, bytes: 0, retained: 0, failed: [] } }
  const partialDetails = { backupRetained: true, path: backups[2].path, deletionScope: 'all', reason: 'upload deletion failed',
    cleanup: { removed: 2, bytes: 20, retained: 0, failed: [] },
    attachments: { removed: 1, bytes: 10, retained: null, failed: [{ reason: 'upload object changed during deletion' }] } }
  const f = fixture(async (action, body) => {
    assert.equal(action, 'remove-batch', 'retained rows must not be discarded by an automatic list refresh')
    return { items: body.items.map(({ path, operationId }, index) => index === 0
      ? { path, operationId, success: true, result: { path, trashed: true, trashPath: '/Users/fixture/.Trash/Moved' } }
      : { path, operationId, success: false, error: { code: 'session-backup/cleanup-incomplete', message: 'Selected cleanup incomplete',
        details: index === 1 ? protectedDetails : partialDetails },
        ...(index === 2 ? { result: partialDetails } : {}) }) }
  })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: backups.map(backup => backup.path) })
  seedBackupContents(f, backups)
  f.store.setBackupRemovalPending(backups)
  f.store.setRemoveScope('all')
  const result = await f.actions.removeSelectedBackups()
  assert.deepEqual([result.succeeded, result.failed, result.unknown], [1, 2, 0])
  assert.deepEqual(f.state().backups, backups.slice(1))
  assert.deepEqual(f.state().backupSelection, backups.slice(1).map(backup => backup.path))
  assert.ok(result.items.slice(1).every(item => item.success === false && item.backupRetained === true && item.removed.trashed !== true))
  assert.equal(result.items[2].details.filter(detail => detail.key === 'status.artifactsCleaned').length, 1, 'result and error.details never double-count cleanup')
  assert.deepEqual(f.requests.map(request => request.action), ['remove-batch'])
  assert.equal(f.state().backupBatchBusy, null)
  for (const locale of ['zh', 'en']) {
    const t = translationFor(locale)
    const tree = f.render('BackupSelectionToolbar')({ t, actions: f.actions })
    const items = nodes(tree).filter(node => node.type === 'li')
    assert.equal(items.length, 3)
    for (const retained of items.slice(1)) {
      const text = textOf(retained)
      assert.match(text, locale === 'zh' ? /会话备份仍保留.*未移入废纸篓/ : /session backup remains.*was not moved to Trash/)
      assert.equal(text.includes(t('status.backupTrashed')), false)
      assert.equal(text.includes(t('status.backupRemoved')), false)
      assert.match(text, /op-[0-9a-f-]{36}/i)
    }
    assert.match(textOf(items[1]), /shared generated file remains.*shared.txt.*session-other/)
    assert.ok(textOf(items[1]).includes(t('status.artifactsCleaned', { count: 0, bytes: '0 B' })))
    assert.match(textOf(items[2]), /upload deletion failed/)
    assert.match(textOf(items[2]), /upload object changed during deletion/)
    assert.ok(textOf(items[2]).includes(t('status.artifactsCleaned', { count: 2, bytes: '20 B' })))
    assert.ok(textOf(items[2]).includes(t('status.attachmentsCleaned', { count: 1, bytes: '10 B' })))
  }
})

test('single retained-backup errors render protection reasons, confirmed zero cleanup and their operation ID in place', async () => {
  const backup = { path: '/fixture/backups/sessions/protected-single/backup', title: 'Protected single' }
  const f = fixture(async (action, body) => {
    assert.equal(action, 'remove')
    throw Object.assign(new Error('Generated cleanup blocked'), { status: 409, code: 'session-backup/cleanup-incomplete', details: {
      backupRetained: true, path: body.path, deletionScope: 'generated', reason: 'original session remains',
      cleanupSkipped: { code: 'session-exists', source: 'persistence', reason: 'source session record is present' },
      cleanup: { removed: 0, bytes: 0, retained: null, failed: [] },
    } })
  })
  f.store.openDialog('backups')
  f.set({ backups: [backup], backupSelection: [backup.path], removePending: backup.path, removeScope: 'generated' })
  seedBackupContents(f, [backup])
  await f.actions.removeOne(backup, 'generated')
  for (const locale of ['zh', 'en']) {
    const t = translationFor(locale)
    const dialog = f.render('BackupsDialog')({ open: true, t, actions: f.actions })
    const error = nodes(dialog.props.children).find(node => node.props.key === 'backup-error')
    assert.ok(error)
    const text = textOf(error)
    assert.match(text, locale === 'zh' ? /会话备份仍保留.*未移入废纸篓/ : /session backup remains.*was not moved to Trash/)
    assert.match(text, /original session remains/)
    assert.match(text, /source session record is present/)
    assert.ok(text.includes(t('status.backupCleanupSkipped.persistence')))
    assert.ok(text.includes(t('status.artifactsCleaned', { count: 0, bytes: '0 B' })))
    assert.match(text, /op-[0-9a-f-]{36}/i)
    assert.equal(text.includes(t('status.backupTrashed')), false)
    assert.equal(text.includes(t('status.backupRemoved')), false)
  }
  assert.deepEqual(f.state().backupSelection, [backup.path])
  assert.deepEqual(f.state().backups, [backup])
  assert.equal(f.state().removePending, backup.path)
  assert.deepEqual(f.requests.map(request => request.action), ['remove'])
})

test('batch deletion waits for readable contents and never treats a read error as an empty backup', async () => {
  const backups = [{ path: 'session-ready/backup' }, { path: 'session-unreadable/backup' }]
  const f = fixture(async action => { assert.fail(`unexpected ${action} mutation`) })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: backups.map(backup => backup.path), backupContents: {
    [backups[0].path]: { data: backupContentsWith() },
    [backups[1].path]: { loading: true, data: null, error: null },
  } })
  f.store.setBackupRemovalPending(backups)
  await f.actions.removeSelectedBackups()
  assert.deepEqual(f.requests, [])
  f.set({ backupContents: { ...f.state().backupContents, [backups[1].path]: { loading: false, data: null, error: 'read failed' } } })
  await f.actions.removeSelectedBackups()
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.state().backupSelection, backups.map(backup => backup.path))
})

test('successful batch removals leave the selection immediately even when the final refresh fails', async () => {
  const backups = [{ path: 'session-a/backup' }, { path: 'session-b/backup' }]
  const f = fixture(async (action, body) => {
    if (action === 'remove-batch') return batchRemovalResponse(body)
    throw new Error('list unavailable')
  })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: backups.map(backup => backup.path), backupContents: Object.fromEntries(
    backups.map(backup => [backup.path, { data: backupContentsWith() }])) })
  f.store.setBackupRemovalPending(backups)
  await f.actions.removeSelectedBackups()
  assert.deepEqual(f.state().backups, [])
  assert.deepEqual(f.state().backupSelection, [])
  assert.equal(f.state().backupBatchResult.succeeded, 2)
  assert.equal(f.state().backupBatchResult.failed, 0)
  assert.equal(f.state().backupBatchBusy, null)
})

test('the backup dialog keeps batch progress and detailed results visible after deleting every backup', async () => {
  const backup = { path: 'session-last/backup', title: 'Last backup' }
  const f = fixture(async (action, body) => action === 'remove-batch'
    ? batchRemovalResponse(body, { warnings: ['fixture cleanup warning'], recordingWarning: { message: 'fixture receipt warning' } })
    : { backups: [] })
  f.store.openDialog('backups')
  f.set({ backups: [backup], backupSelection: [backup.path] })
  seedBackupContents(f, [backup], backupContentsWith())
  f.store.setBackupRemovalPending([backup])
  await f.actions.removeSelectedBackups()
  assert.deepEqual(f.state().backups, [])
  const render = f.render('BackupsDialog')
  const toolbar = () => {
    const dialog = render({ open: true, t: translate, actions: f.actions })
    const element = nodes(dialog.props.children).find(node => node.type === f.context.BackupSelectionToolbar)
    assert.ok(element, 'an empty backup list must still expose the latest batch feedback')
    return element.type(element.props)
  }
  const result = textOf(toolbar())
  assert.match(result, /dialog.backups.batchResult.remove/)
  assert.match(result, /fixture cleanup warning/)
  assert.match(result, /fixture receipt warning/)
  assert.match(result, /op-[0-9a-f-]{36}/i, 'the individual operation receipt remains available in its disclosure')
  f.set({ backupBatchResult: null, backupBatchBusy: { kind: 'remove', done: 1, total: 1 } })
  assert.match(textOf(toolbar()), /dialog.backups.batchProgress.remove/)
})

test('starting batch deletion invalidates an older list request even when the final refresh fails', async () => {
  const [first, second, unselected] = ['first', 'second', 'unselected'].map(name => ({ path: `session-${name}/backup` }))
  let releaseList
  const oldList = new Promise(resolve => { releaseList = resolve })
  let releaseRemoval
  const batchRemoval = new Promise(resolve => { releaseRemoval = resolve })
  let lists = 0
  const f = fixture(async (action, body) => {
    if (action === 'list') {
      if (++lists === 1) return await oldList
      throw new Error('final list unavailable')
    }
    assert.equal(action, 'remove-batch')
    await batchRemoval
    return batchRemovalResponse(body)
  })
  f.store.openDialog('backups')
  f.set({ backups: [first, second, unselected], backupSelection: [first.path, second.path] })
  seedBackupContents(f, [first, second], backupContentsWith())
  f.store.setBackupRemovalPending([first, second])
  const refreshing = f.actions.refreshBackups()
  assert.equal(f.state().backupsLoading, true)
  const removing = f.actions.removeSelectedBackups()
  await flush()
  assert.equal(f.state().backupsLoading, false, 'deletion retires the list request before changing visible rows')
  assert.deepEqual(f.state().backups, [first, second, unselected], 'the batch keeps all rows until its complete response')
  releaseRemoval()
  await removing
  assert.deepEqual(f.state().backups, [unselected])
  releaseList({ backups: [first, second, unselected] })
  await refreshing
  assert.deepEqual(f.state().backups, [unselected], 'an old list response cannot resurrect completed batch removals')
  assert.deepEqual(f.state().backupSelection, [])
  assert.equal(f.state().backupBatchResult.succeeded, 2)
  assert.match(f.state().backupBatchResult.refreshError, /final list unavailable/)
  assert.equal(f.state().backupBatchBusy, null)
  assert.equal(f.state().backupsLoading, false)
})




















test('status and error components render raw warnings and translated progress details', () => {
  const f = fixture(async () => ({}))
  const details = ['cleanup marker warning', {
    key: 'status.batchDeleteProgress', params: { deleted: 2, active: 1 },
  }]
  f.set({
    status: { key: 'status.deletedWithSkipped', details },
    error: { key: 'error.deleteFailed', params: { message: 'backup failed' }, details },
  })
  const error = f.render('ErrorDialog')({ open: true, t: translate })
  assert.equal(f.render('OperationNotice')({ t: translate }), null)
  f.set({ error: null })
  const notice = f.render('OperationNotice')({ t: translate })
  for (const rendered of [textOf(notice), textOf(error.props.children)]) {
    assert.match(rendered, /cleanup marker warning/)
    assert.match(rendered, /status.batchDeleteProgress/)
    assert.match(rendered, /"deleted":2/)
    assert.match(rendered, /"active":1/)
  }
})

test('unsafe historical backups show the actual warning and disable restore', () => {
  const f = fixture(async () => ({}))
  const warning = 'Backup directory is a symbolic link'
  const row = f.render('BackupRow')({
    backup: { path: 'session-a/old', title: 'Old backup', warning, consistent: false, restorable: false },
    pending: false, t: key => key, actions: f.actions,
  })
  assert.match(textOf(row), /Backup directory is a symbolic link/)
  assert.doesNotMatch(textOf(row), /dialog.backups.inconsistent/)
  const metadata = nodes(row).find(node => node.props.className === 'dshsb-backup-metadata')
  const warningNotice = nodes(row).find(node => node.props.className === 'dshsb-itemWarn')
  const notRestorableNotice = nodes(row).find(node => textOf(node) === 'dialog.backups.notRestorable')
  assert.equal(metadata, undefined, 'internal backup metadata is omitted')
  assert.ok(warningNotice)
  assert.ok(notRestorableNotice)
  const restore = nodes(row).find(node => node.props.key === 'restore')
  assert.equal(restore.props.disabled, true)
  assert.equal(restore.props.title, warning)
})

test('each backup keeps its full directory in its collapsed details without a manifest request', () => {
  const f = fixture(async () => assert.fail('showing the backup location is read-only'))
  const backup = {
    path: '/fixture/备份目录 with spaces/sessions/session-a/20261207-050000-long-snapshot-name',
    title: 'Backup with a full path',
  }
  for (const locale of ['zh', 'en']) {
    const row = f.render('BackupRow')({ backup, pending: false, t: translationFor(locale), actions: f.actions })
    const location = nodes(row).find(node => node.props.className === 'dshsb-backup-location')
    const details = nodes(row).find(node => node.props.className === 'dshsb-backup-inline-files')
    assert.equal(details.props.hidden, true)
    assert.ok(nodes(details).includes(location))
    assert.deepEqual(nodes(location).filter(node => node.type === 'code').map(textOf), [backup.path])
    assert.equal(nodes(row).find(node => node.props.className === 'dshsb-files-toggle').props['aria-expanded'], false)
  }
  assert.deepEqual(f.requests, [])
})

test('each backup expands its own file list lazily and reopening unchanged details reuses the cached manifest', async () => {
  const first = { path: 'session-a/first', title: 'First backup', createdAt: '2026-12-04T01:00:00Z', bytes: 20 }
  const second = { path: 'session-a/second', title: 'Second backup', createdAt: '2026-12-04T02:00:00Z', bytes: 30 }
  const firstContents = backupContentsWith([{ ...backupItem('generated'), names: ['first-report.txt'] }])
  const secondContents = backupContentsWith([{ ...backupItem('attachments'), names: ['second-upload.txt'] }])
  const f = fixture(async (action, body) => {
    assert.equal(action, 'contents', 'ordinary browsing must only read the requested snapshot')
    return { contents: body.path === first.path ? firstContents : secondContents }
  })
  f.store.openDialog('backups')
  f.set({ backups: [first, second] })
  const renderFirst = f.render('BackupRow', true, 'first-row')
  const renderSecond = f.render('BackupRow', true, 'second-row')
  const firstProps = { backup: first, pending: false, t: translate, actions: f.actions }
  const secondProps = { ...firstProps, backup: second }
  const toggle = tree => nodes(tree).find(node => node.props.className === 'dshsb-files-toggle')
  const list = tree => nodes(tree).find(node => node.type?.name === 'BackupContents')
  let firstRow = renderFirst(firstProps)
  let secondRow = renderSecond(secondProps)
  assert.equal(toggle(firstRow).props['aria-expanded'], false)
  assert.equal(toggle(secondRow).props['aria-expanded'], false)
  assert.equal(list(firstRow), undefined)
  assert.equal(list(secondRow), undefined)
  assert.deepEqual(f.requests, [], 'opening the backup manager does not read every manifest')

  toggle(firstRow).props.onClick()
  renderFirst(firstProps)
  await flush()
  firstRow = renderFirst(firstProps)
  secondRow = renderSecond(secondProps)
  assert.deepEqual(f.requests, [{ action: 'contents', body: { path: first.path } }])
  assert.equal(toggle(secondRow).props['aria-expanded'], false, 'another snapshot of the same session stays folded')
  assert.equal(list(firstRow).props.mode, 'browse')
  assert.deepEqual(plain(list(firstRow).props.contents.data), firstContents)
  assert.ok(nodes(firstRow).some(node => node.props.id === toggle(firstRow).props['aria-controls']))

  toggle(secondRow).props.onClick()
  renderSecond(secondProps)
  await flush()
  secondRow = renderSecond(secondProps)
  assert.deepEqual(plain(list(secondRow).props.contents.data), secondContents)
  assert.notEqual(toggle(firstRow).props['aria-controls'], toggle(secondRow).props['aria-controls'])
  toggle(firstRow).props.onClick()
  firstRow = renderFirst(firstProps)
  assert.equal(list(firstRow), undefined)
  toggle(firstRow).props.onClick()
  renderFirst(firstProps)
  await flush()
  firstRow = renderFirst(firstProps)
  assert.deepEqual(plain(list(firstRow).props.contents.data), firstContents)
  assert.deepEqual(f.requests.map(request => request.body.path), [first.path, second.path], 'unchanged reopen neither rereads nor mutates a snapshot')
  assert.equal(f.state().removePending, null)
  assert.equal(f.state().cleanupRemovalPlan, null)
})

test('an open backup file list refreshes only when the backup version changes', async () => {
  let backup = { path: 'session-version/backup', sessionId: 'session-version', title: 'Backup', createdAt: '2026-12-04T01:00:00Z', bytes: 20, files: 1 }
  let contents = backupContentsWith([{ ...backupItem('generated'), names: ['before.txt'] }])
  const f = fixture(async action => action === 'list' ? { backups: [{ ...backup }] } : { contents })
  f.store.openDialog('backups')
  f.set({ backups: [backup] })
  const render = f.render('BackupRow', true)
  const props = () => ({ backup: f.state().backups[0], pending: false, t: translate, actions: f.actions })
  const toggle = tree => nodes(tree).find(node => node.props.className === 'dshsb-files-toggle')
  toggle(render(props())).props.onClick()
  render(props())
  await flush()
  assert.equal(f.requests.filter(request => request.action === 'contents').length, 1)
  await f.actions.refreshBackups()
  render(props())
  await flush()
  assert.equal(f.requests.filter(request => request.action === 'contents').length, 1, 'a new list object with the same backup identity reuses the saved details')

  backup = { ...backup, createdAt: '2026-12-04T03:00:00Z', bytes: 40 }
  contents = backupContentsWith([{ ...backupItem('generated'), names: ['after.txt'] }])
  await f.actions.refreshBackups()
  render(props())
  await flush()
  const changed = render(props())
  assert.equal(toggle(changed).props['aria-expanded'], true, 'refresh preserves the user\'s open list')
  assert.equal(f.requests.filter(request => request.action === 'contents').length, 2)
  const list = nodes(changed).find(node => node.type?.name === 'BackupContents')
  assert.deepEqual(plain(list.props.contents.data), contents)
  assert.ok(f.requests.every(request => ['list', 'contents'].includes(request.action)))
})

test('backup delete opens an explained two-checkbox confirmation and cancellation requests no deletion', async () => {
  const f = fixture(async action => {
    if (action === 'contents') return { contents: sampleBackupContents }
    assert.fail('cancelled confirmation must never request a removal')
  })
  const backup = { path: 'session-a/backup', title: 'Selected backup' }
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
  const button = key => nodes(row()).find(node => node.props.key === key)
  assert.equal(button('removeConfirm'), undefined)
  button('remove').props.onClick()
  assert.deepEqual(f.requests.map(request => request.action), ['contents'], 'expanding the confirmation reads only the backup manifest')
  assert.equal(f.state().removeScope, 'session')
  assert.equal(button('remove').props['aria-expanded'], true)
  assert.equal(button('removeConfirm').props.disabled, true, 'wait for contents before allowing deletion')
  await flush()
  const expanded = row()
  assert.match(textOf(expanded), /dialog.backups.removeTitle.*Selected backup.*dialog.backups.removeDescription/)
  const options = nodes(expanded).find(node => node.props.localePrefix === 'backupDeleteScope')
  const scopeTree = options.type(options.props)
  assert.equal(scopeTree.type, 'fieldset')
  assert.equal(scopeTree.children[0].type, 'legend')
  assert.match(textOf(scopeTree), /backupDeleteScope.legend/)
  const checkboxes = nodes(scopeTree).filter(node => node.props.type === 'checkbox')
  assert.deepEqual(checkboxes.map(node => node.props.value), ['attachments', 'generated'])
  assert.deepEqual(checkboxes.map(node => node.props.checked), [false, false])
  assert.equal(new Set(checkboxes.map(node => node.props.name)).size, 2)
  assert.ok(scopeTree.children.filter(node => node?.type === 'label').every(node => nodes(node).some(child => child.type === 'small')))
  checkboxes[0].props.onChange({ target: { checked: true } })
  const currentOptions = nodes(row()).find(node => node.props.localePrefix === 'backupDeleteScope')
  nodes(currentOptions.type(currentOptions.props)).find(node => node.props.value === 'generated').props.onChange({ target: { checked: true } })
  assert.equal(f.state().removeScope, 'all')
  const staleConfirm = button('removeConfirm')
  button('removeCancel').props.onClick()
  assert.equal(f.state().removePending, null)
  assert.equal(button('removeConfirm'), undefined)
  staleConfirm.props.onClick()
  assert.deepEqual(f.requests.map(request => request.action), ['contents'], 'reopening reuses the in-flight read and stale confirmation remains read-only')
  button('remove').props.onClick()
  assert.equal(f.state().removeScope, 'session', 'reopening uses the narrow default')
  await flush()
})

test('backup confirmation sends the selected scope for all four checkbox combinations', async () => {
  for (const deletionScope of ['session', 'generated', 'attachments', 'all']) {
    const backup = { path: `session-${deletionScope}/backup`, title: 'Backup' }
    const f = fixture(async (action, body) => action === 'contents' ? { contents: sampleBackupContents }
      : action === 'remove' ? { removed: { path: body.path, deletionScope } } : { backups: [] })
    f.set({ backups: [backup] })
    const render = f.render('BackupRow')
    const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
    nodes(row()).find(node => node.props.key === 'remove').props.onClick()
    await flush()
    const contentNode = () => nodes(row()).find(node => node.type?.name === 'BackupContents')
    assert.equal(contentNode()?.props.scope, 'session')
    for (const kind of ['attachments', 'generated']) {
      const options = nodes(row()).find(node => node.props.localePrefix === 'backupDeleteScope')
      const input = nodes(options.type(options.props)).find(node => node.props.value === kind)
      const checked = deletionScope === 'all' || deletionScope === kind
      if (input.props.checked !== checked) input.props.onChange({ target: { checked } })
    }
    assert.equal(contentNode()?.props.scope, deletionScope, 'the displayed file effect follows the selected checkbox scope immediately')
    const confirm = nodes(row()).find(node => node.props.key === 'removeConfirm')
    assert.equal(confirm.props.children, `backupDeleteScope.action.${deletionScope} {}`)
    assert.deepEqual(f.requests.map(request => request.action), ['contents'], 'selection alone does not remove the backup')
    confirm.props.onClick()
    await flush()
    assert.deepEqual(f.requests, [
      { action: 'contents', body: { path: backup.path } },
      { action: 'remove', body: { path: backup.path, deletionScope } }, { action: 'list', body: undefined },
    ])
    assert.equal(f.state().removePending, null)
    assert.equal(f.state().removeBusy, false)
  }
})

test('backup file rows change cleanup and retention labels for each selected scope', () => {
  const f = fixture(async () => ({}))
  const render = f.render('BackupContents')
  const data = { loading: false, error: null, data: sampleBackupContents }
  const expected = {
    session: ['backupFiles.retain', 'backupFiles.retain', 'backupFiles.retain'],
    generated: ['backupFiles.tryClean', 'backupFiles.tryClean', 'backupFiles.retain'],
    attachments: ['backupFiles.retain', 'backupFiles.retain', 'backupFiles.tryClean'],
    all: ['backupFiles.tryClean', 'backupFiles.tryClean', 'backupFiles.tryClean'],
  }
  for (const [scope, labels] of Object.entries(expected)) {
    const tree = render({ contents: data, backup: { path: 'session-a/backup' }, scope, t: translate, actions: f.actions })
    const rows = nodes(tree).filter(node => node.props.className === 'dshsb-backup-file')
    assert.deepEqual(sampleBackupContents.items.map(item => {
      const row = rows.find(candidate => textOf(candidate).includes(item.names[0]))
      return textOf(nodes(row).find(node => node.props.className === 'dshsb-backup-file-status'))
    }), labels.map(key => `${key} {}`), scope)
  }
  const skipped = { ...sampleBackupContents, items: [
    ...sampleBackupContents.items,
    { id: 'generated:skipped', category: 'generated', kind: 'file', names: ['unsafe.dat'], bytes: 0, included: false },
  ] }
  const skippedTree = render({ contents: { loading: false, error: null, data: skipped }, backup: { path: 'session-a/backup' }, scope: 'all', t: translate, actions: f.actions })
  const skippedRow = nodes(skippedTree).find(node => node.props.className === 'dshsb-backup-file' && textOf(node).includes('unsafe.dat'))
  assert.equal(skippedRow.props['data-cleanup'], 'retain')
  assert.match(textOf(skippedRow), /backupFiles.notIncluded/)
  const partial = { ...sampleBackupContents, declared: { ...sampleBackupContents.declared, attachments: false } }
  const partialTree = render({ contents: { loading: false, error: null, data: partial }, backup: { path: 'session-a/backup' }, scope: 'all', t: translate, actions: f.actions })
  assert.match(textOf(partialTree), /backupFiles.partial.*backupFiles.unknown/)
  const oldTree = render({ contents: { loading: false, error: null, data: { ...sampleBackupContents, available: false } }, backup: { path: 'session-a/old' }, scope: 'all', t: translate, actions: f.actions })
  assert.match(textOf(oldTree), /backupFiles.unavailable/)
  assert.doesNotMatch(textOf(oldTree), /backupFiles.empty/)
})

test('browsing one backup shows its recorded files without implying verification or source-file cleanup', () => {
  const f = fixture(async () => { assert.fail('rendering the recorded file list cannot change files') })
  const render = f.render('BackupContents')
  const data = backupContentsWith([
    { ...backupItem('generated'), names: ['empty.txt'], bytes: 0 },
    { ...backupItem('attachments', false), names: ['skipped-upload.txt'] },
  ])
  for (const locale of ['zh', 'en']) {
    const t = translationFor(locale)
    const tree = render({ contents: { loading: false, error: null, data }, backup: { path: 'session-browse/backup' }, mode: 'browse', scope: 'all', t, actions: f.actions })
    const rows = nodes(tree).filter(node => node.props.className === 'dshsb-backup-file')
    assert.equal(rows.length, 2)
    const included = rows.find(row => textOf(row).includes('empty.txt'))
    const excluded = rows.find(row => textOf(row).includes('skipped-upload.txt'))
    assert.match(textOf(included), /empty\.txt.*0 B/)
    assert.equal(nodes(included).some(node => node.props.className === 'dshsb-backup-file-status'), false, 'ordinary captured rows do not repeat their successful inclusion state')
    assert.match(textOf(excluded), new RegExp(t('backupFiles.excluded')))
    assert.ok(rows.every(row => row.props['data-cleanup'] !== 'attempt'))
    for (const key of ['backupFiles.tryClean', 'backupFiles.retain', 'backupFiles.notIncluded', 'verification.check.healthy']) {
      assert.equal(textOf(tree).includes(t(key)), false, 'a manifest listing is not an integrity check or deletion preview')
    }
    assert.equal(nodes(tree).some(node => node.type === 'input'), false, 'snapshot rows do not authorize individual source deletion')
  }
  assert.deepEqual(f.requests, [])
})

test('backup browsing separates uploads from generated sources without losing same-name or unknown files', () => {
  const f = fixture(async () => assert.fail('grouping must only render the recorded manifest'))
  const render = f.render('BackupContents')
  const items = ['generated', 'artifacts', 'attachments', 'future-source'].map(category => ({
    ...backupItem(category), id: 'shared-id', names: ['same-name.txt'],
    kind: category === 'attachments' ? 'artifact' : 'image', openable: true, itemToken: `${category}-token`,
  }))
  const data = backupContentsWith(items, { counts: { generated: 1, artifacts: 1, attachments: 1, 'future-source': 1 }, desktop: { available: true } })
  const tree = render({ contents: { data }, backup: { path: 'session-groups/backup' }, mode: 'browse', t: translationFor('zh'), actions: f.actions })
  const groups = nodes(tree).filter(node => node.props['data-file-group'])
  assert.deepEqual(groups.map(node => node.props['data-file-group']), ['attachments', 'generated', 'other'])
  assert.deepEqual(groups.map(group => textOf(nodes(group).find(node => node.type === 'h5')).replace(/\s+/g, ' ')), ['上传文件 · 1', '生成文件 · 2', '其他文件 · 1'])
  assert.deepEqual(groups.map(group => nodes(group).filter(node => node.props.className === 'dshsb-backup-file').length), [1, 2, 1])
  const rows = nodes(tree).filter(node => node.props.className === 'dshsb-backup-file')
  assert.equal(new Set(rows.map(row => row.props.key)).size, items.length, 'same IDs from different sources remain separate rows')
  const controls = nodes(tree).filter(node => node.type === f.context.BackupFileActions)
  assert.equal(controls.length, items.length)
  for (const item of items) assert.equal(controls.find(node => node.props.item.itemToken === item.itemToken).props.item, item)
  assert.equal(textOf(tree).split('仅 DSH 保存的副本，不含本机原件。').length - 1, 1)
  assert.doesNotMatch(textOf(tree), /已收录|登记对象/)
  assert.deepEqual(f.requests, [])
})

test('backup file lists preserve full recorded originals and archive locations without inventing upload originals', () => {
  const f = fixture(async () => assert.fail('displaying recorded paths must not open or mutate files'))
  const backup = { path: '/fixture/backups/session-paths/snapshot' }
  const original = '/fixture/工作区 with spaces/nested/final report.txt'
  const secondOriginal = '/fixture/工作区 with spaces/another/final report.txt'
  const items = [
    { ...backupItem('generated'), names: ['final report.txt'], sourcePaths: [original, secondOriginal], backupPath: `${backup.path}/.generated-files/report-payload` },
    { ...backupItem('generated', true, 'directory'), id: 'generated:2', names: ['generated directory'], sourcePaths: ['/fixture/工作区 with spaces/generated directory'] },
    { ...backupItem('generated', false), id: 'generated:3', names: ['missing.txt'], sourcePaths: ['/fixture/工作区 with spaces/missing.txt'] },
    { ...backupItem('attachments'), names: ['upload.txt'], sourcePaths: [], backupPath: `${backup.path}/.attachment-files/upload-payload` },
  ]
  const data = backupContentsWith(items)
  const render = f.render('BackupContents')
  for (const mode of ['browse', 'removal']) {
    for (const locale of ['zh', 'en']) {
      const tree = render({ contents: { data }, backup, mode, scope: 'all', t: translationFor(locale), actions: f.actions })
      const rows = nodes(tree).filter(node => node.props.className === 'dshsb-backup-file')
      for (const item of items) {
        const row = rows.find(node => node.props.key === `${item.category}:${item.id}`)
        assert.ok(row)
        const paths = nodes(row).filter(node => node.props.className === 'dshsb-backup-file-path')
        const actual = paths.flatMap(path => nodes(path).filter(node => node.type === 'code').map(textOf))
        assert.deepEqual(actual, [...item.sourcePaths, ...(item.backupPath ? [item.backupPath] : [])], 'every full recorded path remains selectable text, including excluded files and directories')
        if (item.sourcePaths.length > 0 && item.backupPath) {
          assert.notEqual(textOf(paths[0]).replace(original, '').trim(), textOf(paths.at(-1)).replace(item.backupPath, '').trim(), 'original and archive locations have distinct labels')
        }
        if (item.category === 'attachments') assert.equal(paths.length, 1, 'an archived upload does not imply a known local original')
      }
    }
  }
  assert.deepEqual(f.requests, [])
})

test('backup groups hide known empties and preserve unknown or truncated counts', () => {
  const f = fixture(async () => ({}))
  const render = f.render('BackupContents')
  const props = { backup: { path: 'session-groups/backup' }, mode: 'browse', t: translate, actions: f.actions }
  const groupsOf = data => nodes(render({ ...props, contents: { data } })).filter(node => node.props['data-file-group'])
  for (const category of ['attachments', 'generated', 'artifacts']) {
    const groups = groupsOf(backupContentsWith([backupItem(category)]))
    assert.deepEqual(groups.map(node => node.props['data-file-group']), [category === 'attachments' ? 'attachments' : 'generated'])
  }
  const partial = backupContentsWith([], { declared: { generated: true, artifacts: false, attachments: true } })
  const uncertain = groupsOf(partial)
  assert.deepEqual(uncertain.map(node => node.props['data-file-group']), ['generated'])
  assert.match(textOf(uncertain[0]), /backupFiles.unknown/)
  assert.doesNotMatch(textOf(nodes(uncertain[0]).find(node => node.type === 'h5')), /· 0/)
  const data = backupContentsWith([backupItem('generated')], { truncated: true, counts: { generated: 700, artifacts: 2, attachments: 4 } })
  const tree = render({ ...props, contents: { data } })
  const groups = nodes(tree).filter(node => node.props['data-file-group'])
  assert.deepEqual(groups.map(group => textOf(nodes(group).find(node => node.type === 'h5')).replace(/\s+/g, ' ')), ['backupFiles.group.attachments {} · 4', 'backupFiles.group.generated {} · 702'])
  assert.match(textOf(groups[0]), /backupFiles.categoryTruncated.*"count":4/)
  assert.match(textOf(tree), /backupFiles.truncated.*"count":706.*"shown":1/)
  assert.doesNotMatch(textOf(tree), /backupFiles.sessionOnly/)
})

test('browse mode distinguishes a session-only backup, unavailable legacy lists and retriable read errors', async () => {
  const backup = { path: 'session-browse/backup' }
  const f = fixture(async action => {
    assert.equal(action, 'contents')
    return { contents: backupContentsWith() }
  })
  const render = f.render('BackupContents')
  const props = { backup, mode: 'browse', scope: 'all', t: translate, actions: f.actions }
  const empty = render({ ...props, contents: { loading: false, error: null, data: backupContentsWith() } })
  assert.match(textOf(empty), /backupFiles.sessionOnly/)
  assert.doesNotMatch(textOf(empty), /backupFiles\.group\./, 'empty categories do not create repeated empty headings')
  const legacy = render({ ...props, contents: { loading: false, error: null, data: { ...backupContentsWith(), available: false } } })
  assert.match(textOf(legacy), /backupFiles.browseUnavailable/)
  assert.doesNotMatch(textOf(legacy), /backupFiles\.unavailable /, 'ordinary browsing does not mention deleting a backup')
  const failure = render({ ...props, contents: { loading: false, error: 'fixture read error', data: null } })
  assert.match(textOf(failure), /backupFiles.browseLoadFailed.*fixture read error/)
  nodes(failure).find(node => node.props.key === 'retry').props.onClick()
  await flush()
  assert.deepEqual(f.requests, [{ action: 'contents', body: { path: backup.path } }], 'retry only reads this backup')
})

test('backup file opening sends the exact backup and item token without querying current-session files', async () => {
  const f = fixture(async action => {
    assert.equal(action, 'backup-file-action')
    return { opened: true }
  })
  const first = { path: '/fixture/backups/session-a/first', itemId: 'generated:1', itemToken: 'first-item-token' }
  const second = { path: '/fixture/backups/session-a/second', itemId: 'generated:1', itemToken: 'second-item-token' }
  assert.equal((await f.actions.backupFileAction(first, 'open')).opened, true)
  assert.equal((await f.actions.backupFileAction(second, 'open')).opened, true)
  assert.deepEqual(f.requests, [
    { action: 'backup-file-action', body: { ...first, action: 'open' } },
    { action: 'backup-file-action', body: { ...second, action: 'open' } },
  ], 'different backups of the same session must not share a file reference')
})

test('backup browsing mounts direct open controls only for captured files supported by this Host', () => {
  const f = fixture(async () => { throw new Error('Rendering a file list must not query anything') })
  const backup = { path: '/fixture/backups/session-a/first' }
  const good = [
    { ...backupItem('generated'), bytes: 0, openable: true, itemToken: 'generated-token' },
    { ...backupItem('artifacts', true, 'artifact'), openable: true, itemToken: 'artifact-token' },
    { ...backupItem('attachments', true, 'image'), openable: true, itemToken: 'attachment-token' },
  ]
  const unavailable = [
    { ...backupItem('generated', false), id: 'generated:2', openable: true, itemToken: 'skipped-token' },
    { ...backupItem('generated', true, 'directory'), id: 'generated:3', openable: true, itemToken: 'directory-token' },
    { ...backupItem('generated'), id: 'generated:4', openable: false, itemToken: 'closed-token' },
    { ...backupItem('generated'), id: 'generated:5', openable: true },
    { ...backupItem('generated'), id: 'generated:6', openable: true, itemToken: '' },
    { ...backupItem('generated'), id: '', openable: true, itemToken: 'empty-id-token' },
  ]
  const data = backupContentsWith([...good, ...unavailable], { desktop: { available: true, fileManager: 'finder' } })
  const render = f.render('BackupContents')
  const props = { backup, mode: 'browse', scope: 'all', t: translate, actions: f.actions }
  const browse = render({ ...props, contents: { data } })
  const controls = nodes(browse).filter(node => node.type === f.context.BackupFileActions)
  assert.equal(controls.length, 3)
  assert.deepEqual(controls.map(node => node.props.item.itemToken).sort(), good.map(item => item.itemToken).sort())
  for (const item of good) assert.equal(controls.find(node => node.props.item.itemToken === item.itemToken).props.item, item)
  assert.ok(controls.every(node => node.props.backup === backup && node.props.desktop === data.desktop))
  assert.match(textOf(browse), /generated.txt.*0 B/, 'empty files remain eligible for opening')
  for (const desktop of [undefined, { available: false }]) {
    const tree = render({ ...props, contents: { data: { ...data, desktop } } })
    assert.equal(nodes(tree).some(node => node.type === f.context.BackupFileActions), false)
  }
  const removal = render({ ...props, mode: 'removal', contents: { data } })
  assert.equal(nodes(removal).some(node => node.type === f.context.BackupFileActions), false, 'deletion confirmation is not a file-opening gesture')
  assert.deepEqual(f.requests, [])
})

test('one direct open click opens its backup file and reports only an acknowledged success', async () => {
  const f = fixture(async action => {
    assert.equal(action, 'backup-file-action')
    return { opened: true }
  })
  const backup = { path: '/fixture/backups/session-a/first' }
  const item = { ...backupItem('generated'), openable: true, itemToken: 'report-token' }
  f.set({ backups: [backup] })
  const render = f.render('BackupFileActions', true)
  const props = { backup, item, desktop: { available: true }, t: translate, actions: f.actions }
  let tree = render(props)
  const open = nodes(tree).find(node => node.props.key === 'open')
  assert.ok(open, 'opening is immediately available without expanding another menu')
  assert.match(textOf(open), /backupFiles.open/)
  assert.match(open.props['aria-label'], /backupFiles.openLabel.*generated.txt/)
  assert.equal(open.props.disabled, false)
  assert.deepEqual(f.requests, [])
  open.props.onClick()
  await flush()
  tree = render(props)
  assert.deepEqual(f.requests, [{ action: 'backup-file-action', body: {
    path: backup.path, itemId: item.id, itemToken: item.itemToken, action: 'open',
  } }])
  assert.match(textOf(tree), /backupFiles.opened/)
  assert.ok(nodes(tree).some(node => node.props.role === 'status'))
  assert.equal(nodes(tree).some(node => node.props.role === 'alert'), false)
})

test('backup Finder controls reveal the exact snapshot item and use the Host file manager label', async () => {
  for (const locale of ['zh', 'en']) {
    for (const fileManager of ['finder', 'explorer']) {
      const f = fixture(async action => {
        assert.equal(action, 'backup-file-action')
        return { opened: true }
      })
      const backup = { path: '/fixture/backups/session-finder/exact-snapshot' }
      const item = { ...backupItem('generated'), openable: true, itemToken: 'finder-item-token', backupPath: `${backup.path}/.generated-files/report` }
      f.set({ backups: [backup] })
      const t = translationFor(locale)
      const render = f.render('BackupFileActions', true)
      const props = { backup, item, desktop: { available: true, fileManager }, t, actions: f.actions }
      let tree = render(props)
      const reveal = nodes(tree).find(node => node.props.key === 'reveal')
      assert.ok(reveal, 'the Finder action belongs directly to this backup file')
      assert.equal(textOf(reveal), t(fileManager === 'finder' ? 'cleanup.openFinder' : 'cleanup.openReveal'))
      assert.equal(reveal.props.disabled, false)
      assert.ok(nodes(tree).some(node => node.props.key === 'open'), 'default application opening remains available')
      assert.deepEqual(f.requests, [])
      reveal.props.onClick()
      await flush()
      tree = render(props)
      assert.deepEqual(f.requests, [{ action: 'backup-file-action', body: {
        path: backup.path, itemId: item.id, itemToken: item.itemToken, action: 'reveal',
      } }])
      assert.match(textOf(nodes(tree).find(node => node.props.role === 'status')), new RegExp(t('cleanup.revealed')))
      assert.equal(nodes(tree).some(node => node.props.role === 'alert'), false)
    }
  }
})

test('older Host contents retain default opening without offering an unconfirmed archive location', async () => {
  for (const backupPath of [undefined, '', null, 42]) {
    const f = fixture(async (action, body) => {
      assert.equal(action, 'backup-file-action')
      assert.equal(body.action, 'open', 'legacy metadata cannot authorize an archive reveal')
      return { opened: true }
    })
    const backup = { path: '/fixture/backups/session-legacy/exact-snapshot' }
    const item = { ...backupItem('generated'), openable: true, itemToken: 'legacy-item-token', backupPath }
    f.set({ backups: [backup] })
    const render = f.render('BackupFileActions', true)
    const props = { backup, item, desktop: { available: true, fileManager: 'finder' }, t: translate, actions: f.actions }
    const tree = render(props)
    assert.equal(nodes(tree).some(node => node.props.key === 'reveal'), false, 'only a Host-confirmed archive path enables the new Finder action')
    const open = nodes(tree).find(node => node.props.key === 'open')
    assert.ok(open)
    assert.equal(open.props.disabled, false)
    open.props.onClick()
    await flush()
    assert.deepEqual(f.requests, [{ action: 'backup-file-action', body: {
      path: backup.path, itemId: item.id, itemToken: item.itemToken, action: 'open',
    } }])
    assert.match(textOf(render(props)), /backupFiles.opened/)
  }
})

test('failed and unacknowledged Finder reveals do not claim a location and remain retryable', async () => {
  let attempts = 0
  const f = fixture(async (action, body) => {
    assert.equal(action, 'backup-file-action')
    assert.equal(body.action, 'reveal')
    if (++attempts === 1) throw new Error('Archived file is missing')
    return { opened: attempts > 2 }
  })
  const backup = { path: '/fixture/backups/session-finder/exact-snapshot' }
  const item = { ...backupItem('attachments'), openable: true, itemToken: 'upload-token', backupPath: `${backup.path}/.attachment-files/upload` }
  f.set({ backups: [backup] })
  const render = f.render('BackupFileActions', true)
  const props = { backup, item, desktop: { available: true, fileManager: 'finder' }, t: translate, actions: f.actions }
  let tree = render(props)
  for (let attempt = 1; attempt <= 3; attempt++) {
    nodes(tree).find(node => node.props.key === 'reveal').props.onClick()
    await flush()
    tree = render(props)
    assert.equal(nodes(tree).find(node => node.props.key === 'reveal').props.disabled, false)
    if (attempt < 3) {
      assert.ok(nodes(tree).some(node => node.props.role === 'alert'))
      assert.equal(nodes(tree).some(node => node.props.role === 'status'), false)
      if (attempt === 1) assert.match(textOf(tree), /Archived file is missing/)
    } else {
      assert.match(textOf(tree), /cleanup.revealed/)
      assert.equal(nodes(tree).some(node => node.props.role === 'alert'), false)
    }
  }
})

test('pending Finder reveals block both file actions and stale callbacks recheck backup mutation state', async () => {
  let finish
  const response = new Promise(resolve => { finish = resolve })
  const f = fixture(async () => response)
  const backup = { path: '/fixture/backups/session-finder/exact-snapshot' }
  const item = { ...backupItem('generated'), openable: true, itemToken: 'report-token', backupPath: `${backup.path}/.generated-files/report` }
  f.set({ backups: [backup] })
  const render = f.render('BackupFileActions', true)
  const props = { backup, item, desktop: { available: true, fileManager: 'finder' }, t: translate, actions: f.actions }
  const initial = render(props)
  const staleReveal = nodes(initial).find(node => node.props.key === 'reveal')
  const staleOpen = nodes(initial).find(node => node.props.key === 'open')
  staleReveal.props.onClick()
  staleOpen.props.onClick()
  staleReveal.props.onClick()
  let tree = render(props)
  assert.equal(f.requests.length, 1, 'open and reveal share the same in-flight action guard')
  for (const key of ['open', 'reveal']) assert.equal(nodes(tree).find(node => node.props.key === key).props.disabled, true)
  finish({ opened: true })
  await flush()
  tree = render(props)
  const currentReveal = nodes(tree).find(node => node.props.key === 'reveal')
  const currentOpen = nodes(tree).find(node => node.props.key === 'open')
  for (const blocked of [{ removeBusy: true }, { restoreBusy: true }, { removePending: backup.path }, { backupRemovalPending: [backup] }]) {
    f.set({ removeBusy: false, restoreBusy: false, removePending: null, backupRemovalPending: null, ...blocked })
    tree = render(props)
    for (const key of ['open', 'reveal']) assert.equal(nodes(tree).find(node => node.props.key === key).props.disabled, true)
    currentReveal.props.onClick()
    currentOpen.props.onClick()
  }
  assert.equal(f.requests.length, 1, 'stale handlers cannot reveal or open while a backup is being changed')
})

test('failed and unacknowledged backup opens show an inline error and remain retryable', async () => {
  let attempts = 0
  const f = fixture(async action => {
    assert.equal(action, 'backup-file-action')
    if (++attempts === 1) throw new Error('Backup file is missing')
    return { opened: attempts > 2 }
  })
  const backup = { path: '/fixture/backups/session-a/first' }
  const item = { ...backupItem('artifacts', true, 'artifact'), openable: true, itemToken: 'artifact-token' }
  f.set({ backups: [backup] })
  const render = f.render('BackupFileActions', true)
  const props = { backup, item, desktop: { available: true }, t: translate, actions: f.actions }
  let tree = render(props)
  for (let attempt = 1; attempt <= 3; attempt++) {
    nodes(tree).find(node => node.props.key === 'open').props.onClick()
    await flush()
    tree = render(props)
    assert.equal(nodes(tree).find(node => node.props.key === 'open').props.disabled, false)
    if (attempt < 3) {
      assert.ok(nodes(tree).some(node => node.props.role === 'alert'))
      assert.doesNotMatch(textOf(tree), /backupFiles.opened/)
      if (attempt === 1) assert.match(textOf(tree), /Backup file is missing/)
    } else {
      assert.match(textOf(tree), /backupFiles.opened/)
      assert.equal(nodes(tree).some(node => node.props.role === 'alert'), false)
    }
  }
  assert.equal(f.requests.length, 3)
})

test('pending backup opening blocks repeated clicks and backup mutations block old handlers', async () => {
  let finish
  const response = new Promise(resolve => { finish = resolve })
  const f = fixture(async () => response)
  const backup = { path: '/fixture/backups/session-a/first' }
  const item = { ...backupItem('attachments'), openable: true, itemToken: 'upload-token' }
  f.set({ backups: [backup] })
  const render = f.render('BackupFileActions', true)
  const props = { backup, item, desktop: { available: true }, t: translate, actions: f.actions }
  const staleOpen = nodes(render(props)).find(node => node.props.key === 'open')
  staleOpen.props.onClick()
  staleOpen.props.onClick()
  let tree = render(props)
  assert.equal(f.requests.length, 1, 'a stale callback cannot open the same file twice while pending')
  assert.equal(nodes(tree).find(node => node.props.key === 'open').props.disabled, true)
  assert.match(textOf(tree), /backupFiles.opening/)
  finish({ opened: true })
  await flush()
  tree = render(props)
  assert.equal(nodes(tree).find(node => node.props.key === 'open').props.disabled, false)
  const currentOpen = nodes(tree).find(node => node.props.key === 'open')
  for (const blocked of [{ removeBusy: true }, { restoreBusy: true }, { removePending: backup.path }, { backupRemovalPending: [backup] }]) {
    f.set({ removeBusy: false, restoreBusy: false, removePending: null, backupRemovalPending: null, ...blocked })
    assert.equal(nodes(render(props)).find(node => node.props.key === 'open').props.disabled, true)
    currentOpen.props.onClick()
  }
  assert.equal(f.requests.length, 1, 'already rendered handlers re-read the current mutation state')
})

test('backup deletion waits for read-only file contents and blocks removal on list errors', async () => {
  let reads = 0
  const backup = { path: 'session-a/backup', title: 'Backup' }
  const f = fixture(async (action, body) => {
    if (action === 'contents' && ++reads === 1) throw new Error('manifest unavailable')
    if (action === 'contents') return { contents: sampleBackupContents }
    if (action === 'remove') return { removed: { path: body.path, deletionScope: 'session' } }
    return { backups: [] }
  })
  f.set({ backups: [backup] })
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
  nodes(row()).find(node => node.props.key === 'remove').props.onClick()
  assert.equal(nodes(row()).find(node => node.props.key === 'removeConfirm').props.disabled, true)
  await flush()
  const showContents = () => f.render('BackupContents')({
    contents: f.state().backupContents[backup.path], backup, scope: f.state().removeScope, t: translate, actions: f.actions,
  })
  assert.match(textOf(showContents()), /backupFiles.loadFailed.*manifest unavailable/)
  const failed = row()
  assert.equal(nodes(failed).find(node => node.props.key === 'removeConfirm').props.disabled, true)
  nodes(showContents()).find(node => node.props.key === 'retry').props.onClick()
  await flush()
  assert.equal(nodes(row()).find(node => node.props.key === 'removeConfirm').props.disabled, false)
  nodes(row()).find(node => node.props.key === 'removeConfirm').props.onClick()
  await flush()
  assert.deepEqual(f.requests.map(request => request.action), ['contents', 'contents', 'remove', 'list'])
})

test('failed backup confirmation keeps the backup and its scope for a deliberate narrower retry', async () => {
  const backup = { path: 'session-a/backup', title: 'Backup' }
  const f = fixture(async () => { throw new Error('backup in use') })
  f.set({ backups: [backup], backupContents: { [backup.path]: { loading: false, data: sampleBackupContents, error: null } } })
  f.store.setRemovePending(backup.path)
  f.store.setRemoveScope('all')
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
  nodes(row()).find(node => node.props.key === 'removeConfirm').props.onClick()
  await flush()
  assert.deepEqual(f.state().backups, [backup])
  assert.equal(f.state().removePending, backup.path)
  assert.equal(f.state().removeScope, 'all')
  assert.equal(f.state().removeBusy, false)
  assert.match(f.state().error.params.message, /backup in use/)
  const options = nodes(row()).find(node => node.props.localePrefix === 'backupDeleteScope')
  const checkboxes = nodes(options.type(options.props)).filter(node => node.props.type === 'checkbox')
  assert.deepEqual(checkboxes.map(node => node.props.value), ['attachments', 'generated'])
  assert.deepEqual(checkboxes.map(node => node.props.checked), [true, true])
  assert.ok(checkboxes.every(node => node.props.disabled === false))
  checkboxes.find(node => node.props.value === 'generated').props.onChange({ target: { checked: false } })
  nodes(row()).find(node => node.props.key === 'removeConfirm').props.onClick()
  await flush()
  assert.deepEqual(f.requests, [
    { action: 'remove', body: { path: backup.path, deletionScope: 'all' } },
    { action: 'remove', body: { path: backup.path, deletionScope: 'attachments' } },
  ])
  assert.equal(f.state().removeScope, 'attachments')
})

test('busy backup confirmation disables all related controls and prevents repeated or stale clicks', async () => {
  const backup = { path: 'session-a/backup', title: 'Backup' }
  let resolveRemoval
  const pending = new Promise(resolve => { resolveRemoval = resolve })
  const f = fixture(async action => action === 'remove' ? pending : { backups: [] })
  f.store.openDialog('backups')
  f.set({ backups: [backup], backupContents: { [backup.path]: { loading: false, data: sampleBackupContents, error: null } } })
  f.store.setRemovePending(backup.path)
  f.store.setRemoveScope('all')
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
  const staleConfirm = nodes(row()).find(node => node.props.key === 'removeConfirm')
  staleConfirm.props.onClick()
  staleConfirm.props.onClick()
  await flush()
  const busy = row()
  assert.equal(busy.props['aria-busy'], true)
  assert.match(textOf(busy), /dialog.backups.removing/)
  assert.ok(nodes(busy).filter(node => node.type === 'Button').every(node => node.props.disabled))
  const options = nodes(busy).find(node => node.props.localePrefix === 'backupDeleteScope')
  const fieldset = options.type(options.props)
  assert.equal(fieldset.props.disabled, true)
  assert.ok(nodes(fieldset).filter(node => node.props.type === 'checkbox').every(node => node.props.disabled))
  nodes(fieldset).find(node => node.props.value === 'generated').props.onChange({ target: { checked: false } })
  nodes(busy).find(node => node.props.key === 'removeCancel').props.onClick()
  const other = render({ backup: { path: 'session-b/backup' }, pending: false, t: translate, actions: f.actions })
  assert.ok(nodes(other).filter(node => node.type === 'Button').every(node => node.props.disabled))
  const manager = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  assert.equal(manager.props.footer.props.disabled, true)
  const viewButtons = nodes(manager.props.children).filter(node => node.props.className === 'dshsb-cleanup-view')
  assert.equal(viewButtons.length, 3)
  assert.ok(viewButtons.every(button => button.props.disabled))
  viewButtons.find(button => button.props.key === 'operations').props.onClick()
  manager.props.onClose()
  manager.props.footer.props.onClick()
  assert.equal(f.state().dialog, 'backups')
  assert.equal(f.state().removePending, backup.path)
  assert.equal(f.state().removeScope, 'all')
  assert.deepEqual(f.requests, [{ action: 'remove', body: { path: backup.path, deletionScope: 'all' } }])
  resolveRemoval({ removed: { path: backup.path, deletionScope: 'all' } })
  await flush()
  assert.equal(f.state().removeBusy, false)
  assert.equal(f.state().removePending, null)
  staleConfirm.props.onClick()
  assert.deepEqual(f.requests.map(request => request.action), ['remove', 'list'])
})

test('single-delete errors reset after close and when opening a different session', async () => {
  const f = fixture(async () => { throw new Error('first request failed') })
  const render = f.render('DeleteOneDialog', true)
  f.store.openDeleteOne('session-a', 'A')
  render({ open: true, t: translate, actions: f.actions }); await flush()
  confirmButton(render({ open: true, t: translate, actions: f.actions })).props.onClick()
  await flush()
  const failed = render({ open: true, t: translate, actions: f.actions })
  assert.match(textOf(failed.props.children), /first request failed/)
  failed.props.onClose()
  assert.equal(f.state().deleteReq, null)
  assert.equal(render({ open: false, t: translate, actions: f.actions }), null)
  f.store.openDeleteOne('session-a', 'A')
  assert.doesNotMatch(textOf(render({ open: true, t: translate, actions: f.actions })), /first request failed/)
  render({ open: true, t: translate, actions: f.actions }); await flush()
  confirmButton(render({ open: true, t: translate, actions: f.actions })).props.onClick()
  await flush()
  f.store.openDeleteOne('session-b', 'B')
  assert.doesNotMatch(textOf(render({ open: true, t: translate, actions: f.actions })), /first request failed/)
})

for (const code of ['gateway/internal', 'workspace/session-active']) {
  test(`an old single-delete ${code} response cannot alter a new session dialog`, async () => {
    let reject
    const pending = new Promise((_resolve, rejectRequest) => { reject = rejectRequest })
    const f = fixture(() => pending)
    const render = f.render('DeleteOneDialog', true)
    f.store.openDeleteOne('session-a', 'A')
    render({ open: true, t: translate, actions: f.actions }); await flush()
    confirmButton(render({ open: true, t: translate, actions: f.actions })).props.onClick()
    f.store.openDeleteOne('session-b', 'B')
    assert.equal(f.state().deleteReq.sessionId, 'session-a', 'the normal UI cannot switch a pending deletion')
    f.set({ deleteReq: { sessionId: 'session-b', displayTitle: 'B', activity: [] } })
    render({ open: true, t: translate, actions: f.actions })
    reject(Object.assign(new Error('old failure'), {
      code, details: { activity: [{ kind: 'agent', items: [{ id: 'run-a' }] }] },
    }))
    await flush()
    const current = render({ open: true, t: translate, actions: f.actions })
    assert.equal(f.state().deleteReq.sessionId, 'session-b')
    assert.deepEqual(plain(f.state().deleteReq.activity), [])
    assert.doesNotMatch(textOf(current), /old failure/)
    assert.match(current.props.title, /deleteOne.title/)
  })
}

test('localized deletion details distinguish backup outcomes and avoid guessing warning causes', () => {
  const zh = translationFor('zh')
  const en = translationFor('en')
  const counts = { created: 3, updated: 2, reused: 1 }
  assert.match(zh('status.batchDeleteBackups', counts), /新建 3 个，更新 2 个，复用 1 个/)
  assert.match(en('status.batchDeleteBackups', counts), /3 created, 2 updated, 1 reused/)
  assert.match(zh('status.stopWarning'), /复查.*空闲/)
  assert.match(en('status.stopWarning'), /stop service.*confirmed.*idle/)
  for (const t of [zh, en]) {
    const text = t('status.deleteWarning', { message: 'history damaged' })
    assert.match(text, /history damaged/)
    assert.doesNotMatch(text, /清理失败|cleanup failed/)
  }
})

test('both confirmations default to unchecked categories and cancel without requests', async () => {
  for (const locale of ['zh', 'en']) for (const batch of [false, true]) {
    const f = fixture(async () => assert.fail('unexpected request'))
    const t = translationFor(locale)
    if (batch) { f.set({ ids: ['session-a', 'session-b'] }); f.store.openDialog('confirmDelete') }
    else f.store.openDeleteOne('session-a', 'Session A')
    const render = f.render(batch ? 'ConfirmDeleteDialog' : 'DeleteOneDialog', true)
    const props = { open: true, t, actions: f.actions }
    const dialog = render(props)
    const options = nodes(dialog.props.children).find(node => node.type === f.context.TrashFileOptions)
    const inputs = nodes(options.type(options.props)).filter(node => node.props.type === 'checkbox')
    assert.deepEqual(inputs.map(node => node.props.checked), [false, false])
    dialog.props.onClose()
    confirmButton(dialog).props.onClick()
    await flush()
    assert.deepEqual(f.requests, [])
  }
})

test('an activity refusal preserves the single-session file choice for the stop retry', async () => {
  const id = 'session-stop-first'
  const activity = [{ kind: 'agent', items: [{ id: 'fixture-run', label: 'Fixture run' }] }]
  const f = fixture(async (action, body) => {
    if (action === 'trash-delete-preview') {
      if (!body.stopActivity) throw Object.assign(new Error('active'), { code: 'workspace/session-active', details: { activity } })
      return { token: 'after-stop' }
    }
    assert.equal(action, 'trash-delete')
    return { deleted: true, warnings: ['cache unavailable'] }
  })
  f.store.openDeleteOne(id, 'Activity fixture')
  const render = f.render('DeleteOneDialog', true)
  const dialog = () => render({ open: true, t: translate, actions: f.actions })
  const options = nodes(dialog().props.children).find(node => node.type === f.context.TrashFileOptions)
  nodes(options.type(options.props)).filter(node => node.props.type === 'checkbox')[1].props.onChange({ currentTarget: { checked: true } })
  dialog(); await flush()
  confirmButton(dialog()).props.onClick()
  await flush()
  assert.equal(dialog().props.title, 'deleteOne.stopTitle {}')
  assert.match(textOf(dialog().props.children), /Fixture run/)
  confirmButton(dialog()).props.onClick()
  await flush()
  assert.deepEqual(f.requests, [
    { action: 'trash-delete-preview', body: { sessionIds: [id], deletionScope: 'generated' } },
    { action: 'trash-delete-preview', body: { sessionIds: [id], deletionScope: 'generated', stopActivity: true } },
    { action: 'trash-delete', body: { token: 'after-stop' } },
  ])
  assert.equal(f.state().deleteReq, null)
  assert.deepEqual(f.state().status.details, ['cache unavailable'])
  assert.deepEqual(f.refreshes, ['refreshList', id])
})

test('batch confirms one token and preserves all selections on a shared reference', async () => {
  const ids = ['session-a', 'session-b']
  let reject
  const f = fixture(async action => action === 'trash-delete-preview' ? { token: 'batch' } : new Promise((_resolve, fail) => { reject = fail }))
  f.set({ ids, selecting: true })
  f.store.openDialog('confirmDelete')
  const render = f.render('ConfirmDeleteDialog', true)
  const props = { open: true, t: translate, actions: f.actions }
  render(props); await flush()
  const initial = render(props)
  confirmButton(initial).props.onClick()
  confirmButton(initial).props.onClick()
  initial.props.onClose()
  await flush()
  assert.equal(f.state().dialog, 'confirmDelete')
  assert.equal(confirmButton(render(props)).props.disabled, true)
  assert.deepEqual(f.requests, [
    { action: 'trash-delete-preview', body: { sessionIds: ids, deletionScope: 'session' } },
    { action: 'trash-delete', body: { token: 'batch' } },
  ])
  reject(Object.assign(new Error('shared'), { code: 'session-backup/trash-shared', details: { conflicts: [
    { category: 'generated', path: '/fixture/output.txt', sessionId: 'session-reader' },
  ] } }))
  await flush()
  assert.equal(f.state().dialog, null)
  assert.deepEqual(f.state().ids, ids)
  assert.deepEqual(f.state().error, { key: 'trash.shared', details: [{ key: 'trash.sharedLine', params: {
    category: 'trash.generated {}', path: '/fixture/output.txt', sessionId: 'session-reader',
  } }] })
  assert.deepEqual(f.refreshes, [])
})

test('session trash requires a separate confirmation to remove a whole entry', async () => {
  const entry = { id: 'entry', state: 'deleted', scope: 'all', deletedAt: Date.now(), expiresAt: Date.now() + 60_000,
    sessions: [{ sessionId: 'session-a', title: 'A' }, { sessionId: 'session-b', title: 'B' }] }
  let entries = [entry]
  const f = fixture(async action => {
    if (action === 'trash-list') return { entries, damaged: [] }
    assert.equal(action, 'trash-purge')
    entries = []
    return { purged: true }
  })
  const render = f.render('SessionTrashPanel', true)
  const panel = () => render({ t: translate, actions: f.actions })
  const button = key => nodes(panel()).find(node => node.props.children === key + ' {}')
  panel()
  await flush()
  assert.ok(button('trash.restore'))
  button('trash.purge').props.onClick()
  assert.match(textOf(panel()), /trash.purgeWarning.*count.*2/)
  assert.equal(f.requests.length, 1)
  button('dialog.delete.cancel').props.onClick()
  assert.equal(button('trash.confirmPurge'), undefined)
  button('trash.purge').props.onClick()
  const confirm = button('trash.confirmPurge')
  confirm.props.onClick()
  confirm.props.onClick()
  await flush()
  assert.deepEqual(f.requests, [
    { action: 'trash-list', body: undefined }, { action: 'trash-purge', body: { id: entry.id, confirmed: true } },
    { action: 'trash-list', body: undefined },
  ])
  assert.match(textOf(panel()), /trash.purged/)
})

for (const kind of ['backup', 'delete']) {
  test(`${kind} batches display each recording warning and operation ID after later successes`, async () => {
    const ids = ['session-warning-one', 'session-warning-two', 'session-clean-tail']
    const f = fixture(async (action, body) => {
      assert.equal(action, kind === 'backup' ? 'create' : 'delete')
      const warned = body.sessionId !== ids[2]
      return { [kind === 'backup' ? 'backup' : 'deleted']: { deleted: true,
        ...(warned ? { recordingWarning: { message: `recording failed for ${body.sessionId}` } } : {}),
        ...(kind === 'backup' && warned ? { warnings: [`corrupt history retained: /fixture/${body.sessionId}`] } : {}),
      } }
    })
    if (kind === 'backup') await f.actions.backupMany(ids)
    else await f.actions.deleteMany(ids)
    assert.equal(f.state().operationWarnings.length, 2)
    assert.equal(f.state().status.key, kind === 'backup' ? 'status.backupCreated' : 'status.deleted')
    assert.equal(f.state().error, null)
    for (const locale of ['zh', 'en']) {
      const t = translationFor(locale)
      const text = textOf(f.render('OperationNotice')({ t, actions: f.actions }))
      assert.ok(text.includes(t(f.state().status.key, f.state().status.params)))
      for (const index of [0, 1]) {
        assert.ok(text.includes(t('operations.recordingWarning', { id: f.wireRequests[index].body.operationId, message: `recording failed for ${ids[index]}` })))
        if (kind === 'backup') assert.ok(text.includes(`corrupt history retained: /fixture/${ids[index]}`))
      }
    }
    assert.equal(f.requests.length, 3, 'warnings cannot automatically replay a successful mutation')
  })
}

test('single backup warnings are success details and a later clean operation retires recording notices', async () => {
  let warned = true
  const f = fixture(async () => ({ backup: warned ? { warnings: ['history attachment part is corrupt: /fixture/history'], recordingWarning: 'receipt unavailable' } : {} }))
  f.store.openDialog('backups')
  await f.actions.backupOne('session-warning')
  const t = translationFor('en')
  let text = textOf(f.render('BackupsDialog')({ open: true, t, actions: f.actions }).props.children)
  assert.match(text, /Backed up 1 sessions/)
  assert.match(text, /Backup completed with warnings: history attachment part is corrupt: \/fixture\/history/)
  assert.match(text, /record could not be saved: receipt unavailable/)
  assert.equal(f.state().backupError, null)
  warned = false
  await f.actions.backupOne('session-clean')
  text = textOf(f.render('BackupsDialog')({ open: true, t, actions: f.actions }).props.children)
  assert.equal(text.includes('receipt unavailable'), false)
  assert.deepEqual(f.state().operationWarnings, [])
})

test('single remove renders its stored recording warning after either refresh outcome without duplicate notices', async () => {
  const backup = { path: '/fixture/session-backups/session-recording/snapshot' }
  for (const refreshFails of [false, true]) {
    const f = fixture(async (action, body) => {
      if (action === 'remove') return { removed: { path: body.path, trashed: true, trashPath: '/Users/fixture/.Trash/recording', recordingWarning: 'remove receipt unavailable' } }
      if (refreshFails) throw new Error('list unavailable')
      return { backups: [] }
    })
    f.store.openDialog('backups')
    f.set({ backups: [backup], backupSelection: [backup.path] })
    seedBackupContents(f, [backup], backupContentsWith())
    await f.actions.removeOne(backup)
    assert.equal(f.state().backupStatus.warning, 'remove receipt unavailable')
    const t = translationFor('en')
    const render = () => textOf(f.render('BackupsDialog')({ open: true, t, actions: f.actions }).props.children)
    assert.equal(render().split('remove receipt unavailable').length - 1, 1)
    f.set({ operationWarning: null, operationWarnings: [] })
    const text = render()
    assert.ok(text.includes(t('status.backupTrashed')))
    assert.ok(text.includes(t('operations.recordingWarning', { id: f.wireRequests[0].body.operationId, message: 'remove receipt unavailable' })), 'backupStatus.warning is independently rendered')
    assert.deepEqual(f.requests.map(request => request.action), ['remove', 'list'])
  }
})

test('session file details stay lazy, reuse unchanged cached rows, and nested path toggles do not reload the session', async () => {
  let fingerprint = 'inventory-v1'
  const f = fixture(async (action, body) => {
    assert.equal(action, 'cleanup-files')
    assert.equal(body.sessionId, 'session-a')
    return { files: [{ source: 'artifacts', id: 'file-id', name: 'report.txt', kind: 'artifact', bytes: 20, status: 'registered', available: true, paths: ['/fixture/report.txt'] }], errors: [], fingerprint }
  })
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', title: 'Session title', count: 1, bytes: 20, fingerprint }, desktop: { available: true }, t: translate, actions: f.actions }
  let tree = render(props)
  assert.equal(f.requests.length, 0)
  assert.match(textOf(tree), /Session title/)
  const expand = nodes(tree).find(node => node.props.className === 'dshsb-session-toggle')
  assert.equal(expand.props['aria-expanded'], false)
  expand.props.onClick()
  render(props)
  await flush()
  tree = render(props)
  assert.match(textOf(tree), /report.txt/)
  assert.equal(f.requests.length, 1)
  assert.equal(nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props['aria-expanded'], true)
  assert.equal(tree.props.onToggle, undefined, 'Nested diagnostics or path choices cannot trigger a session reload')
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props)
  await flush()
  tree = render(props)
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  tree = render(props)
  assert.match(textOf(tree), /report.txt/, 'cached rows remain visible as the same session is reopened')
  await flush()
  assert.equal(f.requests.length, 1, 'reopening without an inventory revision reuses the previous response')
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props)
  tree = render({ ...props, revision: 1 })
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  tree = render({ ...props, revision: 1 })
  assert.match(textOf(tree), /report.txt/, 'an inventory refresh with the same summary keeps cached details')
  await flush()
  assert.equal(f.requests.length, 1, 'unchanged inventory summary does not trigger another detail request')
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render({ ...props, revision: 1 })
  fingerprint = 'inventory-v2'
  const changedProps = { ...props, revision: 2, group: { ...props.group, fingerprint } }
  tree = render(changedProps)
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(changedProps)
  await flush()
  assert.equal(f.requests.length, 2, 'a changed server fingerprint refetches details even when counts and bytes match')
  render({ ...changedProps, detailRevision: 1 })
  await flush()
  assert.equal(f.requests.length, 3, 'a cleanup result advances the detail revision and forces revalidation')
})

test('a failed file-details refresh keeps the last successful rows visible', async () => {
  let calls = 0
  const f = fixture(async () => {
    calls += 1
    if (calls > 1) throw new Error('refresh unavailable')
    return { files: [{ source: 'artifacts', id: 'file-id', name: 'known-report.txt', kind: 'artifact', bytes: 20, status: 'registered', available: true, paths: ['/fixture/report.txt'] }], errors: [], fingerprint: 'v1' }
  })
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', title: 'Session', count: 1, bytes: 20, fingerprint: 'v1' }, revision: 0, desktop: {}, t: translate, actions: f.actions }
  let tree = render(props)
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props); await flush(); tree = render(props)
  assert.match(textOf(tree), /known-report.txt/)
  const changedProps = { ...props, group: { ...props.group, fingerprint: 'v2' }, revision: 1 }
  render(changedProps); await flush(); tree = render(changedProps)
  assert.match(textOf(tree), /known-report.txt/, 'the previous successful response is retained after a failed refresh')
  assert.match(textOf(tree), /refresh unavailable/)
  assert.equal(calls, 2)
})

test('path choices keep default open, reveal and copy without listing applications', async () => {
  const f = fixture(async () => ({ opened: true }))
  const render = f.render('CleanupFilePath', true)
  const props = { file: { source: 'artifacts', id: 'file-id', available: true }, path: '/fixture/report.txt', sessionId: 'session-a', desktop: { available: true, fileManager: 'finder' }, t: translate, actions: f.actions }
  let tree = render(props)
  assert.equal(f.requests.length, 0)
  nodes(tree).find(node => node.props.className === 'dshsb-path-trigger').props.onClick()
  tree = render(props)
  await flush()
  tree = render(props)
  assert.deepEqual(f.requests, [], 'Expanding path actions does not request an application list')
  assert.equal(nodes(tree).some(node => node.type === 'select'), false)
  assert.equal(nodes(tree).some(node => node.props.key === 'selected-application'), false)
  for (const [key, action] of [['default', 'open'], ['reveal', 'reveal']]) {
    nodes(tree).find(node => node.props.key === key).props.onClick()
    await flush()
    assert.equal(f.requests.at(-1).body.action, action)
    tree = render(props)
  }
  nodes(tree).find(node => node.props.key === 'copy').props.onClick()
  await flush()
  assert.deepEqual(f.clipboard, ['/fixture/report.txt'])
  assert.equal(f.requests.length, 2)
})

test('unavailable files or Host desktop keep copying available and hide native actions', async () => {
  for (const [available, desktop] of [[false, true], [true, false]]) {
    const f = fixture(async () => { throw new Error('Native request must not run') })
    const props = { file: { source: 'artifacts', id: 'missing', available }, path: '/fixture/missing.txt', sessionId: 'session-a', desktop: { available: desktop }, t: translate, actions: f.actions }
    const render = f.render('CleanupFilePath', true)
    let tree = render(props)
    nodes(tree).find(node => node.props.className === 'dshsb-path-trigger').props.onClick()
    tree = render(props)
    await flush()
    assert.equal(f.requests.length, 0)
    assert.equal(nodes(tree).some(node => node.props.key === 'default'), false)
    nodes(tree).find(node => node.props.key === 'copy').props.onClick()
    await flush()
    assert.deepEqual(f.clipboard, ['/fixture/missing.txt'])
  }
})

test('a failed native gesture shows an inline error instead of reporting success', async () => {
  const f = fixture(async () => { throw new Error('Registered file changed; refresh') })
  const render = f.render('CleanupFilePath', true)
  const props = { file: { source: 'artifacts', id: 'id', available: true }, path: '/fixture/file.txt', sessionId: 'session-a', desktop: { available: true }, t: translate, actions: f.actions }
  let tree = render(props)
  nodes(tree).find(node => node.props.className === 'dshsb-path-trigger').props.onClick()
  tree = render(props)
  nodes(tree).find(node => node.props.key === 'reveal').props.onClick()
  await flush()
  const result = render(props)
  assert.match(textOf(result), /Registered file changed/)
  assert.doesNotMatch(textOf(result), /cleanup.revealed/)
  assert.ok(nodes(result).some(node => node.props.role === 'alert'))
})


test('normal retained-upload reasons do not use an error style', async () => {
  const f = fixture(async () => ({ files: [{ source: 'attachments', id: 'image:hash', name: 'photo.png', kind: 'image', status: 'referenced', reason: 'Still referenced', bytes: 20, paths: [] }], errors: [] }))
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', count: 1, bytes: 20 }, t: translate, actions: f.actions }
  const tree = render(props)
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props)
  await flush()
  const result = render(props)
  const reason = nodes(result).find(node => textOf(node) === 'Still referenced')
  assert.ok(reason)
  assert.notEqual(reason.props.className, 'dshsb-error')
  assert.match(textOf(result), /cleanup.fileStatus.referenced/)
})

test('backups show inline file management on the same page with separate operations and trash views', () => {
  const f = fixture(async () => ({}))
  f.store.openDialog('backups')
  f.store.setBackupFilesExpanded(true)
  f.store.closeDialog()
  f.store.openDialog('backups')
  assert.equal(f.state().backupView, 'backups', 'each opening starts at backup history')
  assert.equal(f.state().backupFilesExpanded, false, 'file management starts folded')
  const render = f.render('BackupsDialog')
  const props = { open: true, t: translate, actions: f.actions }
  const panel = (tree, id) => nodes(tree.props.children).find(node => node.props.id === id)
  const buttons = tree => nodes(tree.props.children).filter(node => node.props.className === 'dshsb-cleanup-view')
  const toggle = tree => nodes(tree.props.children).find(node => node.props['aria-controls'] === 'dshsb-associated-files-content')
  let dialog = render(props)
  assert.equal(dialog.props.className, 'dshsb-cleanup-dialog')
  assert.equal(dialog.props.contentClassName, 'dshsb-cleanup')
  assert.deepEqual(buttons(dialog).map(button => button.props.key), ['backups', 'operations', 'trash'])
  assert.deepEqual(buttons(dialog).map(button => button.props['aria-controls']), ['dshsb-backups-backups', 'dshsb-backups-operations', 'dshsb-backups-trash'])
  assert.deepEqual(buttons(dialog).map(button => button.props['aria-pressed']), [true, false, false])
  assert.equal(panel(dialog, 'dshsb-backups-backups').props.hidden, false)
  assert.equal(panel(dialog, 'dshsb-backups-files'), undefined)
  assert.equal(panel(dialog, 'dshsb-backups-settings'), undefined)
  assert.equal(toggle(dialog).props['aria-expanded'], false)
  assert.equal(nodes(dialog.props.children).some(node => node.type === 'CleanupFileInventory'), false, 'folded management does not query all sessions')
  toggle(dialog).props.onClick()
  dialog = render(props)
  assert.equal(f.state().backupView, 'backups', 'opening file management stays on the backup page')
  assert.equal(toggle(dialog).props['aria-expanded'], true)
  const inventory = nodes(dialog.props.children).find(node => node.type === 'CleanupFileInventory')
  assert.ok(inventory)
  assert.ok(nodes(panel(dialog, 'dshsb-backups-backups')).includes(inventory), 'file controls belong to the visible backup page')
  assert.ok(nodes(dialog.props.children).some(node => node.props.id === toggle(dialog).props['aria-controls']))
  buttons(dialog).find(button => button.props.key === 'operations').props.onClick()
  dialog = render(props)
  assert.equal(f.state().backupView, 'operations')
  assert.deepEqual(buttons(dialog).map(button => button.props['aria-pressed']), [false, true, false])
  assert.equal(panel(dialog, 'dshsb-backups-backups').props.hidden, true)
  assert.equal(nodes(dialog.props.children).some(node => node.type === 'CleanupFileInventory'), false)
  f.store.setBackupView('files')
  f.store.setBackupView('settings')
  assert.equal(f.state().backupView, 'operations', 'file management and settings cannot reintroduce obsolete tabs')
  assert.deepEqual(f.requests, [])
})

test('reopening backups retires the old library scan without querying or dropping per-backup caches', () => {
  const f = fixture(async () => { throw new Error('Opening the store alone must not query the Host') })
  const backup = { path: 'session-health/backup', createdAt: '2026-12-04T00:00:00Z' }
  const contents = { [backup.path]: { data: backupContentsWith([backupItem('generated')]) } }
  const verification = { [backup.path]: { data: { status: 'healthy' } } }
  f.store.openDialog('backups')
  f.set({ backups: [backup], backupContents: contents, backupVerifications: verification,
    backupHealthScan: { status: 'invalid', issues: [{ path: '/fixture/.DS_Store' }] } })
  const revision = f.state().backupHealthRevision
  f.store.closeDialog()
  f.store.openDialog('backups')
  assert.equal(f.state().backupHealthScan, null)
  assert.ok(f.state().backupHealthRevision > revision)
  assert.deepEqual(f.state().backupContents, contents)
  assert.deepEqual(f.state().backupVerifications, verification)
  assert.deepEqual(f.requests, [], 'reopening never starts a whole-library integrity scan')
})

test('backup list refresh retires library findings while unchanged file details retain their cache', async () => {
  const backup = { path: 'session-health/backup', createdAt: '2026-12-04T00:00:00Z' }
  let release
  const pending = new Promise(resolve => { release = resolve })
  const f = fixture(async action => {
    assert.equal(action, 'list', 'refreshing the list must not start an integrity scan')
    return pending
  })
  const contents = { [backup.path]: { data: backupContentsWith([backupItem('generated')]) } }
  const verification = { [backup.path]: { data: { status: 'healthy' } } }
  f.set({ backups: [backup], backupContents: contents, backupVerifications: verification,
    backupHealthScan: { status: 'invalid', issues: [{ path: '/fixture/.DS_Store' }] } })
  const refreshing = f.actions.refreshBackups()
  assert.equal(f.state().backupHealthScan, null, 'old findings disappear before the list request completes')
  release({ backups: [{ ...backup }] })
  await refreshing
  assert.deepEqual(f.state().backupContents, contents)
  assert.deepEqual(f.state().backupVerifications, verification)
  assert.deepEqual(f.requests.map(request => request.action), ['list'])
})

test('only an explicit library scan replaces old findings with the newly returned result', async () => {
  const health = { status: 'healthy', rootStatus: 'present', scannedAt: '2026-12-04T03:00:00Z',
    summary: { discovered: 1, healthy: 1, limited: 0, invalid: 0, unreadable: 0, pending: 0, issues: 0 },
    backups: [{ path: '/fixture/backup', status: 'healthy', errors: [] }], issues: [] }
  const f = fixture(async action => {
    assert.equal(action, 'health')
    return { health }
  })
  f.store.openDialog('backups')
  f.set({ backupHealthScan: { status: 'invalid', issues: [{ path: '/fixture/.DS_Store' }] } })
  assert.equal(await f.actions.scanBackupLibrary(), health)
  assert.deepEqual(f.state().backupHealthScan, health)
  assert.equal(f.state().backupHealthLoading, false)
  assert.deepEqual(f.requests, [{ action: 'health', body: {} }])
})

test('late library scan successes and errors cannot restore findings after a list refresh', async () => {
  for (const failed of [false, true]) {
    let release
    let reject
    const pending = new Promise((resolve, fail) => { release = resolve; reject = fail })
    const f = fixture(async action => action === 'health' ? pending : { backups: [] })
    f.store.openDialog('backups')
    const scanning = f.actions.scanBackupLibrary()
    assert.equal(f.state().backupHealthLoading, true)
    await f.actions.refreshBackups()
    assert.equal(f.state().backupHealthScan, null)
    if (failed) reject(new Error('old scan failed'))
    else release({ health: { status: 'invalid', rootStatus: 'present', scannedAt: '2026-12-04T03:00:00Z',
      summary: { discovered: 0, healthy: 0, limited: 0, invalid: 0, unreadable: 0, pending: 0, issues: 1 },
      backups: [], issues: [{ path: '/fixture/.DS_Store' }] } })
    assert.equal(await scanning, null)
    assert.equal(f.state().backupHealthScan, null, 'the superseded result never returns to the panel')
    assert.equal(f.state().backupHealthLoading, false)
    assert.deepEqual(f.requests.map(request => request.action), ['health', 'list'])
  }
})

test('file-changing operations retire old library results even if the mutation fails', async () => {
  for (const action of ['create', 'delete', 'restore', 'remove', 'remove-batch']) {
    const backup = { path: 'session-health/backup', title: 'Backup' }
    const f = fixture(async called => {
      if (called === 'list') return { backups: [backup] }
      assert.equal(called, action)
      assert.equal(f.state().backupHealthScan, null, 'the old scan is invalidated before file changes are requested')
      throw new Error('fixture mutation failed')
    })
    f.store.openDialog('backups')
    f.set({ backups: [backup], backupSelection: [backup.path] })
    seedBackupContents(f, [backup])
    if (action === 'remove-batch') f.store.setBackupRemovalPending([backup])
    f.set({ backupHealthScan: { status: 'healthy', issues: [] } })
    const revision = f.state().backupHealthRevision
    const run = () => action === 'create' ? f.actions.backupOne('session-health')
      : action === 'delete' ? f.actions.deleteOne('session-health')
        : action === 'restore' ? f.actions.restoreOne(backup)
          : action === 'remove' ? f.actions.removeOne(backup) : f.actions.removeSelectedBackups()
    await Promise.resolve(run()).catch(() => {})
    assert.equal(f.state().backupHealthScan, null)
    assert.ok(f.state().backupHealthRevision > revision)
    assert.equal(f.requests.some(request => request.action === 'health'), false)
  }
})

test('backup library scan announces concise progress and completion outside the static detail panel', () => {
  const f = fixture(async () => ({}))
  f.set({ backups: [], backupsLoading: false, backupHealthLoading: true, backupHealthScan: null })
  const render = f.render('BackupsDialog')
  const dialog = () => render({ open: true, t: translate, actions: f.actions }).props.children
  const healthPanel = tree => {
    const element = nodes(tree).find(node => node.type === f.context.BackupHealthPanel)
    assert.ok(element, 'the health panel is part of the backup view')
    return element.type(element.props)
  }
  let tree = dialog()
  let live = nodes(tree).find(node => node.props.className === 'dshsb-visually-hidden' && node.props.role === 'status')
  assert.match(textOf(live), /healthScanning/)
  assert.equal(live.props['aria-live'], 'polite')
  assert.equal(live.props['aria-atomic'], true)
  assert.equal(healthPanel(tree), null, 'clearing old results avoids mistaking them for the running scan')
  let scanButton = nodes(tree).find(node => node.props.key === 'health-scan')
  assert.equal(scanButton.props.disabled, true)

  const scan = { status: 'limited', rootStatus: 'present', scannedAt: '2026-12-01T00:00:00Z',
    summary: { discovered: 3, healthy: 1, limited: 1, invalid: 1, unreadable: 0, pending: 0, issues: 0 },
    backups: [{ path: '/root/one', status: 'limited', errors: [] }], issues: [] }
  f.set({ backupHealthLoading: false, backupHealthScan: scan })
  tree = dialog()
  live = nodes(tree).find(node => node.props.className === 'dshsb-visually-hidden' && node.props.role === 'status')
  assert.match(textOf(live), /healthAnnounced/)
  assert.match(textOf(live), /3/)
  const staticPanel = healthPanel(tree)
  assert.equal(staticPanel.props.role, undefined, 'the detailed statistics and issue list are not live-broadcast')
  assert.equal(nodes(staticPanel).some(node => node.props.role === 'status'), false)
  const healthDetails = nodes(staticPanel).find(node => node.props.className === 'dshsb-backup-health-details')
  assert.ok(healthDetails)
  assert.equal(Object.hasOwn(healthDetails.props, 'open'), false)
  scanButton = nodes(tree).find(node => node.props.key === 'health-scan')
  assert.equal(scanButton.props.disabled, false)

  f.set({ backupHealthScan: { error: 'scan unavailable' } })
  tree = dialog()
  assert.equal(nodes(healthPanel(tree)).some(node => node.props.role === 'alert'), true)
})

test('backup disclosure summaries have 44px touch targets', () => {
  assert.match(stylesheet, /\.dshsb-verification-details > summary \{[^}]*min-height: 44px;/)
  assert.match(stylesheet, /\.dshsb-backup-health-details > summary \{[^}]*min-height: 44px;/)
  assert.match(stylesheet, /@media \(pointer: coarse\)[^}]*dshsb-record-meta .*min-height: 44px;/)
  assert.match(stylesheet, /\.dshsb-operation-details summary \{[^}]*min-height: 44px;/)
})

test('operation history lists operation metadata, checks state, and exposes only granted follow-up retries', async () => {
  const operation = { operationId: 'op-history-1', kind: 'delete', sessionId: 'session-history-fixture', stage: 'delete-log-removed',
    authorization: { deletionScope: 'all', stopActivity: true, previewToken: 'must-not-render' },
    status: 'failed', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:01:00Z' }
  const assessment = { status: 'completed', summary: '会话日志已确认删除', canRetryCaches: true, canRetryAttachment: false, canRecoverBackup: true }
  const f = fixture(async action => action === 'operation-check' ? { operation, assessment }
    : action === 'operation-retry' ? { operation: { ...operation, stage: 'delete-caches-complete' }, assessment: { ...assessment, canRetryCaches: false, canRecoverBackup: false } }
      : { operations: [operation], errors: [] })
  f.set({ operations: [operation] })
  const component = f.render('OperationHistory')
  const dialog = () => component({ t: translate, actions: f.actions })
  let tree = dialog()
  assert.match(textOf(tree), /op-history-1/)
  assert.match(textOf(tree), /delete-log-removed|operations.stage.delete-log-removed/)
  assert.match(textOf(tree), /deleteScope.all|Delete session, uploaded attachments/)
  assert.match(textOf(tree), /operations.stopActivity/)
  assert.doesNotMatch(textOf(tree), /must-not-render/, 'do not show any token even if a legacy DTO carries one')
  const buttons = () => nodes(dialog()).filter(node => node.type === 'Button')
  assert.deepEqual(buttons().map(node => node.props.children), ['operations.refresh {}', 'operations.check {}'],
    'a retry is hidden until the Host has assessed the operation')
  buttons().find(node => String(node.props.children).startsWith('operations.check')).props.onClick()
  await flush()
  tree = dialog()
  assert.match(textOf(tree), /会话日志已确认删除/)
  assert.deepEqual(buttons().map(node => node.props.children), [
    'operations.refresh {}', 'operations.check {}', 'operations.retryCaches {}', 'operations.recoverBackup {}',
  ])
  assert.deepEqual(f.requests.map(request => request.action), ['operation-check'])
  buttons().find(node => String(node.props.children).startsWith('operations.retryCaches')).props.onClick()
  await flush()
  assert.deepEqual(f.requests.map(request => request.action), ['operation-check', 'operation-retry'])
  assert.deepEqual(f.refreshes, ['refreshList'])
})

test('operation history pages from the first page through more to the final page without duplicate rows or diagnostics', async () => {
  const record = operationId => ({ operationId, kind: 'create', stage: 'backup-published', status: 'completed' })
  const [first, second, third] = ['op-page-1', 'op-page-2', 'op-page-3'].map(record)
  const updatedSecond = { ...second, status: 'failed' }
  const repeated = { id: 'op-unreadable', code: 'bad-record', reason: 'invalid record' }
  const distinct = { ...repeated, reason: 'record changed' }
  const cursor = 'next_page-2'
  const f = fixture(async action => action === 'operations'
    ? { operations: [first, first, second], errors: [repeated], nextCursor: cursor }
    : { operations: [updatedSecond, third, third], errors: [{ ...repeated }, distinct] })
  const render = f.render('OperationHistory')
  const tree = () => render({ t: translate, actions: f.actions })
  const more = () => nodes(tree()).find(node => node.props.key === 'load-more-operations')
  assert.equal(more(), undefined)
  nodes(tree()).find(node => node.props.key === 'refresh-operations').props.onClick()
  await flush()
  assert.deepEqual(f.state().operations, [first, second])
  assert.equal(f.state().operationsNextCursor, cursor)
  assert.equal(more().props.disabled, false)
  for (const locale of ['zh', 'en']) {
    const t = translationFor(locale)
    const localized = render({ t, actions: f.actions })
    assert.equal(textOf(nodes(localized).find(node => node.props.key === 'load-more-operations')), t('operations.more'))
  }
  assert.equal((source.match(/key: 'load-more-operations'/g) ?? []).length, 1, 'load more is declared once')
  assert.match(declaration('OperationHistory'), /key: 'load-more-operations'/, 'the button belongs to operation history, not an unrelated component')
  more().props.onClick()
  await flush()
  assert.deepEqual(f.state().operations, [first, updatedSecond, third], 'overlapping IDs keep their original position and update their DTO')
  assert.deepEqual(f.state().operationsReadErrors, [repeated, distinct], 'identical id/code/reason diagnostics appear only once across pages')
  assert.deepEqual(nodes(tree()).filter(node => node.props['data-operation-id']).map(node => node.props['data-operation-id']), [first.operationId, second.operationId, third.operationId])
  assert.equal(f.state().operationsNextCursor, null, 'omitted nextCursor marks the end for old and new Hosts')
  assert.equal(more(), undefined)
  await f.actions.loadMoreOperations()
  assert.deepEqual(f.requests.map(request => request.action), ['operations', `operations?limit=100&cursor=${cursor}`])
  assert.ok(f.requests.every(request => request.body === undefined), 'pagination uses read-only GET requests')
})

test('operation history load more coalesces repeated callbacks and remains disabled while loading', async () => {
  let release
  const response = new Promise(resolve => { release = resolve })
  const first = { operationId: 'op-page-first', kind: 'create', status: 'completed' }
  const next = { operationId: 'op-page-next', kind: 'create', status: 'completed' }
  const f = fixture(async () => response)
  f.set({ operations: [first], operationsNextCursor: 'next_page' })
  const render = f.render('OperationHistory')
  const props = { t: translate, actions: f.actions }
  const button = nodes(render(props)).find(node => node.props.key === 'load-more-operations')
  button.props.onClick()
  button.props.onClick()
  await f.actions.loadMoreOperations()
  assert.equal(f.requests.length, 1, 'an old callback and a direct action cannot start another request')
  assert.equal(f.state().operationsLoading, true)
  assert.deepEqual(f.state().operations, [first], 'the loaded page stays visible')
  assert.equal(f.state().operationsNextCursor, 'next_page')
  const pending = render(props)
  assert.equal(pending.props['aria-busy'], true)
  assert.equal(nodes(pending).find(node => node.props.key === 'load-more-operations').props.disabled, true)
  assert.ok(nodes(pending).some(node => node.props.role === 'status' && /operations.moreLoading/.test(textOf(node))))
  release({ operations: [next], errors: [], nextCursor: null })
  await flush()
  assert.deepEqual(f.state().operations, [first, next])
  assert.equal(f.state().operationsLoading, false)
  assert.equal(f.state().operationsNextCursor, null)
})

test('operation checks cannot cancel a pending page or hide its progress', async () => {
  let release
  const response = new Promise(resolve => { release = resolve })
  const first = { operationId: 'op-page-first', kind: 'create', status: 'completed' }
  const next = { operationId: 'op-page-next', kind: 'create', status: 'completed' }
  const f = fixture(async () => response)
  f.set({ operations: [first], operationsNextCursor: 'next_page' })
  const render = f.render('OperationHistory')
  const props = { t: translate, actions: f.actions }
  const page = f.actions.loadMoreOperations()
  assert.equal(await f.actions.checkOperation(first), undefined, 'an assessment does not supersede a page read')
  const pending = render(props)
  assert.equal(f.requests.length, 1)
  assert.equal(f.state().operationsLoading, true)
  assert.equal(f.state().operationsNextCursor, 'next_page')
  assert.equal(nodes(pending).find(node => node.props.key === 'load-more-operations').props.disabled, true)
  assert.equal(nodes(pending).filter(node => node.props.key === 'check-operation').every(node => node.props.disabled), true,
    'operation check actions stay disabled while a page is loading')
  assert.ok(nodes(pending).some(node => node.props.role === 'status' && /operations.moreLoading/.test(textOf(node))))
  release({ operations: [next], errors: [], nextCursor: null })
  await page
  assert.deepEqual(f.state().operations, [first, next])
  assert.equal(f.state().operationsLoading, false)
  assert.equal(f.state().operationsNextCursor, null)
})

test('operation history refresh retires late page responses and errors without clearing the newer loading state', async () => {
  for (const append of [false, true]) for (const failed of [false, true]) {
    let resolveOld, rejectOld, resolveNew
    const oldResponse = new Promise((resolve, reject) => { resolveOld = resolve; rejectOld = reject })
    const newResponse = new Promise(resolve => { resolveNew = resolve })
    let reads = 0
    const f = fixture(async () => ++reads === 1 ? oldResponse : newResponse)
    const first = { operationId: 'op-old-page', kind: 'create', status: 'completed' }
    f.set({ operations: [first], operationsReadErrors: [{ id: 'old-error', reason: 'old read issue' }], operationsNextCursor: 'old_cursor' })
    const oldRead = append ? f.actions.loadMoreOperations() : f.actions.refreshOperations()
    const freshRead = f.actions.refreshOperations()
    assert.equal(f.requests.length, 2, 'refresh can supersede either kind of in-flight page')
    assert.equal(f.requests.at(-1).action, 'operations', 'refresh always starts at the first page')
    if (failed) rejectOld(new Error('obsolete history error'))
    else resolveOld({ operations: [{ operationId: 'op-obsolete-page' }], errors: [], nextCursor: 'obsolete_cursor' })
    await oldRead
    assert.equal(f.state().operationsLoading, true, 'a retired response cannot unlock the new request')
    assert.deepEqual(f.state().operations, [first])
    assert.equal(f.state().operationsError, null)
    const fresh = { operationId: 'op-fresh-page', kind: 'create', status: 'completed' }
    resolveNew({ operations: [fresh], errors: [], nextCursor: 'fresh_cursor' })
    await freshRead
    assert.deepEqual(f.state().operations, [fresh])
    assert.deepEqual(f.state().operationsReadErrors, [])
    assert.equal(f.state().operationsNextCursor, 'fresh_cursor')
    assert.equal(f.state().operationsLoading, false)
    assert.equal(f.state().operationsError, null)
  }
})

test('operation history append failure preserves records, diagnostics, and cursor for an explicit retry', async () => {
  const first = { operationId: 'op-retained-page', kind: 'create', status: 'completed' }
  const next = { operationId: 'op-retried-page', kind: 'create', status: 'completed' }
  const issues = [{ id: 'op-unreadable', reason: 'original issue' }]
  let reads = 0
  const f = fixture(async () => {
    if (++reads === 1) throw new Error('history connection interrupted')
    return { operations: [next], errors: [] }
  })
  f.set({ operations: [first], operationsReadErrors: issues, operationsNextCursor: 'retry_cursor' })
  const render = f.render('OperationHistory')
  const tree = () => render({ t: translate, actions: f.actions })
  nodes(tree()).find(node => node.props.key === 'load-more-operations').props.onClick()
  await flush()
  assert.deepEqual(f.state().operations, [first])
  assert.deepEqual(f.state().operationsReadErrors, issues)
  assert.equal(f.state().operationsNextCursor, 'retry_cursor')
  assert.equal(f.state().operationsLoading, false)
  const failed = tree()
  const pagination = nodes(failed).find(node => node.props.className === 'dshsb-operation-pagination')
  assert.ok(pagination, 'append feedback is placed alongside the bottom pagination control')
  assert.ok(pagination.children.some(node => node?.props?.role === 'alert' && /history connection interrupted/.test(textOf(node))))
  const retry = nodes(tree()).find(node => node.props.key === 'load-more-operations')
  assert.equal(retry.props.disabled, false)
  assert.equal(textOf(retry), translate('operations.moreRetry'))
  retry.props.onClick()
  await flush()
  assert.deepEqual(f.state().operations, [first, next])
  assert.equal(f.state().operationsNextCursor, null)
  assert.equal(f.state().operationsError, null)
  assert.deepEqual(f.requests.map(request => request.action), [1, 2].map(() => 'operations?limit=100&cursor=retry_cursor'))
})

test('operation history rejects malformed pages and cursors atomically and allows retrying the same cursor', async () => {
  const first = { operationId: 'op-valid-page', kind: 'create', status: 'completed' }
  const next = { operationId: 'op-next-valid-page', kind: 'create', status: 'completed' }
  const baselineErrors = [{ id: 'op-original-error', reason: 'existing issue' }]
  const valid = { operations: [next], errors: [] }
  const malformed = [
    null, {}, { ...valid, operations: {} }, { ...valid, errors: null },
    ...[null, [], 'not a record', {}, { operationId: '' }, { operationId: 1 }].map(value => ({ ...valid, operations: [value] })),
    ...[1, true, {}, [], '', ' ', 'cursor/unsafe', 'cursor\nunsafe', 'a'.repeat(1025)].map(nextCursor => ({ ...valid, nextCursor })),
    { ...valid, nextCursor: 'retry_cursor' },
    { operations: [], errors: [], nextCursor: 'empty_page_cursor' },
  ]
  for (const payload of malformed) {
    let reads = 0
    const f = fixture(async () => ++reads === 1 ? payload : valid)
    f.set({ operations: [first], operationsReadErrors: baselineErrors, operationsNextCursor: 'retry_cursor' })
    await f.actions.loadMoreOperations()
    assert.deepEqual(f.state().operations, [first])
    assert.deepEqual(f.state().operationsReadErrors, baselineErrors)
    assert.equal(f.state().operationsNextCursor, 'retry_cursor')
    assert.equal(f.state().operationsLoading, false)
    assert.match(f.state().operationsAppendError, /Invalid operation-history response/)
    await f.actions.loadMoreOperations()
    assert.deepEqual(f.state().operations, [first, next])
    assert.equal(f.state().operationsNextCursor, null)
    assert.equal(f.state().operationsAppendError, null)
    assert.equal(f.state().operationsError, null)
    assert.deepEqual(f.requests.map(request => request.action), [1, 2].map(() => 'operations?limit=100&cursor=retry_cursor'))
  }
})

test('operation history keeps legacy complete responses compatible and rejects malformed initial pages', async () => {
  const operation = { operationId: 'op-legacy-page', kind: 'create', status: 'completed' }
  const legacy = fixture(async () => ({ operations: [operation], errors: [] }))
  await legacy.actions.refreshOperations()
  assert.deepEqual(legacy.state().operations, [operation])
  assert.equal(legacy.state().operationsNextCursor, null)
  await legacy.actions.loadMoreOperations()
  assert.deepEqual(legacy.requests.map(request => request.action), ['operations'])
  const f = fixture(async () => ({ operations: [null], errors: [], nextCursor: 'bad_page' }))
  await f.actions.refreshOperations()
  assert.equal(f.state().operations, null)
  assert.equal(f.state().operationsNextCursor, null)
  assert.equal(f.state().operationsLoading, false)
  assert.match(f.state().operationsError, /Invalid operation-history response/)
})

test('history refresh discards prior assessments and action errors even when the returned DTO is unchanged', async () => {
  const operation = { operationId: 'op-refresh-assessed', kind: 'delete', status: 'failed' }
  const removed = { ...operation, operationId: 'op-no-longer-loaded' }
  const assessment = { status: 'completed', summary: 'Previous check granted a retry', canRetryCaches: true }
  const f = fixture(async action => action === 'operation-check' ? { operation, assessment }
    : { operations: [operation], errors: [] })
  f.set({ operations: [operation, removed], operationsNextCursor: 'old_cursor',
    operationAssessments: { [operation.operationId]: assessment, [removed.operationId]: assessment },
    operationErrors: { [operation.operationId]: 'previous action error', [removed.operationId]: 'old removed error' } })
  const render = f.render('OperationHistory')
  const tree = () => render({ t: translate, actions: f.actions })
  const oldRetry = nodes(tree()).find(node => node.props.key === 'canRetryCaches')
  await f.actions.refreshOperations()
  assert.deepEqual(f.state().operations, [operation])
  assert.deepEqual(f.state().operationAssessments, {})
  assert.deepEqual(f.state().operationErrors, {})
  assert.doesNotMatch(textOf(tree()), /Previous check granted a retry|previous action error/)
  assert.equal(nodes(tree()).some(node => node.props.key === 'canRetryCaches'), false)
  oldRetry.props.onClick()
  await f.actions.retryOperation(operation)
  await f.actions.retryOperation(removed)
  assert.deepEqual(f.requests.map(request => request.action), ['operations'], 'old callbacks have no remaining retry grant')
  await f.actions.checkOperation(operation)
  assert.deepEqual(f.state().operationAssessments, { [operation.operationId]: assessment })
  assert.ok(nodes(tree()).some(node => node.props.key === 'canRetryCaches' && !node.props.disabled))
})

test('history append invalidates returned and unreadable IDs while preserving assessments on untouched rows', async () => {
  const operation = operationId => ({ operationId, kind: 'delete', status: 'failed' })
  const [overlap, untouched, unreadable, next] = ['op-overlap-check', 'op-untouched-check', 'op-unreadable-check', 'op-new-page'].map(operation)
  const assessment = { status: 'completed', summary: 'Earlier check', canRetryCaches: true }
  const issue = { id: unreadable.operationId, code: 'bad-record', reason: 'record is now unreadable' }
  const f = fixture(async () => ({ operations: [{ ...overlap }, next], errors: [issue] }))
  f.set({ operations: [overlap, untouched, unreadable], operationsNextCursor: 'assessment_page',
    operationAssessments: Object.fromEntries([overlap, untouched, unreadable].map(record => [record.operationId, assessment])),
    operationErrors: Object.fromEntries([overlap, untouched, unreadable].map(record => [record.operationId, 'earlier failure'])) })
  const render = f.render('OperationHistory')
  const tree = () => render({ t: translate, actions: f.actions })
  const oldRetries = nodes(tree()).filter(node => node.props.key === 'canRetryCaches')
  await f.actions.loadMoreOperations()
  assert.deepEqual(f.state().operations, [overlap, untouched, unreadable, next])
  assert.deepEqual(f.state().operationAssessments, { [untouched.operationId]: assessment })
  assert.deepEqual(f.state().operationErrors, { [untouched.operationId]: 'earlier failure' })
  assert.deepEqual(f.state().operationsReadErrors, [issue])
  for (const record of [overlap, unreadable]) {
    const row = nodes(tree()).find(node => node.props['data-operation-id'] === record.operationId)
    assert.equal(nodes(row).some(node => node.props.key === 'canRetryCaches'), false)
    assert.doesNotMatch(textOf(row), /Earlier check|earlier failure/)
  }
  const preserved = nodes(tree()).find(node => node.props['data-operation-id'] === untouched.operationId)
  assert.ok(nodes(preserved).some(node => node.props.key === 'canRetryCaches' && !node.props.disabled))
  oldRetries[0].props.onClick()
  oldRetries[2].props.onClick()
  await f.actions.retryOperation(overlap)
  await f.actions.retryOperation(unreadable)
  assert.equal(f.requests.length, 1, 'replaced or unreadable rows cannot use captured retry callbacks')
})

test('failed history reads preserve existing assessments and action errors until a valid replacement arrives', async () => {
  const operation = { operationId: 'op-read-failed', kind: 'delete', status: 'failed' }
  const assessment = { status: 'completed', summary: 'Retained check', canRetryCaches: true }
  for (const append of [false, true]) for (const malformed of [false, true]) {
    const f = fixture(async () => {
      if (malformed) return { operations: [null], errors: [] }
      throw new Error('history unavailable')
    })
    f.set({ operations: [operation], operationsNextCursor: 'retained_cursor',
      operationAssessments: { [operation.operationId]: assessment }, operationErrors: { [operation.operationId]: 'retained action failure' } })
    await (append ? f.actions.loadMoreOperations() : f.actions.refreshOperations())
    assert.deepEqual(f.state().operations, [operation])
    assert.deepEqual(f.state().operationAssessments, { [operation.operationId]: assessment })
    assert.deepEqual(f.state().operationErrors, { [operation.operationId]: 'retained action failure' })
    assert.equal(f.state().operationsLoading, false)
    assert.match(append ? f.state().operationsAppendError : f.state().operationsError,
      malformed ? /Invalid operation-history response/ : /history unavailable/)
  }
})

test('late history responses cannot invalidate a newer assessment or action error', async () => {
  const operation = { operationId: 'op-late-read', kind: 'delete', status: 'failed' }
  const assessment = { status: 'completed', summary: 'Newer check', canRetryCaches: true }
  for (const rejected of [false, true]) {
    let resolveOld, rejectOld
    const pending = new Promise((resolve, reject) => { resolveOld = resolve; rejectOld = reject })
    let reads = 0
    const f = fixture(async action => action === 'operation-check' ? { operation, assessment }
      : ++reads === 1 ? pending : { operations: [operation], errors: [] })
    f.set({ operations: [operation], operationsNextCursor: 'late_cursor' })
    const oldRead = f.actions.loadMoreOperations()
    await f.actions.refreshOperations()
    await f.actions.checkOperation(operation)
    const before = f.state()
    if (rejected) rejectOld(new Error('obsolete failure'))
    else resolveOld({ operations: [operation], errors: [{ id: operation.operationId, reason: 'obsolete diagnostic' }] })
    await oldRead
    assert.deepEqual(f.state(), before, 'a retired response changes neither the new result nor diagnostics')
  }
})

for (const action of ['checkOperation', 'retryOperation']) for (const malformed of [false, true]) {
  test(`new ${action} consumes its old assessment and requires a fresh check after ${malformed ? 'an invalid response' : 'failure'}`, async () => {
    const operation = { operationId: 'op-assessment-lifecycle', kind: 'delete', status: 'failed' }
    const assessment = { status: 'completed', summary: 'Obsolete granted check', canRetryCaches: true }
    const fresh = { ...assessment, summary: 'Fresh successful check' }
    let resolveRequest, rejectRequest
    const pending = new Promise((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject })
    let attempts = 0
    const route = action === 'retryOperation' ? 'operation-retry' : 'operation-check'
    const f = fixture(async () => ++attempts === 1 ? pending : { operation, assessment: fresh })
    f.set({ operations: [operation], operationAssessments: { [operation.operationId]: assessment },
      operationErrors: { [operation.operationId]: 'obsolete failure' } })
    const render = f.render('OperationHistory')
    const tree = () => render({ t: translate, actions: f.actions })
    const oldRetry = nodes(tree()).find(node => node.props.key === 'canRetryCaches')
    const request = f.actions[action](operation)
    assert.equal(f.state().operationAssessments[operation.operationId] == null, true)
    assert.doesNotMatch(textOf(tree()), /Obsolete granted check|obsolete failure/)
    assert.equal(nodes(tree()).some(node => node.props.key === 'canRetryCaches'), false)
    assert.ok(nodes(tree()).find(node => node.props.key === 'check-operation').props.disabled)
    oldRetry.props.onClick()
    await f.actions.checkOperation(operation)
    await f.actions.retryOperation(operation)
    assert.equal(f.requests.length, 1, 'neither old callbacks nor direct actions duplicate an in-flight assessment')
    if (malformed) resolveRequest({ operation, assessment: { status: 'completed' } })
    else rejectRequest(new Error('latest assessment failed'))
    assert.equal(await request, null)
    assert.equal(f.state().operationBusy, null)
    assert.equal(f.state().operationAssessments[operation.operationId] == null, true)
    assert.ok(nodes(tree()).some(node => node.props.role === 'alert'
      && (malformed ? /Invalid operation-assessment response/ : /latest assessment failed/).test(textOf(node))))
    assert.equal(nodes(tree()).find(node => node.props.key === 'check-operation').props.disabled, false)
    oldRetry.props.onClick()
    await f.actions.retryOperation(operation)
    assert.equal(f.requests.length, 1, 'failure cannot reactivate an old follow-up permission')
    await f.actions.checkOperation(operation)
    assert.deepEqual(f.state().operationAssessments[operation.operationId], fresh)
    assert.equal(f.state().operationErrors[operation.operationId], null)
    assert.ok(nodes(tree()).some(node => node.props.key === 'canRetryCaches' && !node.props.disabled))
    assert.deepEqual(f.requests.map(request => request.action), [route, 'operation-check'])
  })
}

test('unreadable operation records remain visible beside readable rows and are announced through a persistent live region', async () => {
  const operation = { operationId: 'op-good', kind: 'restore', path: 'backup/path', stage: 'restore-attached', status: 'completed' }
  const issue = { id: 'op-bad', reason: 'invalid record' }
  let payload = { operations: [operation], errors: [] }
  const f = fixture(async () => payload)
  const render = f.render('OperationHistory')
  const tree = () => render({ t: translate, actions: f.actions })
  const region = value => nodes(value).find(node => node.props.className === 'dshsb-diagnostics')
  // The region must already be mounted: diagnostics arrive after a successful
  // page load, and a container first inserted together with its text is not
  // reliably announced.
  const initial = region(tree())
  assert.ok(initial, 'the live region is mounted before any diagnostic exists')
  assert.equal(initial.props.role, 'status')
  assert.equal(initial.props['aria-live'], 'polite')
  assert.equal(initial.props['aria-atomic'], 'true')
  assert.equal(initial.children.length, 0)
  payload = { operations: [operation], errors: [issue] }
  await f.actions.refreshOperations()
  assert.match(textOf(tree()), /op-good/)
  assert.match(textOf(tree()), /invalid record/)
  assert.match(textOf(region(tree())), /invalid record/)
  assert.equal(nodes(tree()).filter(node => node.props.className === 'dshsb-diagnostics').length, 1,
    'all read diagnostics share one live region')
  payload = { operations: [operation], errors: [] }
  await f.actions.refreshOperations()
  assert.equal(region(tree()).children.length, 0, 'a clean successful refresh empties the live region')
})

test('history preserves original and historical Trash paths through refresh and read-only checks', async () => {
  const path = '/fixture/session-backups/session-history/snapshot'
  const trashPath = '/Users/fixture/.Trash/备份 snapshot 2'
  const operation = { operationId: 'op-history-trash', kind: 'remove', sessionId: 'session-history', path,
    stage: 'remove-backup-complete', status: 'completed', receipt: { path, trashed: true, trashPath },
    recordingWarning: { message: 'historical receipt checkpoint warning' } }
  const assessment = { status: 'completed', summary: 'The original backup path is absent', canRetryCaches: false, canRetryAttachment: false, canRecoverBackup: false }
  const f = fixture(async action => action === 'operation-check' ? { operation, assessment } : { operations: [operation], errors: [] })
  await f.actions.refreshOperations()
  const render = f.render('OperationHistory')
  for (const phase of ['initial', 'checked', 'refreshed']) {
    if (phase === 'checked') await f.actions.checkOperation(operation)
    if (phase === 'refreshed') await f.actions.refreshOperations()
    for (const locale of ['zh', 'en']) {
      const t = translationFor(locale)
      const tree = render({ t, actions: f.actions })
      const text = textOf(tree)
      assert.ok(text.includes(path), `${phase}: session ID must not replace the original path`)
      assert.ok(text.includes(trashPath))
      assert.ok(text.includes('session-history'))
      assert.ok(text.includes(t('operations.trashReceiptHint')))
      assert.match(text, locale === 'zh' ? /未核验该路径当前是否存在或仍可恢复/ : /Current existence and recoverability.*have not been checked/)
      assert.ok(text.includes(t('operations.recordingWarning', { id: operation.operationId, message: operation.recordingWarning.message })))
      const paths = nodes(tree).filter(node => node.type === 'code' && [path, trashPath].includes(textOf(node)))
      assert.equal(paths.length, 2)
      assert.ok(paths.every(node => node.props.className === 'dshsb-impact-path'), 'full text uses the existing user-select:text path rule')
      assert.deepEqual(nodes(tree).filter(node => node.type === 'Button').map(node => node.props.key), ['refresh-operations', 'check-operation'])
    }
  }
  assert.deepEqual(f.requests.map(request => request.action), ['operations', 'operation-check', 'operations'], 'refresh and checking never replay removal')
  assert.match(stylesheet, /\.dshsb-impact-path \{[^}]*user-select: text;/)
})

test('history never invents a Trash receipt from an old or invalid record', () => {
  const path = '/fixture/session-backups/session-old/snapshot'
  for (const receipt of [undefined, {}, { path: '/wrong/snapshot', trashed: true, trashPath: '/Trash/wrong' },
    { path, trashed: true }, { path, trashed: true, trashPath: '.Trash/relative' },
    { path, trashed: true, trashPath: '/Trash/../snapshot' }, { path, trashed: false, trashPath: '/Trash/old' }]) {
    const f = fixture(async () => ({}))
    f.set({ operations: [{ operationId: 'op-old', kind: 'remove', stage: 'remove-backup-complete', status: 'completed', sessionId: 'session-old', path,
      result: { path, trashed: true, trashPath: '/Trash/not-a-public-receipt' }, receipt }] })
    const tree = f.render('OperationHistory')({ t: translationFor('en'), actions: f.actions })
    assert.ok(textOf(tree).includes(path))
    assert.equal(textOf(tree).includes('Trash path confirmed at the time:'), false)
    assert.equal(textOf(tree).includes('/Trash/not-a-public-receipt'), false)
  }
})

test('backup rows restore directly and allow optional content verification', async () => {
  const path = 'session-verify/backup'
  const backup = { path, title: 'Fixture', restorable: true, payloads: { generated: false, artifacts: false, attachments: false } }
  const verification = { path, sessionId: 'session-verify', verifiedAt: '2026-12-01T00:00:00Z', status: 'limited',
    checks: { logs: { status: 'healthy' }, generated: { status: 'unverified', legacy: true } }, errors: [{ part: 'generated', reason: 'legacy manifest unavailable' }] }
  const f = fixture(async action => action === 'verify' ? { verification } : { restored: { backupConsumed: false } })
  f.set({ backups: [backup] })
  const row = () => f.render('BackupRow')({ backup, pending: false, t: translate, actions: f.actions })
  let tree = row()
  const keep = nodes(tree).find(node => node.props.name === 'keepBackup')
  assert.equal(keep, undefined, 'restoring does not offer a backup-retention choice')
  const metadata = nodes(tree).find(node => node.props.className === 'dshsb-backup-metadata')
  assert.equal(metadata, undefined, 'restore controls do not require internal backup metadata')
  const initialActions = nodes(tree).filter(node => node.type === 'Button')
  assert.deepEqual(initialActions.map(node => node.props.key), ['restore', 'verify', 'remove'])
  assert.equal(initialActions[0].props.variant, 'outline')
  assert.equal(initialActions[1].props.variant, 'ghost')
  assert.equal(initialActions[2].props.variant, 'ghost')
  assert.equal(initialActions[2].props['aria-label'], translate('dialog.backups.remove'))
  assert.equal(initialActions[2].props.className, 'dshsb-danger')
  const verify = () => nodes(row()).find(node => node.props.key === 'verify')
  verify().props.onClick()
  await flush()
  tree = row()
  assert.match(textOf(tree), /verification.limited/)
  assert.match(textOf(tree), /legacy manifest unavailable/)
  const summary = nodes(tree).find(node => node.props.role === 'status' && textOf(node).includes('verification.limited'))
  assert.ok(summary, 'the latest verification outcome remains visible')
  const verificationDetails = nodes(tree).find(node => node.props.className === 'dshsb-verification-details')
  assert.ok(verificationDetails)
  assert.equal(nodes(verificationDetails).includes(summary), false, 'verification outcome stays visible outside detail disclosure')
  assert.equal(Object.hasOwn(verificationDetails.props, 'open'), false, 'individual checks are collapsed by default')
  assert.deepEqual(f.requests, [{ action: 'verify', body: { path } }])
  nodes(tree).find(node => node.props.key === 'restore').props.onClick()
  await flush()
  assert.deepEqual(f.wireRequests[1].body, { path, operationId: f.wireRequests[1].body.operationId })
  assert.match(f.wireRequests[1].body.operationId, /^op-[0-9a-f-]{36}$/i)
  assert.equal(f.state().backupStatus.details.some(detail => detail.key === 'status.restoreBackupRemoveFailed'), true)
})

test('backup rows keep invalid verification alerts visible and fold their detailed reasons', async () => {
  const path = 'session-invalid/backup'
  const backup = { path, title: 'Invalid fixture', restorable: true }
  const verification = { path, sessionId: 'session-invalid', verifiedAt: '2026-12-01T00:00:00Z', status: 'invalid',
    checks: { logs: { status: 'invalid', reason: 'digest mismatch' } }, errors: [{ part: 'logs', reason: 'digest mismatch' }] }
  const f = fixture(async action => action === 'verify' ? { verification } : {})
  f.set({ backups: [backup] })
  const row = () => f.render('BackupRow')({ backup, pending: false, t: translate, actions: f.actions })
  nodes(row()).find(node => node.props.key === 'verify').props.onClick()
  await flush()
  const tree = row()
  const summary = nodes(tree).find(node => node.props.role === 'alert' && textOf(node).includes('verification.invalid'))
  assert.ok(summary, 'an invalid result stays visible as an alert')
  assert.doesNotMatch(textOf(summary), /digest mismatch/)
  const details = nodes(tree).find(node => node.props.className === 'dshsb-verification-details')
  assert.ok(details)
  assert.equal(Object.hasOwn(details.props, 'open'), false)
  assert.match(textOf(details), /digest mismatch/)
})

test('verification details distinguish session-only, attachment-only and generated-only backups from absent categories', () => {
  for (const locale of ['zh', 'en']) {
    const t = translationFor(locale)
    for (const [kind, counts] of [
      ['session-only', { generated: 0, artifacts: 0, attachments: 0 }],
      ['attachment-only', { generated: 0, artifacts: 0, attachments: 2 }],
      ['generated-only', { generated: 3, artifacts: 0, attachments: 0 }],
    ]) {
      const path = `session-${kind}/backup`
      const f = fixture(async () => ({}))
      const checks = { logs: { status: 'healthy' }, ...Object.fromEntries(Object.entries(counts).map(([part, count]) => [part, {
        status: count > 0 ? 'healthy' : 'absent', count, skipped: 0,
      }])) }
      f.set({ backupVerifications: { [path]: { data: { status: 'healthy', verifiedAt: '2026-12-04T00:00:00Z', checks, errors: [] } } } })
      const row = f.render('BackupRow')({ backup: { path, title: kind }, pending: false, t, actions: f.actions })
      const summary = nodes(row).find(node => node.props.role === 'status')
      assert.ok(textOf(summary).startsWith(t('verification.healthy')), `${locale}: ${kind} summary applies to backed-up contents`)
      const details = nodes(row).find(node => node.props.className === 'dshsb-verification-details')
      assert.ok(details)
      assert.equal(Object.hasOwn(details.props, 'open'), false, 'per-category information stays collapsed')
      for (const [part, count] of Object.entries(counts)) {
        const line = nodes(details).find(node => node.props.key === part)
        assert.equal(textOf(line).replace(/\s+/g, ' ').trim(), `${t(`verification.part.${part}`)} · ${t(count > 0 ? 'verification.check.healthy' : 'verification.absent')} · ${t('verification.count', { count })}`)
        if (count === 0) assert.equal(textOf(line).includes(t('verification.check.healthy')), false, 'an empty category never claims its contents passed verification')
      }
      assert.equal(nodes(row).some(node => node.props.className === 'dshsb-backup-metadata'), false)
    }
  }
})

test('verification details disclose skipped contents without turning empty or damaged checks into success', () => {
  const path = 'session-skipped/backup'
  const f = fixture(async () => ({}))
  f.set({ backupVerifications: { [path]: { data: { status: 'limited', verifiedAt: '2026-12-04T00:00:00Z', errors: [], checks: {
    logs: { status: 'healthy' },
    generated: { status: 'limited', count: 2, skipped: 1 },
    artifacts: { status: 'healthy', count: 0, skipped: 2 },
    attachments: { status: 'invalid', count: 0, skipped: 1, reason: 'Missing payload' },
  } } } } })
  const row = f.render('BackupRow')({ backup: { path }, pending: false, t: translate, actions: f.actions })
  const details = nodes(row).find(node => node.props.className === 'dshsb-verification-details')
  const line = part => textOf(nodes(details).find(node => node.props.key === part))
  assert.match(line('generated'), /verification.check.limited.*verification.count.*"count":2.*verification.skipped.*"count":1/)
  assert.match(line('artifacts'), /verification.check.limited.*verification.count.*"count":0.*verification.skipped.*"count":2/)
  assert.doesNotMatch(line('artifacts'), /verification.absent|verification.check.healthy/)
  assert.match(line('attachments'), /verification.invalid.*verification.skipped.*Missing payload/)
  assert.doesNotMatch(line('attachments'), /verification.absent|verification.check.healthy/)
  const summary = nodes(row).find(node => node.props.role === 'status')
  assert.match(textOf(summary), /verification.limited/)
  assert.doesNotMatch(textOf(summary), /verification.count|verification.skipped/)
})

test('verification details support old-server zero counts while preserving legacy unknown contents', () => {
  const path = 'session-legacy/backup'
  const f = fixture(async () => ({}))
  f.set({ backupVerifications: { [path]: { data: { status: 'limited', verifiedAt: '2026-12-04T00:00:00Z', errors: [], checks: {
    logs: { status: 'healthy' },
    generated: { status: 'healthy', count: 0 },
    artifacts: { status: 'unverified', legacy: true },
    attachments: { status: 'healthy' },
  } } } } })
  const row = f.render('BackupRow')({ backup: { path }, pending: false, t: translate, actions: f.actions })
  const details = nodes(row).find(node => node.props.className === 'dshsb-verification-details')
  const line = part => textOf(nodes(details).find(node => node.props.key === part))
  assert.match(line('generated'), /verification.absent.*verification.count.*"count":0/)
  assert.doesNotMatch(line('generated'), /verification.check.healthy/)
  assert.match(line('artifacts'), /verification.unverified.*verification.legacy/)
  assert.doesNotMatch(line('artifacts'), /verification.absent|verification.count|verification.check.healthy/)
  assert.match(line('attachments'), /verification.check.healthy/)
  assert.doesNotMatch(line('attachments'), /verification.absent|verification.count/)
})

test('verification and library scan translations limit success to contents actually backed up', () => {
  const zh = translationFor('zh')
  const en = translationFor('en')
  assert.equal(zh('verification.healthy'), '已备份内容校验通过')
  assert.equal(en('verification.healthy'), 'Backed-up contents passed verification')
  for (const [t, backedUp] of [[zh, /已备份/], [en, /backed-up/i]]) {
    assert.match(t('dialog.backups.healthStatus.healthy'), backedUp)
    assert.match(t('dialog.backups.healthNote'), backedUp)
    assert.ok(t('verification.absent'))
    assert.ok(t('verification.check.limited'))
    assert.ok(t('verification.count', { count: 2 }).includes('2'))
    assert.ok(t('verification.skipped', { count: 1 }).includes('1'))
  }
})


test('cleanup layout uses a viewport-bounded wide dialog and one shrinkable scrolling content region', () => {
  const dialog = source.match(/\.dshsb-cleanup-dialog\[role="dialog"\] \{[^}]+\}/)?.[0]
  const content = source.match(/\.dshsb-cleanup \{[^}]+\}/)?.[0]
  assert.match(dialog ?? '', /780px/)
  assert.match(dialog ?? '', /max-height: calc\(100dvh - 48px\)/)
  assert.match(content ?? '', /min-height: 0/)
  assert.match(content ?? '', /overflow-y: auto/)
  assert.doesNotMatch(content ?? '', /68vh/)
  for (const selector of ['dshsb-file-records', 'dshsb-session-content', 'dshsb-path-options']) {
    const css = source.match(new RegExp(`\\.${selector} \\{[^}]+\\}`))?.[0]
    assert.ok(css)
    assert.doesNotMatch(css, /overflow(?:-y)?:\s*(auto|scroll)/, `${selector} must not introduce another scroll trap`)
  }
})


const removalFile = (id, sessionId = 'session-a', source = 'artifacts') => ({
  id, sessionId, source, name: `${id}.txt`, bytes: 10, sha256: '0'.repeat(64), paths: [`/fixture/${id}.txt`], kind: 'artifact', status: 'registered', available: true,
})
const removalPlan = (files, scope = 'selected') => ({ token: 'fixture-plan', scope, count: files.length, bytes: files.length * 10, files, expiresAt: Date.now() + 300_000 })
function selectRemoval(f, files) {
  f.store.openDialog('backups'); f.store.setBackupFilesExpanded(true)
  for (const file of files) {
    const group = files.filter(row => row.sessionId === file.sessionId)
    f.store.setCleanupFiles(file.sessionId, group)
  }
  for (const file of files) f.store.toggleCleanupFile(file, file.sessionId)
}

test('file selection is keyed by session/source/id and refreshing a session prunes only its stale entries', () => {
  const f = fixture(async () => ({}))
  const a = removalFile('same'), b = removalFile('same', 'session-b'), c = removalFile('same', 'session-a', 'attachments')
  selectRemoval(f, [a, b, c])
  assert.equal(f.state().cleanupSelection.length, 3)
  f.store.toggleCleanupFile(a, a.sessionId)
  assert.equal(f.state().cleanupSelection.length, 2)
  f.store.setCleanupFiles('session-a', [])
  assert.equal(f.state().cleanupSelection.length, 1)
  assert.equal(Object.values(f.state().cleanupLoadedFiles)[0].sessionId, 'session-b')
  f.store.clearCleanupSelection()
  assert.equal(f.state().cleanupSelection.length, 0)
})

test('inventory refresh prunes invisible selections and retires only confirmed missing detail caches', async () => {
  for (const errors of [[], [{ sessionId: 'session-b', source: 'attachments', reason: 'unreadable' }], [{ source: 'artifacts', reason: 'unavailable' }]]) {
    const a = removalFile('one'), b = removalFile('two', 'session-b')
    const groups = [a, b].map(file => ({ sessionId: file.sessionId, count: 1, bytes: 10, fingerprint: file.id }))
    let summary = { groups, errors: [], desktop: {} }
    const f = fixture(async action => { assert.equal(action, 'cleanup-inventory'); return summary })
    selectRemoval(f, [a, b])
    for (const file of [a, b]) f.store.setCleanupFileDetails(file.sessionId, { files: [file], errors: [] }, file.id, 0)
    const render = f.render('CleanupFileInventory', true)
    const props = { revision: 0, t: translate, actions: f.actions }
    render(props); await flush()
    let tree = render(props)
    assert.equal(f.state().cleanupSelection.length, 2)
    summary = { ...summary, groups: [groups[0]], errors }
    nodes(tree).find(node => node.type === 'button' && textOf(node).startsWith('cleanup.filesRefresh')).props.onClick()
    render(props); await flush(); tree = render(props)
    assert.deepEqual(Object.values(f.state().cleanupLoadedFiles).map(file => file.sessionId), ['session-a'])
    assert.equal(f.state().cleanupSelection.length, 1, 'hidden sessions cannot leave phantom selected files')
    assert.deepEqual(f.state().cleanupFileDetails['session-a'].payload.files, [a], 'the unchanged session keeps its previous details')
    assert.equal(Object.hasOwn(f.state().cleanupFileDetails, 'session-b'), errors.length > 0, 'read failures must not be treated as confirmed removal')
  }
})

test('selected preview sends only stable identifiers; cancel preserves selection without any delete request', async () => {
  const files = [removalFile('one'), removalFile('two', 'session-b')]
  const f = fixture(async () => ({ plan: removalPlan(files) }))
  selectRemoval(f, files)
  await f.actions.previewCleanupRemoval('selected')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: { scope: 'selected', items: files.map(({ sessionId, source, id }) => ({ sessionId, source, id })) } }])
  const before = f.state().cleanupSelection
  f.actions.cancelCleanupRemoval()
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.deepEqual(f.state().cleanupSelection, before)
  assert.equal(f.requests.length, 1)
})

test('all-files preview never derives its scope from loaded rows or automatic-cleanup switches', async () => {
  const f = fixture(async () => ({ plan: removalPlan([removalFile('unexpanded')], 'all') }))
  f.store.openDialog('backups'); f.store.setBackupFilesExpanded(true)
  f.set({ cleanupSettings: { cleanupOnDelete: false, cleanupAttachmentsOnDelete: false } })
  await f.actions.previewCleanupRemoval('all')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: { scope: 'all' } }])
  assert.equal(f.state().cleanupRemovalPlan.count, 1)
  assert.deepEqual(f.state().cleanupLoadedFiles, {})
})


test('folding inline file management invalidates previews and blocks stale file deletion', async () => {
  const files = [removalFile('one')]
  const f = fixture(async action => action === 'cleanup-remove' ? { result: { removed: 1 } } : { plan: removalPlan(files) })
  selectRemoval(f, files)
  f.set({ cleanupRemovalPlan: removalPlan(files), cleanupRemovalError: 'old preview failure' })
  const revision = f.state().cleanupDialogRevision
  const oldDialog = f.render('CleanupRemovalDialog')({ open: f.context.cleanupFileViewActive(f.state()), t: translate, actions: f.actions })
  assert.equal(oldDialog?.props?.open, true)
  f.store.setBackupFilesExpanded(false)
  assert.equal(f.state().backupView, 'backups')
  assert.equal(f.state().backupFilesExpanded, false)
  assert.equal(f.state().cleanupDialogRevision, revision + 1)
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.equal(f.state().cleanupRemovalError, null)
  assert.equal(f.render('CleanupRemovalDialog')({ open: f.context.cleanupFileViewActive(f.state()), t: translate, actions: f.actions }), null)
  assert.equal(await f.actions.confirmCleanupRemoval(true), null, 'a stale confirmation cannot delete after folding file management')
  await f.actions.previewCleanupRemoval('selected')
  assert.deepEqual(f.requests, [], 'preview and confirmation are gated while file management is folded')

  f.set({ cleanupRemovalPlan: removalPlan(files) })
  assert.equal(await f.actions.confirmCleanupRemoval(true), null, 'even a stale plan cannot confirm while the file controls are hidden')
  assert.deepEqual(f.requests, [])
  f.store.setBackupFilesExpanded(true)
  await f.actions.previewCleanupRemoval('selected')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: { scope: 'selected', items: files.map(({ sessionId, source, id }) => ({ sessionId, source, id })) } }])
  const planRevision = f.state().cleanupDialogRevision
  f.store.setBackupView('operations')
  assert.equal(f.state().cleanupDialogRevision, planRevision + 1)
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.equal(await f.actions.confirmCleanupRemoval(true), null, 'leaving for operation history also retires the plan')
})

test('backup removal and same-page source-file management cannot reuse each other\'s pending confirmation', () => {
  const files = [removalFile('one')]
  const backup = { path: 'session-a/backup', title: 'Backup' }
  const f = fixture(async () => { assert.fail('changing the displayed confirmation must not delete anything') })
  selectRemoval(f, files)
  f.set({ cleanupRemovalPlan: removalPlan(files) })
  f.store.setRemovePending(backup.path)
  assert.equal(f.state().backupFilesExpanded, false)
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.equal(f.state().removePending, backup.path)
  f.store.setRemoveScope('all')
  f.store.setBackupFilesExpanded(true)
  assert.equal(f.state().removePending, null)
  assert.equal(f.state().removeScope, 'session')
  f.set({ cleanupRemovalPlan: removalPlan(files) })
  f.store.setBackupRemovalPending([backup])
  assert.equal(f.state().backupFilesExpanded, false)
  assert.equal(f.state().cleanupRemovalPlan, null)
  f.store.setBackupFilesExpanded(true)
  assert.equal(f.state().backupRemovalPending, null)
  assert.deepEqual(f.state().cleanupSelection.length, 1, 'changing panels preserves the deliberate source-file selection')
  assert.deepEqual(f.requests, [])
})

test('busy file preview cannot be folded, closed or switched, and a later fold clears its plan', async () => {
  let resolvePreview
  const f = fixture(() => new Promise(resolve => { resolvePreview = resolve }))
  f.store.openDialog('backups'); f.store.setBackupFilesExpanded(true)
  const revision = f.state().cleanupDialogRevision
  const pending = f.actions.previewCleanupRemoval('all')
  await f.actions.previewCleanupRemoval('all')
  assert.equal(f.requests.length, 1)
  assert.equal(f.state().cleanupRemovalBusy, true)
  f.store.setBackupFilesExpanded(false)
  f.store.setBackupView('operations')
  f.store.closeDialog()
  assert.equal(f.state().dialog, 'backups')
  assert.equal(f.state().backupView, 'backups')
  assert.equal(f.state().backupFilesExpanded, true)
  assert.equal(f.state().cleanupDialogRevision, revision)
  resolvePreview({ plan: removalPlan([removalFile('late')], 'all') })
  await pending
  assert.equal(f.state().cleanupRemovalPlan.count, 1)
  assert.equal(f.state().cleanupRemovalBusy, false)
  f.store.setBackupFilesExpanded(false)
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.equal(f.state().cleanupDialogRevision, revision + 1)
})

test('invalidated file previews release their own lock but cannot release or replace a newer preview', async () => {
  let resolveOld, resolveNew
  let requests = 0
  const f = fixture(() => new Promise(resolve => { if (++requests === 1) resolveOld = resolve; else resolveNew = resolve }))
  f.store.openDialog('backups'); f.store.setBackupFilesExpanded(true)
  const oldPreview = f.actions.previewCleanupRemoval('all')
  f.set({ cleanupDialogRevision: f.state().cleanupDialogRevision + 1 })
  resolveOld({ plan: removalPlan([removalFile('old')], 'all') })
  await oldPreview
  assert.equal(f.state().cleanupRemovalBusy, false, 'invalidated requests must not strand their lock')
  assert.equal(f.state().cleanupRemovalPlan, null)

  requests = 0
  const retired = f.actions.previewCleanupRemoval('all')
  f.set({ cleanupDialogRevision: f.state().cleanupDialogRevision + 1, cleanupRemovalBusy: false })
  const current = f.actions.previewCleanupRemoval('all')
  resolveOld({ plan: removalPlan([removalFile('retired')], 'all') })
  await retired
  assert.equal(f.state().cleanupRemovalBusy, true, 'the older finally cannot release the current request lock')
  assert.equal(f.state().cleanupRemovalPlan, null)
  resolveNew({ plan: { ...removalPlan([removalFile('current')], 'all'), token: 'current-plan' } })
  await current
  assert.equal(f.state().cleanupRemovalBusy, false)
  assert.equal(f.state().cleanupRemovalPlan.token, 'current-plan')
})


test('late file previews cannot repopulate a parent replaced by an external lifecycle change', async () => {
  for (const patch of [{ dialog: null }, { dialog: 'confirmDelete' }, { backupFilesExpanded: false }, { backupView: 'operations' }]) {
    let resolvePreview
    const f = fixture(() => new Promise(resolve => { resolvePreview = resolve }))
    f.store.openDialog('backups')
    f.store.setBackupFilesExpanded(true)
    const pending = f.actions.previewCleanupRemoval('all')
    // Simulate external teardown; ordinary user close/switch is covered by the busy guards.
    f.set({ ...patch, cleanupDialogRevision: f.state().cleanupDialogRevision + 1, cleanupRemovalBusy: false, cleanupRemovalPlan: null })
    resolvePreview({ plan: removalPlan([removalFile('late')], 'all') })
    assert.equal(await pending, null)
    for (const [key, value] of Object.entries(patch)) assert.equal(f.state()[key], value)
    assert.equal(f.state().cleanupRemovalPlan, null)
    assert.equal(f.state().cleanupRemovalBusy, false)
    assert.equal(f.state().cleanupRemovalError, null)
    assert.equal(f.requests.length, 1)
  }
})

test('expired or uncertain confirmations retain the selection and show failure without claiming success', async () => {
  const files = [removalFile('one')]
  const f = fixture(async () => { throw new Error('confirmation expired') })
  selectRemoval(f, files)
  f.set({ cleanupRemovalPlan: removalPlan(files) })
  await f.actions.confirmCleanupRemoval(true)
  assert.equal(f.state().cleanupSelection.length, 1)
  assert.equal(f.state().cleanupRemovalResult, null)
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.match(f.state().cleanupRemovalError, /expired/)
  assert.equal(f.state().cleanupFileRevision, 0)
})

test('invalid previews or results cannot become an acknowledged deletion or a successful empty result', async () => {
  const files = [removalFile('one')]
  for (const response of [{}, { plan: { token: 'bad', files: [] } }]) {
    const f = fixture(async () => response)
    selectRemoval(f, files)
    await f.actions.previewCleanupRemoval('selected')
    assert.equal(f.state().cleanupRemovalPlan, null)
    assert.match(f.state().cleanupRemovalError, /Invalid/)
    assert.equal(f.state().cleanupSelection.length, 1)
  }
  const f = fixture(async () => ({ result: {} }))
  selectRemoval(f, files); f.set({ cleanupRemovalPlan: removalPlan(files) })
  await f.actions.confirmCleanupRemoval(true)
  assert.match(f.state().cleanupRemovalError, /Invalid/)
  assert.equal(f.state().cleanupSelection.length, 1)
  assert.equal(f.state().cleanupRemovalResult, null)
})

test('per-session select-all includes rows beyond the fifty rendered records and changed revisions reload expanded content', async () => {
  let files = Array.from({ length: 61 }, (_, i) => removalFile(`file-${i}`))
  const f = fixture(async () => ({ files, errors: [] }))
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', title: 'Session', count: 61, bytes: 610 }, revision: 0, desktop: {}, t: translate, actions: f.actions }
  let tree = render(props)
  nodes(tree).find(node => node.props['aria-expanded'] === false).props.onClick()
  render(props); await flush(); tree = render(props)
  assert.equal(nodes(tree).filter(node => node.type === 'input').length, 51)
  nodes(tree).find(node => node.props.className === 'dshsb-file-select-session').props.onChange()
  assert.equal(f.state().cleanupSelection.length, 61)
  files = [removalFile('replacement')]
  const changedProps = { ...props, group: { ...props.group, count: 1, bytes: 10 }, revision: 1 }
  render(changedProps); await flush(); render(changedProps)
  assert.equal(f.requests.filter(request => request.action === 'cleanup-files').length, 2)
  assert.equal(f.state().cleanupSelection.length, 0)
  assert.equal(Object.keys(f.state().cleanupLoadedFiles).length, 1)
})

test('session file groups page independently and same-name selections retain their source and path', async () => {
  const uploads = Array.from({ length: 55 }, (_, i) => ({ ...removalFile(`file-${i}`, 'session-a', 'attachments'), kind: 'artifact' }))
  const generated = Array.from({ length: 61 }, (_, i) => ({ ...removalFile(`file-${i}`, 'session-a', 'generated'), kind: 'image' }))
  const files = [...generated, ...uploads, removalFile('registered'), removalFile('delivered', 'session-a', 'delivered'),
    { ...removalFile('future', 'session-a', 'future-source'), readOnly: true }]
  const f = fixture(async action => { assert.equal(action, 'cleanup-files'); return { files, errors: [], fingerprint: 'groups-v1' } })
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', title: 'Session', count: files.length, bytes: files.length * 10, fingerprint: 'groups-v1' }, t: translationFor('zh'), actions: f.actions }
  nodes(render(props)).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props); await flush()
  let tree = render(props)
  const groups = () => nodes(tree).filter(node => node.props['data-file-group'])
  const group = category => groups().find(node => node.props['data-file-group'] === category)
  const rows = category => nodes(group(category)).filter(node => node.props.className === 'dshsb-file-record')
  assert.deepEqual(groups().map(node => node.props['data-file-group']), ['attachments', 'generated', 'other'])
  assert.deepEqual(groups().map(node => textOf(nodes(node).find(child => child.type === 'h4'))), ['上传文件 · 55', '生成文件 · 63', '其他文件 · 1'])
  assert.deepEqual(['attachments', 'generated', 'other'].map(category => rows(category).length), [50, 50, 1])
  const firstCheckbox = category => nodes(rows(category)[0]).find(node => node.type === 'input')
  firstCheckbox('attachments').props.onChange()
  tree = render(props)
  assert.equal(firstCheckbox('attachments').props.checked, true)
  assert.equal(firstCheckbox('generated').props.checked, false, 'same name and ID in another source must not share selection')
  firstCheckbox('generated').props.onChange()
  tree = render(props)
  assert.deepEqual(f.state().cleanupSelection.map(key => f.state().cleanupLoadedFiles[key].source).sort(), ['attachments', 'generated'])
  for (const category of ['attachments', 'generated']) {
    const path = nodes(rows(category)[0]).find(node => node.type === 'CleanupFilePath')
    assert.equal(path.props.file.source, category)
    assert.equal(path.props.file.id, 'file-0')
    assert.equal(path.props.path, '/fixture/file-0.txt')
  }
  nodes(group('attachments')).find(node => node.type === 'button').props.onClick()
  tree = render(props)
  assert.deepEqual(['attachments', 'generated', 'other'].map(category => rows(category).length), [55, 50, 1])
  nodes(tree).find(node => node.props.className === 'dshsb-file-select-session').props.onChange()
  tree = render(props)
  assert.equal(f.state().cleanupSelection.length, files.length - 1, 'session selection includes later pages and respects read-only files')
  assert.equal(nodes(tree).find(node => node.props.className === 'dshsb-file-select-session').props.checked, true)
  nodes(group('generated')).find(node => node.type === 'button').props.onClick()
  tree = render(props)
  assert.deepEqual(['attachments', 'generated', 'other'].map(category => rows(category).length), [55, 63, 1])
  assert.equal(f.requests.length, 1, 'pagination and selection reuse the loaded file list')
})

test('confirmation list has bounded rendering, exposes remaining items and resets acknowledgement for a new plan', () => {
  const files = Array.from({ length: 61 }, (_, i) => removalFile(`file-${i}`))
  const f = fixture(async () => ({}))
  f.store.openDialog('backups')
  f.store.setBackupFilesExpanded(true)
  f.set({ cleanupRemovalPlan: removalPlan(files) })
  const render = f.render('CleanupRemovalDialog', true)
  const props = { open: f.context.cleanupFileViewActive(f.state()), t: key => key, actions: f.actions }
  let dialog = render(props)
  assert.equal(dialog.props.className, 'dshsb-cleanup-dialog')
  assert.equal(nodes(dialog.props.children).filter(node => node.type === 'li').length, 50)
  nodes(dialog.props.children).find(node => node.type === 'button').props.onClick()
  dialog = render(props)
  assert.equal(nodes(dialog.props.children).filter(node => node.type === 'li').length, 61)
  nodes(dialog.props.children).find(node => node.type === 'input').props.onChange({ target: { checked: true } })
  f.set({ cleanupRemovalPlan: { ...removalPlan(files), token: 'different-plan' } })
  render(props); dialog = render(props)
  assert.equal(nodes(dialog.props.footer).find(node => node.props.children === 'cleanup.removeConfirm').props.disabled, true)
  f.set({ cleanupRemovalBusy: true })
  dialog = render(props)
  assert.ok(nodes(dialog.props.footer).filter(node => node.type === 'Button').every(node => node.props.disabled))
})

test('readOnly governs all sources and blocks forged rows while backed-up delivered sources remain selectable', () => {
  const f = fixture(async () => ({}))
  const copy = removalFile('copy')
  const backedUp = { ...removalFile('backed-up', 'session-a', 'delivered'), kind: 'delivered', status: 'backed-up', readOnly: false }
  const deliveredWithoutFlag = { ...removalFile('without-flag', 'session-a', 'delivered'), kind: 'delivered' }
  const readOnlyFiles = [
    { ...removalFile('external', 'session-a', 'delivered'), kind: 'delivered', status: 'external', readOnly: true },
    { ...removalFile('backup-only'), status: 'backup-only', readOnly: true },
    { ...removalFile('changed', 'session-a', 'delivered'), kind: 'delivered', status: 'changed', readOnly: true },
    { ...removalFile('protected-upload', 'session-a', 'attachments'), readOnly: true },
  ]
  const files = [copy, backedUp, deliveredWithoutFlag, ...readOnlyFiles]
  f.store.setCleanupFiles('session-a', files)
  for (const file of readOnlyFiles) {
    f.store.toggleCleanupFile(file, 'session-a')
    f.store.toggleCleanupFile({ ...file, readOnly: false }, 'session-a')
  }
  assert.deepEqual(f.state().cleanupSelection, [])
  f.store.toggleCleanupSession('session-a', files)
  assert.deepEqual(f.state().cleanupSelection.map(key => f.state().cleanupLoadedFiles[key].id), ['copy', 'backed-up', 'without-flag'])
  f.store.toggleCleanupSession('session-a', files)
  assert.deepEqual(f.state().cleanupSelection, [])
  f.store.toggleCleanupFile(backedUp, 'session-a')
  assert.equal(f.state().cleanupSelection.length, 1)
  f.store.setCleanupFiles('session-a', [{ ...backedUp, status: 'backup-only', readOnly: true }, ...readOnlyFiles])
  assert.deepEqual(f.state().cleanupSelection, [], 'Refreshing a newly read-only row must prune its previous selection')
})

test('file rows show new backup states, allow backed-up delivered selection, and keep read-only paths accessible', async () => {
  const copy = removalFile('copy')
  const backedUp = { ...removalFile('backed-up', 'session-a', 'delivered'), kind: 'delivered', readOnly: false, status: 'backed-up', paths: ['/fixture/backed-up.txt', '/fixture/backup/backed-up.txt'] }
  const readOnlyFiles = ['backup-only', 'changed', 'external'].map(status => ({
    ...removalFile(status, 'session-a', 'delivered'), kind: 'delivered', readOnly: true, status,
    paths: [status === 'backup-only' ? '/fixture/backup/backup-only.txt' : `/fixture/${status}.txt`],
  }))
  let files = [copy, backedUp, ...readOnlyFiles]
  const f = fixture(async () => ({ files, errors: [] }))
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', title: 'Session', count: files.length, bytes: 50 }, revision: 0, desktop: {}, t: translate, actions: f.actions }
  nodes(render(props)).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props); await flush()
  let tree = render(props)
  const checkbox = id => nodes(tree).find(node => node.type === 'input' && node.props['aria-label']?.endsWith(`：${id}.txt`))
  assert.equal(checkbox(backedUp.id).props.disabled, false)
  assert.equal(checkbox(backedUp.id).props.title, undefined)
  checkbox(backedUp.id).props.onChange()
  tree = render(props)
  assert.equal(checkbox(backedUp.id).props.checked, true)
  for (const file of readOnlyFiles) {
    assert.equal(checkbox(file.id).props.disabled, true)
    assert.equal(checkbox(file.id).props.checked, false)
    assert.match(checkbox(file.id).props.title, /cleanup.deliveredHint/)
    checkbox(file.id).props.onChange()
    assert.match(textOf(tree), new RegExp(`cleanup.fileStatus.${file.status}`))
    assert.ok(nodes(tree).some(node => node.type === 'CleanupFilePath' && node.props.file.id === file.id && node.props.path === file.paths[0]))
  }
  assert.equal(f.state().cleanupSelection.length, 1)
  assert.match(textOf(tree), /cleanup.fileStatus.backed-up/)
  assert.doesNotMatch(textOf(tree), /cleanup.fileKind\.|cleanup.deliveredHint/)
  assert.doesNotMatch(textOf(tree), /cleanup.fileStatus.unknown/)
  assert.equal(nodes(tree).filter(node => node.type === 'CleanupFilePath' && node.props.file.id === backedUp.id).length, 2)
  nodes(tree).find(node => node.props.className === 'dshsb-file-select-session').props.onChange()
  tree = render(props)
  assert.equal(nodes(tree).find(node => node.props.className === 'dshsb-file-select-session').props.checked, true)
  assert.equal(f.state().cleanupSelection.length, 2)
  files = readOnlyFiles
  const changedProps = { ...props, group: { ...props.group, count: 2, bytes: 21 }, revision: 1 }
  render(changedProps); await flush(); tree = render(changedProps)
  const sessionCheckbox = nodes(tree).find(node => node.props.className === 'dshsb-file-select-session')
  assert.equal(sessionCheckbox.props.disabled, true)
  assert.equal(sessionCheckbox.props.checked, false)
  assert.deepEqual(f.state().cleanupSelection, [])
})

test('selected preview includes backed-up delivered sources but filters injected read-only selections', async () => {
  const copy = removalFile('copy')
  const backedUp = { ...removalFile('backed-up', 'session-a', 'delivered'), kind: 'delivered', readOnly: false, status: 'backed-up', paths: ['/fixture/backed-up.txt', '/fixture/backup/backed-up.txt'] }
  const selectable = [copy, backedUp]
  const readOnlyFiles = ['backup-only', 'changed', 'external'].map(status => ({
    ...removalFile(status, 'session-a', 'delivered'), kind: 'delivered', readOnly: true, status,
  }))
  const readOnlyCopy = { ...removalFile('protected'), readOnly: true }
  const f = fixture(async () => ({ plan: removalPlan(selectable) }))
  f.store.openDialog('backups'); f.store.setBackupFilesExpanded(true)
  f.store.setCleanupFiles('session-a', [...selectable, ...readOnlyFiles, readOnlyCopy])
  f.set({ cleanupSelection: Object.keys(f.state().cleanupLoadedFiles) })
  const plan = await f.actions.previewCleanupRemoval('selected')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: {
    scope: 'selected', items: selectable.map(({ sessionId, source, id }) => ({ sessionId, source, id })),
  } }])
  assert.equal(plan.count, 2)
  assert.equal(f.state().cleanupRemovalPlan.files[1].source, 'delivered')
  assert.deepEqual(f.state().cleanupRemovalPlan.files[1].paths, backedUp.paths)
  f.actions.cancelCleanupRemoval()
  f.set({ cleanupSelection: Object.entries(f.state().cleanupLoadedFiles).filter(([, file]) => file.readOnly === true).map(([key]) => key) })
  assert.equal(await f.actions.previewCleanupRemoval('selected'), null)
  assert.equal(f.requests.length, 1)
  assert.match(f.state().cleanupRemovalError, /No files are selected/)
})

test('all-files preview accepts backed-up delivered source rows without requiring loaded file details', async () => {
  const backedUp = { ...removalFile('backed-up', 'session-a', 'delivered'), kind: 'delivered', readOnly: false, status: 'backed-up' }
  const f = fixture(async () => ({ plan: removalPlan([backedUp], 'all') }))
  f.store.openDialog('backups'); f.store.setBackupFilesExpanded(true)
  await f.actions.previewCleanupRemoval('all')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: { scope: 'all' } }])
  assert.equal(f.state().cleanupRemovalPlan.files[0].source, 'delivered')
  assert.equal(f.state().cleanupRemovalPlan.files[0].status, 'backed-up')
  assert.deepEqual(f.state().cleanupLoadedFiles, {})
})

test('a Host preview containing a read-only backup-only, changed, or external row cannot become a deletion plan', async () => {
  for (const scope of ['selected', 'all']) for (const status of ['backup-only', 'changed', 'external']) {
    const readOnly = { ...removalFile(status, 'session-a', 'delivered'), readOnly: true, status }
    const f = fixture(async () => ({ plan: removalPlan([readOnly], scope) }))
    selectRemoval(f, [removalFile('copy')])
    assert.equal(await f.actions.previewCleanupRemoval(scope), null)
    assert.equal(f.state().cleanupRemovalPlan, null)
    assert.match(f.state().cleanupRemovalError, /Invalid cleanup removal preview/)
    await f.actions.confirmCleanupRemoval(true)
    assert.equal(f.requests.length, 1)
  }
})

test('read-only delivered originals and backup copies retain explicit open and reveal actions', async () => {
  for (const [status, path] of [['external', '/fixture/original.txt'], ['backup-only', '/fixture/backup/original.txt']]) {
    const f = fixture(async () => ({ opened: true }))
    const render = f.render('CleanupFilePath', true)
    const props = { file: { source: 'delivered', id: 'original', status, readOnly: true, available: true }, path, sessionId: 'session-a', desktop: { available: true }, t: translate, actions: f.actions }
    nodes(render(props)).find(node => node.props.className === 'dshsb-path-trigger').props.onClick()
    let tree = render(props)
    nodes(tree).find(node => node.props.key === 'default').props.onClick(); await flush()
    tree = render(props)
    nodes(tree).find(node => node.props.key === 'reveal').props.onClick(); await flush()
    assert.deepEqual(f.requests.map(request => request.body.action), ['open', 'reveal'])
    assert.ok(f.requests.every(request => request.body.source === 'delivered' && request.body.path === path))
    assert.deepEqual(f.state().cleanupSelection, [])
  }
})



for (const [code, key] of [['shared-reference', 'status.artifactsShared'], ['user-input-reference', 'status.artifactsInput']]) {
  test(`confirmed ${code} cleanup shows a normal notice with file and reference identity`, async () => {
    const backup = { path: 'session-a/backup' }
    const detail = { id: 'generated-shared', path: '/fixture/plan.md', code, sessionId: 'child-session', reason: 'verified reference' }
    const f = fixture(async (action, body) => action === 'remove' ? { removed: { path: body.path,
      cleanup: { removed: 0, bytes: 0, retained: 1, failed: [], retainedDetails: [detail] },
    } } : { backups: [] })
    seedBackupContents(f, [backup])
    await f.actions.removeOne(backup, 'generated')
    assert.deepEqual(f.state().status.details, [{ key, params: { count: 1, message: '/fixture/plan.md (child-session)' } }])
    const notice = f.render('OperationNotice')({ t: translate })
    assert.equal(nodes(notice).some(node => node.props.role === 'alert' || node.props.className === 'dshsb-error'), false)
    for (const locale of ['zh', 'en']) {
      const text = textOf(f.render('OperationNotice')({ t: translationFor(locale), actions: f.actions }))
      assert.match(text, /\/fixture\/plan\.md/)
      assert.match(text, /child-session/)
      assert.doesNotMatch(text, /未确认|失败|unconfirmed|failed/i)
    }
    f.set({ cleanupRemovalResult: { removed: 0, bytes: 0, retained: 1, failed: [], retainedDetails: [detail], results: [] } })
    const inventory = f.render('CleanupFileInventory')({ revision: 0, t: translate, actions: f.actions })
    assert.match(textOf(inventory), new RegExp(key.replaceAll('.', '\\.')))
    assert.match(textOf(inventory), /\/fixture\/plan\.md.*child-session/)
    assert.doesNotMatch(textOf(inventory), /cleanup.removeResultRetained|cleanup.removeResultFailed|cleanup.removeResultRetry/)
    assert.ok(nodes(inventory).some(node => node.props.role === 'status' && textOf(node).includes(key)))
  })
}

test('confirmed retention does not hide real cleanup failures or double-count retained items', async () => {
  const backup = { path: 'session-a/backup' }
  const f = fixture(async (action, body) => action === 'remove' ? { removed: { path: body.path,
    cleanup: { removed: 0, bytes: 0, retained: 2,
      retainedDetails: [{ id: 'shared', path: '/fixture/shared.txt', code: 'shared-reference', sessionId: 'other', reason: 'shared' }],
      failed: [{ id: 'unknown', reason: 'References cannot be verified' }],
    },
  } } : { backups: [] })
  seedBackupContents(f, [backup])
  await f.actions.removeOne(backup, 'generated')
  assert.deepEqual(f.state().status.details.map(item => [item.key, item.params.count]), [
    ['status.artifactsRetained', 1], ['status.artifactsShared', 1], ['status.artifactsFailed', 1],
  ])
  const footer = f.render('OperationNotice')({ t: translate })
  assert.equal(nodes(footer).filter(node => node.props.className === 'dshsb-error').length, 1)
  assert.match(textOf(footer), /References cannot be verified/)
})

test('backup preview results distinguish actual reclaimed bytes and an unknown remaining count', async () => {
  const backup = { path: 'session-preview/backup', title: 'Preview result' }
  const f = fixture(async (action, body) => action === 'remove' ? { removed: { path: body.path,
    previews: { removed: 2, bytes: 100, retained: null, failed: [{ path: '/private/fixture/previews', reason: 'preview store is unreadable' }] },
  } } : { backups: [] })
  seedBackupContents(f, [backup])
  await f.actions.removeOne(backup)
  assert.deepEqual(withoutOperationId(f.state().status), { key: 'status.backupRemoved', params: {}, details: [
    { key: 'status.previewsCleaned', params: { count: 2, bytes: '100 B' } },
    { key: 'status.previewsUnknown', params: {} },
    { key: 'status.previewsFailed', params: { count: 1, message: '/private/fixture/previews: preview store is unreadable' } },
  ] })
  const footer = f.render('OperationNotice')({ t: translate })
  assert.ok(nodes(footer).some(node => node.props.className === 'dshsb-error' && /preview store is unreadable/.test(textOf(node))))
  assert.doesNotMatch(textOf(footer), /status.previewsRetained/)
})

test('backup cleanup protection shows its exact source as a normal notice without claiming empty files were retained', async () => {
  const cases = [
    ...['persistence', 'memory', 'directory'].map(source => ({ skipped: { code: 'session-exists', source }, key: `status.backupCleanupSkipped.${source}` })),
    { skipped: { code: 'retained-backup' }, key: 'status.backupCleanupSkipped.backup' },
  ]
  for (const { skipped, key } of cases) {
    const f = fixture(async (action, body) => action === 'remove' ? { removed: { path: body.path,
      cleanupSkipped: skipped,
      cleanup: { removed: 0, retained: 0, failed: [] },
      attachments: { removed: 0, retained: 0, deferred: 0, failed: [] },
    } } : { backups: [] })
    seedBackupContents(f, [{ path: 'session-empty/backup' }])
    await f.actions.removeOne({ path: 'session-empty/backup' }, 'all')
    assert.deepEqual(withoutOperationId(f.state().status), { key: 'status.backupRemoved', params: {}, details: [{ key, params: {} }] })
    const notice = f.render('OperationNotice')({ t: translate })
    assert.equal(nodes(notice).some(node => node.props.role === 'alert' || node.props.className === 'dshsb-error'), false)
    assert.doesNotMatch(textOf(notice), /artifactsRetained|attachmentsRetained|Failed|backupCleanupWarning/)
  }
})

test('backup results distinguish confirmed missing objects from unverified objects without claiming either was retained', async () => {
  for (const failed of [[], [{ id: 'unverified-object', reason: 'Registered file was modified or replaced' }]]) {
    const f = fixture(async (action, body) => action === 'remove' ? { removed: { path: body.path,
      cleanupSkipped: { code: 'session-exists', source: 'persistence' },
      cleanup: { removed: 0, retained: failed.length > 0 ? null : 0, missing: failed.length > 0 ? 0 : 1, failed },
    } } : { backups: [] })
    f.store.openDialog('backups')
    seedBackupContents(f, [{ path: 'session-a/backup' }])
    await f.actions.removeOne({ path: 'session-a/backup' }, 'generated')
    const dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
    const body = textOf(dialog.props.children)
    assert.match(body, /status.backupRemoved.*status.backupCleanupSkipped.persistence/)
    assert.doesNotMatch(body, /artifactsRetained|artifactsCleaned/)
    assert.equal(nodes(dialog.props.children).filter(node => node.props.className === 'dshsb-error').length, failed.length)
    if (failed.length > 0) assert.match(body, /status.artifactsFailed.*Registered file was modified or replaced/)
  }
})

test('backup refresh failures preserve artifact retention and cleanup warnings, and older Hosts still report removal', async () => {
  const backup = { path: 'session-a/backup' }
  const f = fixture(async (action, body) => {
    if (action === 'list') throw new Error('list unavailable')
    return { removed: { path: body.path, cleanup: { removed: 0, retained: 3, failed: [] }, warnings: ['cleanup setting is off'] } }
  })
  seedBackupContents(f, [backup])
  f.set({ backups: [backup] })
  await f.actions.removeOne(backup)
  assert.deepEqual(f.state().backups, [])
  assert.equal(f.state().status.key, 'status.backupRemoved')
  assert.deepEqual(f.state().status.details, [
    { key: 'status.artifactsRetained', params: { count: 3 } },
    { key: 'status.backupCleanupWarning', params: { message: 'cleanup setting is off' } },
    { key: 'status.backupRemoveRefreshFailed', params: { message: 'list unavailable' } },
  ])
  const legacy = fixture(async (action, body) => action === 'remove' ? { removed: { path: body.path, removed: true } } : { backups: [] })
  seedBackupContents(legacy, [backup])
  await legacy.actions.removeOne(backup)
  assert.deepEqual(withoutOperationId(legacy.state().status), { key: 'status.backupRemoved', params: {} })
})

test('restore busy state disables every backup row and closing, labels progress, and ignores a stale completed row click', async () => {
  const backup = { path: 'session-a/backup', title: 'Backup' }
  let resolveRestore
  const f = fixture(async action => action === 'restore'
    ? new Promise(resolve => { resolveRestore = resolve }) : { backups: [] })
  f.store.openDialog('backups')
  f.set({ backups: [backup] })
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: false, t: translate, actions: f.actions })
  const staleRestore = nodes(row()).find(node => node.props.key === 'restore')
  staleRestore.props.onClick()
  staleRestore.props.onClick()
  const busy = row()
  assert.equal(busy.props['aria-busy'], true)
  assert.match(textOf(busy), /dialog.backups.restoring/)
  assert.ok(nodes(busy).filter(node => node.type === 'Button').every(node => node.props.disabled))
  const other = render({ backup: { path: 'session-b/backup' }, pending: false, t: translate, actions: f.actions })
  assert.ok(nodes(other).filter(node => node.type === 'Button').every(node => node.props.disabled))
  const manager = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  assert.equal(manager.props.footer.props.disabled, true)
  const viewButtons = nodes(manager.props.children).filter(node => node.props.className === 'dshsb-cleanup-view')
  assert.equal(viewButtons.length, 3)
  assert.ok(viewButtons.every(button => button.props.disabled))
  viewButtons.find(button => button.props.key === 'operations').props.onClick()
  manager.props.onClose()
  manager.props.footer.props.onClick()
  nodes(busy).find(node => node.props.key === 'remove').props.onClick()
  assert.equal(f.state().dialog, 'backups')
  assert.equal(f.state().removePending, null)
  assert.deepEqual(f.requests, [{ action: 'restore', body: { path: backup.path } }])
  resolveRestore({ restored: { title: 'Recovered', backupConsumed: true } })
  await flush()
  assert.equal(f.state().restoreBusy, false)
  staleRestore.props.onClick()
  assert.deepEqual(f.requests.map(request => request.action), ['restore', 'list'])
  assert.equal(f.state().backupStatus.key, 'status.restoredDone')
  assert.equal(f.state().backupError, null)
  assert.equal(f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions }).props.footer.props.disabled, false)
})

test('Backup modal shows actual restore counts and legacy limits, while sidebar live announcements are suppressed', async () => {
  const f = fixture(async action => action === 'restore' ? { restored: {
    title: 'Recovered', generatedFiles: { restored: 2, existing: 0 },
    attachmentFiles: { existing: 3, legacy: true }, cleanupWarning: 'cleanup marker retained',
  } } : { backups: [] })
  f.store.openDialog('backups')
  await f.actions.restoreOne({ path: 'session-a/backup' })
  const dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  const body = textOf(dialog.props.children)
  assert.match(body, /status.restored.*Recovered/)
  assert.match(body, /status.restoreGenerated.restored.*"count":2/)
  assert.match(body, /status.restoreGenerated.existing.*"count":0/)
  assert.match(body, /status.restoreAttachments.existing.*"count":3/)
  assert.match(body, /status.restoreAttachmentsLegacy.*cleanup marker retained/)
  assert.doesNotMatch(body, /status.restoreArtifacts|status.restoreAttachments.restored/)
  assert.doesNotMatch(body, /dialog.backups.payloadUnchecked/)
  assert.equal(nodes(dialog.props.children).filter(node => node.props.role === 'status').length, 2, 'backup feedback and scan announcements use separate status regions')
  const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.doesNotMatch(textOf(footer), /status.restoreGenerated.restored/)
  assert.equal(nodes(footer).some(node => ['status', 'alert'].includes(node.props.role)), false)
  assert.ok(nodes(footer).filter(node => node.props.className === 'dshsb-status').every(node => node.props['aria-live'] === 'off'))
  f.store.closeDialog()
  const after = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.doesNotMatch(textOf(after), /status.restoreGenerated.restored/)
  assert.equal(nodes(after).filter(node => node.props.role === 'status').length, 0)
})

test('Backup modal contains deletion retention reasons and warnings, and a failed retry stays in that modal', async () => {
  let removals = 0
  const backup = { path: 'session-a/backup', title: 'Backup' }
  const f = fixture(async (action, body) => {
    if (action === 'remove') {
      if (++removals > 1) throw new Error('attachment payload in use')
      return { removed: { path: body.path, cleanup: { retained: 2, failed: [{ reason: 'generated file changed' }] },
        attachments: { retained: 3, failed: [] }, warnings: ['cleanup setting is off'] } }
    }
    throw new Error('list unavailable')
  })
  f.store.openDialog('backups')
  f.set({ backups: [backup] })
  await f.actions.removeOne(backup)
  let dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  const body = textOf(dialog.props.children)
  assert.match(body, /status.backupRemoved.*status.artifactsRetained.*"count":2/)
  assert.match(body, /generated file changed.*status.attachmentsRetained.*"count":3/)
  assert.match(body, /cleanup setting is off.*status.backupRemoveRefreshFailed.*list unavailable/)
  assert.equal(nodes(dialog.props.children).filter(node => node.props.role === 'status').length, 2)
  assert.equal(nodes(dialog.props.children).filter(node => node.props.role === 'alert').length, 0)
  const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.equal(nodes(footer).some(node => ['status', 'alert'].includes(node.props.role)), false)
  const other = { path: 'session-b/backup' }
  f.set({ backups: [other] })
  await f.actions.removeOne(other)
  dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  assert.match(textOf(dialog.props.children), /attachment payload in use/)
  assert.doesNotMatch(textOf(dialog.props.children), /status.backupRemoved|generated file changed/)
  assert.equal(nodes(dialog.props.children).filter(node => node.props.role === 'alert').length, 1)
  assert.equal(f.state().error, null, 'avoid a competing global error dialog')
  assert.equal(f.state().removeBusy, false)
})

test('backup rows show session information and actions without internal format or manifest declarations', () => {
  const f = fixture(async () => ({}))
  const render = f.render('BackupRow')
  const variants = [
    { version: 4, payloads: { generated: true, artifacts: true, attachments: true } },
    { version: 3, payloads: { generated: true, artifacts: true, attachments: false } },
    { version: 1, payloads: { generated: false, artifacts: false, attachments: false } },
    {},
    { version: 4, payloads: { generated: true, artifacts: true, attachments: false } },
  ]
  for (const variant of variants) {
    const row = render({ backup: { path: 'session-a/backup', title: 'Session backup', bytes: 1024, ...variant }, pending: false, t: translate, actions: f.actions })
    const body = textOf(row)
    assert.match(body, /Session backup/)
    assert.match(body, /1\.0 KB/)
    assert.doesNotMatch(body, /dialog\.backups\.(?:metadata|version|generatedPayload|artifactPayload|attachmentPayload|attachmentMissing|attachmentReferences|noPayload|payloadUnknown)/)
    assert.equal(nodes(row).some(node => node.props.className === 'dshsb-backup-metadata'), false)
    assert.deepEqual(nodes(row).filter(node => node.type === 'Button').map(node => node.props.key), ['restore', 'verify', 'remove'])
  }
  const dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  assert.doesNotMatch(textOf(dialog.props.children), /payloadUnchecked/)
})

test('both locales render every restore metric without inventing missing counts', () => {
  const locales = ['zh', 'en'].map(locale => {
    const match = source.match(new RegExp(`^const ${locale} = \\{[\\s\\S]*?^\\}`, 'm'))
    assert.ok(match)
    return new Script(`${match[0]}\n${locale}`).runInNewContext()
  })
  for (const locale of locales) {
    assert.ok(locale['dialog.backups.restoring'])
    for (const key of ['title', 'loading', 'loadFailed', 'retry', 'unavailable', 'partial', 'group.generated', 'group.attachments', 'group.other', 'uploadHint', 'tryClean', 'retain', 'notIncluded', 'unknown', 'empty', 'truncated', 'categoryTruncated']) {
      assert.ok(locale[`backupFiles.${key}`], `backupFiles.${key}`)
    }
    for (const group of ['Generated', 'Artifacts', 'Attachments']) for (const metric of ['restored', 'existing']) {
      assert.match(locale[`status.restore${group}.${metric}`], /\{count\}/)
    }
    assert.ok(locale['status.restoreAttachmentsLegacy'])
  }
})

test('manual removal reports missing and protected upload subsets without repeating total removal or retention counts', () => {
  const result = { removed: 2, bytes: 20, retained: 4, failed: [], results: [
    { source: 'artifacts', removed: 1, missing: 2, retained: 0, failed: [] },
    { source: 'attachments', removed: 1, missing: 1, retained: 4, deferred: 3, restartRequired: 2, failed: [] },
  ] }
  for (const locale of ['zh', 'en']) {
    const f = fixture(async () => ({ groups: [], errors: [] }))
    f.set({ cleanupRemovalResult: result })
    const tree = f.render('CleanupFileInventory')({ revision: 0, t: translate, actions: f.actions })
    const text = textOf(tree)
    assert.match(text, /cleanup.removeResultRemoved.*"count":2/)
    assert.match(text, /cleanup.removeResultRetained.*"count":4/)
    assert.match(text, /cleanup.removeResultMissing.*"count":3/)
    assert.match(text, /status.attachmentsDeferred.*"count":1/)
    assert.match(text, /status.attachmentsRestartRequired.*"count":2/)
    assert.equal((text.match(/cleanup\.removeResultRemoved/g) ?? []).length, 1)
    assert.doesNotMatch(text, /status.artifactsCleaned|status.attachmentsCleaned|status.attachmentsRetained|cleanup.removeResultEmpty/)
    const localized = textOf(f.render('CleanupFileInventory')({ revision: 0, t: translationFor(locale), actions: f.actions }))
    assert.doesNotMatch(localized, /cleanup\.removeResultMissing|status\.attachments(?:Deferred|RestartRequired)/)
  }
  const missing = fixture(async () => ({}))
  missing.set({ cleanupRemovalResult: { removed: 0, bytes: 0, retained: 0, failed: [], results: [{ missing: 1 }] } })
  const tree = missing.render('CleanupFileInventory')({ revision: 0, t: translate, actions: missing.actions })
  assert.match(textOf(tree), /cleanup.removeResultMissing.*"count":1/)
  assert.doesNotMatch(textOf(tree), /cleanup.removeResultEmpty/)
})

test('unavailable backup roots have a translated explanation in both locales', () => {
  const health = { status: 'unavailable', rootStatus: 'unavailable', scannedAt: '2026-12-01T00:00:00Z',
    summary: { discovered: 0, healthy: 0, limited: 0, invalid: 0, unreadable: 0, pending: 0, issues: 0 }, backups: [], issues: [] }
  for (const locale of ['zh', 'en']) {
    const f = fixture(async () => ({}))
    f.set({ backupHealthScan: health })
    const tree = f.render('BackupHealthPanel')({ t: translationFor(locale) })
    assert.doesNotMatch(textOf(tree), /dialog\.backups\.healthRoot/)
  }
})

test('Backup success live region is mounted empty before results and remains separate from error alerts', async () => {
  let resolveRestore
  const f = fixture(async action => {
    if (action === 'restore') return new Promise(resolve => { resolveRestore = resolve })
    if (action === 'remove') throw new Error('backup is in use')
    return { backups: [] }
  })
  f.store.openDialog('backups')
  const render = f.render('BackupsDialog')
  const dialog = () => render({ open: true, t: translate, actions: f.actions })
  const statusOf = tree => {
    const status = nodes(tree.props.children).find(node => node.props.key === 'backup-status')
    assert.equal(status.type, 'div')
    assert.equal(status.props.key, 'backup-status')
    assert.equal(status.props.role, 'status')
    assert.equal(status.props['aria-atomic'], true)
    assert.equal(nodes(tree.props.children).filter(node => node.props.role === 'status').length, 2)
    const scanStatus = nodes(tree.props.children).find(node => node.props.className === 'dshsb-visually-hidden' && node.props.role === 'status')
    assert.equal(textOf(scanStatus), '', 'the idle scan announcement remains mounted but empty')
    return status
  }
  const initial = statusOf(dialog())
  assert.equal(textOf(initial), '', 'mount an empty live region before the asynchronous result')
  const restore = f.actions.restoreOne({ path: 'session-a/backup', title: 'A' })
  assert.equal(textOf(statusOf(dialog())), '', 'busy state cannot unmount the live region')
  resolveRestore({ restored: { title: 'Recovered', backupConsumed: true } })
  await restore
  const success = statusOf(dialog())
  assert.equal(success.type, initial.type)
  assert.equal(success.props.key, initial.props.key)
  assert.match(textOf(success), /status.restoredDone.*Recovered/)
  const other = { path: 'session-b/backup' }
  f.set({ backups: [other] })
  await f.actions.removeOne(other)
  const failed = dialog()
  assert.equal(textOf(statusOf(failed)), '', 'errors clear only the status content, not its container')
  const alerts = nodes(failed.props.children).filter(node => node.props.role === 'alert')
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].props.key, 'backup-error')
  assert.match(textOf(alerts[0]), /backup is in use/)
  assert.notEqual(alerts[0], failed.props.children.children[0])
  const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.equal(nodes(footer).some(node => ['status', 'alert'].includes(node.props.role)), false)
})

test('delete-all stays available for declared upload copies even though inventory advertises no removable count', async () => {
  const attachmentGroup = {
    sessionId: 'session-uploads', count: 2, bytes: 20, artifacts: 0, attachments: 2, delivered: 0, removable: 0,
    fingerprint: null, title: 'Uploads',
  }
  const externalGroups = [
    { sessionId: 'session-external', count: 1, bytes: 10, artifacts: 0, attachments: 0, delivered: 1, removable: 0, title: 'External' },
    { sessionId: 'session-readonly', count: 1, bytes: 10, artifacts: 1, attachments: 0, delivered: 0, removable: 0, title: 'Read only' },
  ]
  for (const [groups, disabled] of [[[attachmentGroup], false], [externalGroups, true], [[], true]]) {
    const f = fixture(async () => ({ groups, errors: [], desktop: { available: false } }))
    const render = f.render('CleanupFileInventory', true)
    const props = { revision: 0, t: translate, actions: f.actions }
    render(props); await flush()
    const tree = render(props)
    const button = nodes(tree).find(node => node.type === 'button' && textOf(node).includes('cleanup.removeAll'))
    assert.ok(button, 'the delete-all button must render')
    assert.equal(button.props.disabled, disabled, JSON.stringify(groups))
  }
})

test('session trash actions map all four choices and submit only the confirmation token', async () => {
  const sessionIds = ['session-a', 'session-b']
  for (const [options, deletionScope] of [
    [{}, 'session'], [{ attachments: true }, 'attachments'], [{ generated: true }, 'generated'],
    [{ attachments: true, generated: true }, 'all'],
  ]) {
    const f = fixture(async action => action === 'trash-delete-preview' ? { token: 'fixture-confirmation' } : { deleted: true })
    assert.equal((await f.actions.moveSessionsToTrash(sessionIds, options)).deleted, true)
    assert.deepEqual(f.wireRequests, [
      { action: 'trash-delete-preview', body: { sessionIds, deletionScope } },
      { action: 'trash-delete', body: { token: 'fixture-confirmation' } },
    ])
  }
})

for (const batch of [false, true]) {
  test('trash comparison is lazy, updates both columns locally and binds the reviewed files ' + (batch ? 'in a batch' : 'individually'), async () => {
    const sessionIds = batch ? ['session-a', 'session-b'] : ['session-a']
    const versions = { attachments: 'upload-version', generated: 'output-version' }
    const files = [
      { name: 'input.png', paths: ['/live/input.png'], bytes: 400, category: 'attachments' },
      { name: 'summary.txt', paths: ['/live/summary.txt'], bytes: 120, category: 'generated' },
    ]
    const f = fixture(async action => {
      if (action === 'trash-files') return { versions, files }
      if (action === 'trash-delete-preview') throw Object.assign(new Error('stale'), { code: 'session-backup/trash-list-changed' })
      assert.fail('unexpected mutation')
    })
    if (batch) { f.set({ ids: sessionIds }); f.store.openDialog('confirmDelete') }
    else f.store.openDeleteOne(sessionIds[0], 'Design')
    const render = f.render(batch ? 'ConfirmDeleteDialog' : 'DeleteOneDialog', true)
    const t = translationFor('zh')
    const dialog = () => render({ open: true, t, actions: f.actions })
    const controls = () => {
      const child = nodes(dialog().props.children).find(node => node.type === f.context.TrashFileOptions)
      return child.type(child.props)
    }
    const columns = () => {
      const child = nodes(controls()).find(node => node.type === f.context.TrashCompareColumns)
      return f.render('TrashCompareColumns')(child.props).children.map(textOf)
    }
    const toggle = () => nodes(controls()).find(node => node.props.className === 'dshsb-files-toggle').props.onClick()
    const check = (k, checked) => nodes(controls()).filter(node => node.props.type === 'checkbox')[k].props.onChange({ currentTarget: { checked } })
    assert.doesNotMatch(textOf(controls()), /input.png/)
    assert.equal(f.requests.length, 0)
    toggle()
    assert.equal(confirmButton(dialog()).props.disabled, true)
    await flush()
    for (const mask of [0, 1, 3, 2]) {
      check(0, Boolean(mask & 1)); check(1, Boolean(mask & 2))
      const [moving, staying] = columns()
      assert.match(moving, /会话记录/)
      for (const [index, file] of files.entries()) {
        assert.equal(moving.includes(file.name), Boolean(mask & (1 << index)))
        assert.equal(staying.includes(file.name), !moving.includes(file.name))
      }
    }
    assert.deepEqual(f.requests, [{ action: 'trash-files', body: { sessionIds } }])
    toggle()
    confirmButton(dialog()).props.onClick()
    await flush()
    assert.deepEqual(f.requests[1], { action: 'trash-delete-preview', body: { sessionIds, deletionScope: 'generated', versions } })
    assert.match(textOf(dialog().props.children), /所选文件有变化/)
    await flush()
    assert.equal(f.requests[2].action, 'trash-files')
    assert.equal(f.requests.length, 3)
    assert.equal(f.state().dialog, batch ? 'confirmDelete' : 'deleteOne')
  })
}

test('failed file comparison can retry, never treats an unknown file list as empty and keeps record-only deletion available', async () => {
  const f = fixture(async action => {
    assert.equal(action, 'trash-files')
    return { files: [{}] }
  })
  f.store.openDeleteOne('session-a', 'Test')
  const render = f.render('DeleteOneDialog', true)
  const dialog = () => render({ open: true, t: translationFor('en'), actions: f.actions })
  const controls = () => {
    const child = nodes(dialog().props.children).find(node => node.type === f.context.TrashFileOptions)
    return child.type(child.props)
  }
  nodes(controls()).find(node => node.props.className === 'dshsb-files-toggle').props.onClick()
  dialog()
  await flush()
  assert.match(textOf(controls()), /Could not load the comparison/)
  assert.equal(confirmButton(dialog()).props.disabled, false)
  nodes(controls()).find(node => node.props.type === 'checkbox').props.onChange({ currentTarget: { checked: true } })
  assert.equal(confirmButton(dialog()).props.disabled, true)
  confirmButton(dialog()).props.onClick()
  assert.equal(f.requests.length, 1)
})

for (const missing of [true, false]) {
  test('comparison handles ' + (missing ? 'unregistered route' : 'missing session') + ' and retries only the read', async () => {
    let first = true
    const f = fixture(async action => {
      assert.equal(action, 'trash-files')
      if (!first) return { files: [], versions: { attachments: 'a', generated: 'g' } }
      first = false
      const call = new Script('(' + source.slice(source.indexOf('async function call('), source.indexOf('function messageOf(')) + ')').runInNewContext({
        ROUTE: 'api/session.backup', fetch: async () => new Response(missing ? 'Not Found' : JSON.stringify({ error: { code: 'session/not-found' } }), { status: 404 }),
      })
      return call('trash-files', { sessionIds: ['session-example'] })
    })
    f.store.openDeleteOne('session-example', 'Example')
    const render = f.render('DeleteOneDialog', true)
    const dialog = () => render({ open: true, t: translationFor('zh'), actions: f.actions })
    const controls = () => {
      const child = nodes(dialog().props.children).find(node => node.type === f.context.TrashFileOptions)
      return child.type(child.props)
    }
    nodes(controls()).find(node => node.props.type === 'checkbox').props.onChange({ currentTarget: { checked: true } })
    nodes(controls()).find(node => node.props.className === 'dshsb-files-toggle').props.onClick()
    dialog()
    await flush()
    assert.match(textOf(controls()), missing ? /重新加载 DSH/ : /找不到所选会话/)
    assert.doesNotMatch(textOf(controls()), /api.session.backup/)
    assert.equal(confirmButton(dialog()).props.disabled, true)
    nodes(controls()).find(node => node.type === 'Button').props.onClick()
    dialog()
    await flush()
    assert.equal(confirmButton(dialog()).props.disabled, false)
    assert.equal(nodes(controls()).find(node => node.props.type === 'checkbox').props.checked, true)
    assert.deepEqual(f.requests.map(row => row.action), ['trash-files', 'trash-files'])
  })
}

test('filtering backups cannot select, prepare or confirm hidden records', async () => {
  const backups = ['Amber', 'Blue', 'Amber notes'].map((title, i) => ({ title, sessionId: 'session-' + i, path: '/backup/' + i }))
  const f = fixture(async action => {
    if (action === 'contents') return { contents: backupContentsWith([]) }
    if (action === 'list') return { backups: backups.map(backup => ({ ...backup, title: 'Renamed' })) }
    assert.fail('no deletion is authorized')
  })
  f.store.openDialog('backups')
  f.set({ backups })
  const render = f.render('BackupsDialog')
  const panel = () => nodes(render({ open: true, actions: f.actions, t: translationFor('zh') }).props.children)
  const search = () => panel().find(node => node.props.type === 'search')
  const change = value => search().props.onChange({ target: { value } })
  f.store.toggleAllBackups()
  change(' AMBER ')
  assert.deepEqual(f.state().backupSelection, ['/backup/0', '/backup/2'])
  assert.equal(panel().filter(node => node.type === f.context.BackupRow).length, 2)
  f.store.toggleBackup('/backup/1')
  assert.equal(f.state().backupSelection.length, 2)
  change('session-1')
  assert.deepEqual(f.state().backupSelection, [])
  f.store.toggleAllBackups()
  assert.deepEqual(f.state().backupSelection, ['/backup/1'])
  change('blue')
  await f.actions.prepareBackupRemoval()
  assert.equal(search().props.disabled, true)
  change('amber')
  assert.equal(f.state().backupQuery, 'blue')
  await f.actions.refreshBackups()
  assert.equal(f.state().backupRemovalPending, null)
  assert.deepEqual(f.state().backupSelection, [])
  await f.actions.removeSelectedBackups()
  assert.deepEqual(f.requests, [{ action: 'contents', body: { path: '/backup/1' } }, { action: 'list', body: undefined }])
  f.store.closeDialog()
  f.store.openDialog('backups')
  assert.equal(f.state().backupQuery, '')
})

test('operation search and attention filter preserve unconfirmed results and keep diagnostics outside details', () => {
  const f = fixture(async () => assert.fail('filtering is local'))
  const operations = ['completed', 'interrupted', 'failed', 'running'].map((status, i) => ({
    operationId: 'op-' + i, sessionId: 'session-' + i, kind: 'create', stage: 'created', status,
    ...(i === 2 ? { error: { message: 'source unavailable' } } : {}),
  }))
  f.set({ backups: [{ title: 'Design notes', sessionId: 'session-2' }], operations, operationsNextCursor: 'more' })
  const component = f.render('OperationHistory')
  const view = () => nodes(component({ t: translationFor('zh'), actions: f.actions }))
  const rows = () => view().filter(node => node.props['data-operation-id'])
  const search = value => view().find(node => node.props.type === 'search').props.onChange({ target: { value } })
  const toggle = () => view().find(node => node.props.className === 'dshsb-filter').props.onClick()
  assert.equal(rows().length, 4)
  toggle()
  assert.equal(rows().length, 3)
  assert.match(textOf(rows()[0]), /已中断/)
  search('DESIGN')
  assert.equal(rows().length, 1)
  const [row] = rows()
  const disclosure = nodes(row).find(node => node.type === 'details')
  assert.match(textOf(nodes(disclosure).find(node => node.type === 'summary')), /Design notes/)
  assert.match(textOf(disclosure), /op-2/)
  assert.doesNotMatch(textOf(disclosure), /source unavailable/)
  assert.match(textOf(row), /source unavailable/)
  search('op-0')
  assert.equal(rows().length, 0)
  assert.ok(view().some(node => node.props.key === 'load-more-operations'))
  toggle()
  assert.equal(rows().length, 1)
  assert.deepEqual(f.requests, [])
})

test('manual batch status distinguishes new, updated and reused backups and counts confirmed work after interruption', async () => {
  const f = fixture(async (_, body) => {
    if (body.sessionId === 'stop') throw new Error('read failed')
    return { backup: { reused: body.sessionId === 'reuse', updated: body.sessionId === 'update' } }
  })
  await f.actions.backupMany(['new', 'reuse', 'update', 'another-new'])
  assert.deepEqual(f.state().status, { key: 'status.backupBreakdown', params: { created: 2, updated: 1, reused: 1 } })
  await f.actions.backupMany(['update', 'stop', 'unattempted'])
  assert.deepEqual(f.state().error, { key: 'status.backupStopped', params: { done: 1, total: 3, message: 'read failed' } })
  assert.equal(f.requests.length, 6)
})

for (const batch of [true, false]) {
  test('unverified outputs stay separate and retry only the read ' + (batch ? 'in batch' : 'individually'), async () => {
    const issue = { code: 'content', path: '/project/edited.md', sessionId: 'session-a', category: 'generated' }
    let checks = 0
    const f = fixture(async action => {
      if (action === 'trash-delete-preview') throw Object.assign(new Error('A generated source could not be verified'),
        { code: 'session-backup/trash-coverage', details: { files: [issue] } })
      assert.equal(action, 'trash-files')
      return { versions: { attachments: 'a', generated: 'g' }, issues: ++checks === 1 ? [issue] : [],
        files: [{ name: 'verified.png', category: 'attachments', paths: ['/project/verified.png'], bytes: 32 }] }
    })
    if (batch) { f.set({ ids: ['session-a', 'session-b'] }); f.store.openDialog('confirmDelete') }
    else f.store.openDeleteOne('session-a', 'Example')
    const render = f.render(batch ? 'ConfirmDeleteDialog' : 'DeleteOneDialog', true)
    const dialog = () => render({ open: true, t: translationFor('zh'), actions: f.actions })
    const controls = () => {
      const child = nodes(dialog().props.children).find(node => node.type === f.context.TrashFileOptions)
      return child.type(child.props)
    }
    const toggle = () => nodes(controls()).find(node => node.props.className === 'dshsb-files-toggle').props.onClick()
    const retry = async () => { nodes(controls()).find(node => node.type === 'Button').props.onClick(); dialog(); await flush() }
    dialog(); await flush()
    confirmButton(dialog()).props.onClick()
    await flush()
    assert.match(textOf(controls()), /edited.md/)
    assert.match(textOf(controls()), /内容与会话记录不一致/)
    assert.doesNotMatch(textOf(controls()), /could not be verified/)
    assert.equal(confirmButton(dialog()).props.disabled, true)
    await retry()
    const child = nodes(controls()).find(node => node.type === f.context.TrashCompareColumns)
    assert.deepEqual(plain(child.props.files).map(file => file.name), ['verified.png'])
    toggle()
    assert.equal(confirmButton(dialog()).props.disabled, true)
    confirmButton(dialog()).props.onClick()
    await retry()
    assert.equal(confirmButton(dialog()).props.disabled, false)
    assert.deepEqual(f.requests.map(row => row.action), ['trash-delete-preview', 'trash-files', 'trash-files'])
  })
}

test('shared image uses the same short label in comparison and conflict, with full path and parent session', async () => {
  const path = '/home/attachments/v1/objects/ab/' + 'ab'.repeat(32)
  const row = { category: 'attachments', path, sessionId: 'session-child', parentSessionId: 'session-parent', parentTitle: '文档整理' }
  const f = fixture(async () => { throw Object.assign(new Error('shared'), { code: 'session-backup/trash-shared', details: { conflicts: [row] } }) })
  const t = translationFor('zh')
  const file = { category: 'attachments', name: 'ab'.repeat(32), paths: [path], bytes: 140 }
  const comparison = f.render('TrashCompareColumns')({ files: [file], selection: { attachments: true }, t })
  assert.match(textOf(comparison), /上传图片 · abababab…ababab/)
  const details = nodes(comparison).find(node => node.type === f.context.TrashPathActions)
  assert.ok(textOf(f.render('TrashPathActions')(details.props)).includes(path))
  f.store.openDeleteOne('session-target', 'Test')
  const dialog = f.render('DeleteOneDialog', true)
  const props = { open: true, t, actions: f.actions }
  const options = nodes(dialog(props).props.children).find(node => node.type === f.context.TrashFileOptions)
  nodes(options.type(options.props)).find(node => node.props.type === 'checkbox').props.onChange({ currentTarget: { checked: true } })
  dialog(props); await flush()
  confirmButton(dialog(props)).props.onClick()
  await flush()
  assert.equal(f.state().deleteReq, null)
  const error = f.render('ErrorDialog')({ open: true, t })
  const content = textOf(error.props.children)
  assert.match(content, /父会话 · 文档整理/)
  assert.match(content, /上传图片 · abababab…ababab/)
  assert.match(content, /session-child/)
  assert.ok(content.includes(path))
  assert.deepEqual(f.requests.map(r => r.action), ['trash-delete-preview'])
})

test('unverified reference errors identify the affected session in the local language', () => {
  const f = fixture(async () => assert.fail())
  const t = translationFor('zh')
  const message = f.context.trashFailureMessage({ code: 'session-backup/trash-catalog', details: { sessionId: 'session-damaged' } }, t)
  assert.match(message, /无法核验会话 session-damaged/)
  assert.match(f.context.trashFailureMessage({ code: 'session-backup/trash-references-changed' }, t), /稍后重试/)
})

for (const batch of [false, true]) {
  test('review of changed outputs requires an explicit choice and resets after recheck ' + (batch ? 'in batch' : 'individually'), async () => {
    const sessionIds = batch ? ['session-a', 'session-b'] : ['session-a']
    const versions = { attachments: 'attachments', generated: 'generated' }
    const issue = { code: 'content', category: 'generated', path: '/output/edited.txt', sessionId: sessionIds[0] }
    const review = { version: 'a'.repeat(64), files: [{ ...issue, originalBytes: 3, bytes: 6 }] }
    const f = fixture(async (action, body) => {
      if (action === 'trash-files') return { versions, files: [], issues: [issue], review }
      if (action === 'trash-delete-preview' && !body.keepChangedVersion) throw Object.assign(new Error('incomplete'),
        { code: 'session-backup/trash-coverage', details: { files: [issue], reviewChanges: true } })
      if (action === 'trash-delete-preview') return { token: 'review' }
      assert.equal(action, 'trash-delete')
      return { deleted: true }
    })
    if (batch) { f.set({ ids: sessionIds }); f.store.openDialog('confirmDelete') }
    else f.store.openDeleteOne(sessionIds[0], 'Example')
    const render = f.render(batch ? 'ConfirmDeleteDialog' : 'DeleteOneDialog', true)
    const dialog = () => render({ open: true, t: translationFor('zh'), actions: f.actions })
    const controls = () => {
      const child = nodes(dialog().props.children).find(node => node.type === f.context.TrashFileOptions)
      return child.type(child.props)
    }
    const check = (index, checked) => nodes(controls()).filter(node => node.props.type === 'checkbox')[index].props.onChange({ currentTarget: { checked } })
    const keep = () => nodes(controls()).find(node => node.props.className?.includes('dshsb-trash-keep')).props.onClick()
    dialog(); await flush()
    check(0, batch); check(1, true)
    confirmButton(dialog()).props.onClick(); await flush(); dialog(); await flush()
    assert.equal(confirmButton(dialog()).props.disabled, true)
    assert.match(textOf(controls()), /1 个生成文件已修改/)
    keep()
    assert.equal(confirmButton(dialog()).props.disabled, false)
    assert.deepEqual(nodes(controls()).filter(node => node.props.type === 'checkbox').map(node => node.props.checked), [batch, false])
    assert.deepEqual(f.requests.map(row => row.action), ['trash-delete-preview', 'trash-files'])
    check(1, true); check(1, false)
    assert.equal(confirmButton(dialog()).props.disabled, true)
    keep()
    nodes(controls()).find(node => node.type === 'Button').props.onClick(); dialog(); await flush()
    assert.equal(confirmButton(dialog()).props.disabled, true)
    keep(); confirmButton(dialog()).props.onClick(); await flush()
    assert.deepEqual(f.requests.slice(-2), [
      { action: 'trash-delete-preview', body: { sessionIds, deletionScope: batch ? 'attachments' : 'session',
        keepChangedVersion: review.version, ...(batch && { versions }) } },
      { action: 'trash-delete', body: { token: 'review' } },
    ])
  })
}

test('sidebar has only controls and the app-level status can be dismissed without clearing a newer result', () => {
  const f = fixture(async () => ({}))
  const status = { key: 'trash.deleted', params: { count: 2 }, details: ['follow-up warning'] }
  f.set({ status })
  const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.doesNotMatch(textOf(footer), /trash.deleted|follow-up warning/)
  assert.equal(nodes(footer).some(node => node.props.role === 'status' || node.props.role === 'alert'), false)
  const render = f.render('OperationNotice')
  const old = render({ t: translate })
  assert.match(textOf(old), /trash.deleted.*follow-up warning/)
  const next = { key: 'status.backupCreated', params: { count: 1 } }
  f.set({ status: next })
  nodes(old).find(node => node.type === 'Button').props.onClick()
  assert.deepEqual(plain(f.state().status), next)
  nodes(render({ t: translate })).find(node => node.type === 'Button').props.onClick()
  assert.equal(render({ t: translate }), null)
})

test('file warnings render before the session name card', () => {
  const f = fixture(async () => ({}))
  const view = f.render('TrashFileOptions')({ title: 'Example', selection: {}, t: translate, comparison: {
    expanded: true, data: { issues: [{ code: 'missing', path: '/fixture/absent.txt' }] },
  } })
  const index = className => view.children.findIndex(node => node?.props?.className === className)
  assert.ok(index('dshsb-trash-retry') >= 0 && index('dshsb-trash-retry') < index('dshsb-trash-box'))
})

for (const batch of [false, true]) {
  test('individual generated choices and second confirmation ' + (batch ? 'in a batch' : 'in one session'), async () => {
    const sessionIds = batch ? ['session-a', 'session-b'] : ['session-a']
    const [a, b, c] = ['a', 'b', 'c'].map(x => x.repeat(64))
    const versions = { attachments: 'uploads', generated: 'e'.repeat(64) }
    const files = [{ category: 'generated', name: 'safe.md', paths: ['/work/safe.md'], selectId: a, bytes: 42 }]
    const issues = ['edited.txt', 'kept.txt'].map(name => ({ code: 'content', category: 'generated', path: '/work/' + name, sessionId: 'session-a' }))
    const review = { version: 'f'.repeat(64), files: issues.map((row, i) => ({ ...row, selectId: i ? c : b, bytes: 42, originalBytes: 21 })) }
    const f = fixture(async (action, body) => {
      if (action === 'trash-files') return { versions, files, issues, review, issueTargets: ['item', 'item'], desktop: { available: true, fileManager: 'finder' } }
      if (action === 'trash-delete-preview') {
        assert.deepEqual(plain(body.generatedIds), [a, b])
        assert.equal(body.reviewVersion, review.version)
        return { token: 'selection', generatedIds: body.generatedIds, confirmChanges: [{ id: b, path: issues[0].path }] }
      }
      assert.equal(action, 'trash-delete')
      return { deleted: true }
    })
    if (batch) { f.set({ ids: sessionIds }); f.store.openDialog('confirmDelete') }
    else f.store.openDeleteOne(sessionIds[0], 'Example')
    const render = f.render(batch ? 'ConfirmDeleteDialog' : 'DeleteOneDialog', true)
    const dialog = () => render({ open: true, t: translationFor('zh'), actions: f.actions })
    const controls = () => {
      const child = nodes(dialog().props.children).find(node => node.type === f.context.TrashFileOptions)
      return child.type(child.props)
    }
    const button = text => nodes(controls()).find(row => row.type === 'button' && textOf(row).includes(text))
    const check = (tree, label, checked) => nodes(tree).find(row => row.props['aria-label']?.endsWith(label)).props.onChange({ currentTarget: { checked } })
    button('查看文件对照').props.onClick(); dialog(); await flush()
    const item = nodes(controls()).find(node => node.type === f.context.TrashPathActions)
    const detail = f.render('TrashPathActions')({ ...item.props, children: item.children })
    assert.match(textOf(detail), /edited.txt.*在 Finder 中定位.*复制完整路径/)
    assert.equal(nodes(controls()).some(row => row.type === 'details'), false)
    button('全选生成文件').props.onClick()
    assert.match(textOf(controls()), /3 [/] 3/)
    button('取消全选').props.onClick()
    assert.match(textOf(controls()), /0 [/] 3/)
    check(controls(), 'edited.txt', true)
    const columns = nodes(controls()).find(row => row.type === f.context.TrashCompareColumns)
    const compared = f.render('TrashCompareColumns')(columns.props)
    assert.match(textOf(compared.children[0]), /edited.txt/)
    assert.match(textOf(compared.children[1]), /kept.txt/)
    check(compared, 'safe.md', true)
    assert.match(textOf(controls()), /2 [/] 3/)
    for (let i = 0; i < 2; i++) {
      assert.equal(confirmButton(dialog()).props.disabled, false)
      confirmButton(dialog()).props.onClick(); await flush()
      assert.match(dialog().props.title, /再次确认/)
      assert.match(textOf(controls()), /1 个已修改.*edited.txt/)
      assert.doesNotMatch(textOf(controls()), /kept.txt/)
      assert.equal(f.requests.some(row => row.action === 'trash-delete'), false)
      if (!i) nodes(dialog().props.footer).find(row => row.props.key === 'cancel').props.onClick()
    }
    confirmButton(dialog()).props.onClick(); await flush()
    assert.deepEqual(f.requests.at(-1), { action: 'trash-delete', body: { token: 'selection', confirmedChangedIds: [b] } })
  })
}

test('a host ignoring selected IDs must never receive a commit', async () => {
  const f = fixture(async () => ({ token: 'old' }))
  await assert.rejects(f.actions.moveSessionsToTrash(['session-a'], { generated: true, generatedIds: ['a'.repeat(64)] }))
  assert.deepEqual(f.requests.map(row => row.action), ['trash-delete-preview'])
})

test('ordinary issues use the server reveal decision beside the name, without authorizing a deletion', async () => {
  const f = fixture(async () => assert.fail('only copy is exercised'))
  const issues = ['identity', 'missing', 'outside'].map(code => ({ code, path: '/project/' + code + '.md' }))
  const comparison = { expanded: true, data: { issues, issueTargets: ['item', 'parent', null], desktop: { available: true, fileManager: 'finder' } }, reveal: () => assert.fail() }
  const view = f.render('TrashFileOptions')({ title: 'Example', selection: {}, t: translationFor('zh'), comparison })
  assert.equal(f.context.trashReviewBlocked(comparison, {}), true)
  const rows = nodes(view).filter(node => node.type === f.context.TrashPathActions)
  assert.equal(rows.length, 3)
  for (const [i, row] of rows.entries()) {
    const detail = f.render('TrashPathActions')({ ...row.props, children: row.children })
    const [open, copy] = nodes(detail).filter(node => node.type === 'button')
    assert.equal(open.props.disabled, i === 2)
    assert.match(textOf(open), i === 1 ? /打开所在文件夹/ : /在 Finder 中定位/)
    await copy.props.onClick()
  }
  assert.deepEqual(f.clipboard, issues.map(row => row.path))
})

for (const batch of [false, true]) {
  test('missing outputs require a resettable acknowledgement and a second step ' + (batch ? 'in batch' : 'individually'), async () => {
    const sessionIds = batch ? ['session-a', 'session-b'] : ['session-a']
    const version = 'c'.repeat(64)
    const sessionId = sessionIds[0]
    const lossReview = { version, files: [
      { sessionId, path: '/gone/admin.html', history: 'unavailable', reason: 'edit-sequence' },
      { sessionId, path: '/gone/main.md', history: 'missing', bytes: 5 },
      { sessionId, path: '/gone/script.js', history: 'unavailable', reason: 'no-verified-copy' },
    ] }
    const issues = lossReview.files.map(({ sessionId, path, history }) => ({ sessionId, path, category: 'generated', code: history }))
    const versions = { attachments: 'attachment', generated: 'generated' }
    const f = fixture(async (action, body) => {
      if (action === 'trash-files') return { versions, lossReview, issues, files: [] }
      if (action === 'trash-delete-preview') {
        if (!body.keepChangedVersion) throw Object.assign(new Error('coverage'), { code: 'session-backup/trash-coverage', details: { reloadInventory: true } })
        assert.equal(body.deletionScope, 'session')
        assert.equal(body.acknowledgedMissingVersion, version)
        return { token: 'review-lost', missingVersion: version, confirmChanges: [], confirmMissing: lossReview.files.filter(row => row.history === 'unavailable') }
      }
      assert.equal(action, 'trash-delete')
      return { deleted: true }
    })
    if (batch) { f.set({ ids: sessionIds }); f.store.openDialog('confirmDelete') }
    else f.store.openDeleteOne(sessionId, 'Example')
    const render = f.render(batch ? 'ConfirmDeleteDialog' : 'DeleteOneDialog', true)
    const dialog = () => render({ open: true, t: translationFor('zh'), actions: f.actions })
    const controls = () => {
      const child = nodes(dialog().props.children).find(node => node.type === f.context.TrashFileOptions)
      return child.type(child.props)
    }
    dialog(); await flush()
    const confirm = async () => { confirmButton(dialog()).props.onClick(); await flush() }
    const ack = checked => nodes(nodes(controls()).find(row => row.props.className === 'dshsb-trash-ack'))
      .find(row => row.type === 'input').props.onChange({ currentTarget: { checked } })
    const boxes = () => nodes(nodes(controls()).find(row => row.props.className === 'dshsb-trash-box')).filter(row => row.type === 'input')
    boxes()[1].props.onChange({ currentTarget: { checked: true } })
    await confirm(); dialog(); await flush()
    assert.match(textOf(controls()), /2 个缺失文件无法重建历史版本/)
    assert.match(textOf(controls()), /admin.html.*script.js/)
    assert.equal(boxes()[1].props.disabled, true)
    assert.equal(confirmButton(dialog()).props.disabled, true)
    ack(true)
    assert.equal(confirmButton(dialog()).props.disabled, false)
    ack(false)
    assert.equal(confirmButton(dialog()).props.disabled, true)
    ack(true)
    nodes(controls()).find(row => row.type === 'Button').props.onClick(); dialog(); await flush()
    assert.equal(confirmButton(dialog()).props.disabled, true)
    ack(true)
    for (let i = 0; i < 2; i++) {
      await confirm()
      assert.match(dialog().props.title, /再次确认/)
      assert.match(textOf(controls()), /admin.html.*script.js/)
      assert.doesNotMatch(textOf(controls()), /main.md|0 个已修改/)
      assert.ok(!f.requests.some(row => row.action === 'trash-delete'))
      if (!i) nodes(dialog().props.footer).find(row => row.props.key === 'cancel').props.onClick()
    }
    await confirm()
    assert.deepEqual(f.requests.at(-1), { action: 'trash-delete', body: { token: 'review-lost', confirmedChangedIds: [], confirmedMissingVersion: version } })
  })
}

test('a missing or changed omission receipt never reaches commit', async () => {
  const version = 'd'.repeat(64)
  const file = { path: '/work/lost', sessionId: 'session-a', history: 'unavailable', reason: 'edit-sequence' }
  for (const confirmMissing of [undefined, [], [{ ...file, path: '/work/unrelated' }]]) {
    const f = fixture(async () => ({ token: 'bad', missingVersion: version, confirmChanges: [], confirmMissing }))
    await assert.rejects(f.actions.moveSessionsToTrash(['session-a'], { keepChangedVersion: version, missingReview: { version, files: [file] } }))
    assert.deepEqual(f.requests.map(row => row.action), ['trash-delete-preview'])
  }
})

test('missing uploads show their display name, folder and risk above the title before a separate confirmation', async () => {
  const sessionId = 'session-upload-lost'
  const version = '8'.repeat(64)
  const versions = { attachments: 'attachment', generated: 'generated' }
  const row = { sessionId, category: 'attachments', path: '/managed/objects/90/' + '90'.repeat(32), name: 'synthetic.png', bytes: 140,
    history: 'unavailable', reason: 'missing-upload' }
  const f = fixture(async (action, body) => {
    if (action === 'trash-files') return { versions, files: [{ category: 'attachments', paths: ['/managed/ordinary.txt'], name: 'ordinary.txt', bytes: 122 }],
      issues: [{ ...row, code: 'unavailable' }], lossReview: { version, files: [row] }, issueTargets: ['upload-folder'], desktop: { available: true, fileManager: 'finder' } }
    if (action === 'trash-delete-preview') {
      if (!body.acknowledgedMissingVersion) throw Object.assign(new Error('coverage'), { code: 'session-backup/trash-coverage', details: { reloadInventory: true } })
      assert.equal(body.deletionScope, 'attachments')
      assert.equal(body.keepChangedVersion, version)
      return { token: 'review-upload', missingVersion: version, confirmChanges: [], confirmMissing: [row] }
    }
    assert.equal(action, 'trash-delete')
    assert.equal(body.confirmedMissingVersion, version)
    return { deleted: true }
  })
  f.store.openDeleteOne(sessionId, 'GUI title')
  const render = f.render('DeleteOneDialog', true)
  const dialog = () => render({ open: true, t: translationFor('zh'), actions: f.actions })
  const controls = () => {
    const child = nodes(dialog().props.children).find(node => node.type === f.context.TrashFileOptions)
    return child.type(child.props)
  }
  const confirm = async () => { confirmButton(dialog()).props.onClick(); await flush() }
  dialog(); await flush()
  const boxes = nodes(nodes(controls()).find(row => row.props.className === 'dshsb-trash-box')).filter(row => row.type === 'input')
  for (const box of boxes) box.props.onChange({ currentTarget: { checked: true } })
  const current = nodes(nodes(controls()).find(row => row.props.className === 'dshsb-trash-box')).filter(row => row.type === 'input')
  current[0].props.onChange({ currentTarget: { checked: true } })
  await confirm(); dialog(); await flush()
  assert.equal(confirmButton(dialog()).props.disabled, true)
  const view = controls()
  assert.match(textOf(view), /1 个上传附件的副本已缺失.*synthetic.png.*GUI title/)
  const file = nodes(view).find(node => node.type === f.context.TrashPathActions)
  const detail = f.render('TrashPathActions')({ ...file.props, children: file.children })
  assert.match(textOf(detail), /在 Finder 中打开附件目录.*复制完整路径/)
  nodes(nodes(view).find(row => row.props.className === 'dshsb-trash-ack')).find(row => row.type === 'input').props.onChange({ currentTarget: { checked: true } })
  assert.equal(confirmButton(dialog()).props.disabled, false)
  await confirm()
  assert.match(textOf(controls()), /上传附件 · synthetic.png/)
  assert.equal(f.requests.some(row => row.action === 'trash-delete'), false)
  await confirm()
  assert.equal(f.requests.at(-1).action, 'trash-delete')
})

const groupFixture = { sessionIds: ['child','root'], version: 'a'.repeat(64), children: [
  {sessionId:'child',parentSessionId:'root',origin:'subagent',label:'Task name',title:'Hidden title'}] }
test('group loaded before submission, shows task and title above parent, confirms all IDs', async()=>{
  const f=fixture(async (action,body)=>{
    if(action==='trash-delete-preview') return {token:'checked',groupVersion:groupFixture.version,sessionIds:groupFixture.sessionIds}
    return {deleted:true,sessionIds:groupFixture.sessionIds}
  },()=>groupFixture)
  f.store.openDeleteOne('root','Parent title')
  const render=f.render('DeleteOneDialog',true), dialog=()=>render({open:true,t:translationFor('zh'),actions:f.actions})
  const before=confirmButton(dialog());assert.equal(before.props.disabled,true);before.props.onClick();await flush()
  assert.equal(f.requests.length,0)
  const options=nodes(dialog().props.children).find(n=>n.type===f.context.TrashFileOptions)
  assert.match(textOf(options.type(options.props)),/关联子会话.*子智能体.*Task name.*Hidden title.*Parent title/)
  confirmButton(dialog()).props.onClick();await flush()
  assert.equal(f.requests[0].body.groupVersion,groupFixture.version)
  assert.deepEqual(f.requests[1].body,{token:'checked',confirmedGroupVersion:groupFixture.version})
  assert.equal(f.state().deleteReq,null)
})
test('group refuses a preview missing membership', async()=>{
  const f=fixture(async()=>({token:'old'}))
  await assert.rejects(f.actions.moveSessionsToTrash(['root'],{group:groupFixture}),e=>e.code==='session-backup/trash-list-changed')
  assert.equal(f.requests.length,1)
})
test('group conflict lists one external reader once',async()=>{
  const f=fixture(async()=>{throw Object.assign(new Error('conflict'),{code:'session-backup/trash-shared',details:{conflicts:['one','two'].map(path=>({sessionId:'reader',title:'Reader title',origin:'side',parentTitle:'Parent title',parentSessionId:'parent',path,category:'generated'}))}})})
  f.store.openDeleteOne('root','Root')
  const render=f.render('DeleteOneDialog',true),t=translationFor('zh'),dialog=()=>render({open:true,t,actions:f.actions})
  dialog();await flush();confirmButton(dialog()).props.onClick();await flush()
  const content=textOf(f.render('ErrorDialog')({open:true,t}).props.children)
  assert.match(content,/侧会话.*Reader title.*Parent title.*one.*two/)
  assert.equal(content.split('Reader title').length,2);assert.equal(content.split('Parent title').length,2)
})
